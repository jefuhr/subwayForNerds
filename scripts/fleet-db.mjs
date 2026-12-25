import { fork } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, linkSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, statfsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const stagingPrefix = '.fleet-backup-';
const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const spaceReserve = 2 * 1024 ** 3;
// SQLite calls block their process, so a separate reader lets the supervisor stop one mid-query.
const readerFlag = '--reader';

const args = process.argv.slice(2);
if (args[0] === readerFlag) await read(args[1], args[2]);
else await supervise(...args);

async function supervise(action, input, output) {
	if (!['backup', 'check'].includes(action) || !input || (action === 'backup' && !output)) {
		throw new Error('Usage: node scripts/fleet-db.mjs check <database> | backup <database> <new-snapshot>');
	}
	if (!existsSync(resolve(input))) throw new Error('Source database does not exist');
	const source = realpathSync(resolve(input));
	const limits = {
		seconds: limit('SFN_FLEET_DB_TIMEOUT_SECONDS', 1200),
		walMegabytes: limit('SFN_FLEET_DB_WAL_GROWTH_MB', 512),
	};
	const controller = new AbortController();
	const interrupt = signal => controller.abort(new Error(`Fleet database operation interrupted by ${signal}`));
	for (const signal of stopSignals) process.on(signal, interrupt);
	try {
		if (action === 'backup') await backup(source, resolve(output), limits, controller);
		else {
			await runReader(source, undefined, limits, controller);
			console.log('Database integrity: ok');
		}
	} finally { for (const signal of stopSignals) process.removeListener(signal, interrupt); }
}

async function backup(source, destination, limits, controller) {
	if (existsSync(destination)) throw new Error('Destination exists; refusing to overwrite it');
	reportStaging(dirname(destination));
	// Only a finished, verified copy ever appears at the requested path.
	const stage = mkdtempSync(join(dirname(destination), stagingPrefix));
	const snapshot = join(stage, 'snapshot.sqlite');
	let keep = false;
	try {
		await runReader(source, snapshot, limits, controller);
		try { linkSync(snapshot, destination); } // Atomic, and fails if the destination now exists.
		catch (error) {
			keep = true;
			throw new Error(`Could not publish the backup (${error.code}); verified copy kept at ${snapshot}`);
		}
		console.log(`Consistent snapshot created: ${destination}`);
	} finally { if (!keep) discard(stage); }
}

function limit(name, fallback) {
	const value = process.env[name];
	if (value === undefined) return fallback;
	if (!/^[1-9]\d{0,8}$/.test(value)) throw new Error(`${name} must be a positive whole number`);
	return Number(value);
}

async function runReader(source, snapshot, { seconds, walMegabytes }, controller) {
	const walBytes = () => statSync(source + '-wal', { throwIfNoEntry: false })?.size ?? 0;
	const started = performance.now();
	let smallestWal = walBytes();
	const reader = fork(fileURLToPath(import.meta.url), [readerFlag, source, ...(snapshot ? [snapshot] : [])],
		{ signal: controller.signal, killSignal: 'SIGKILL' });
	// An open source snapshot stops WAL reuse, so bound how long and how far the live WAL can grow.
	const watch = setInterval(() => {
		if (performance.now() - started >= seconds * 1000) controller.abort(new Error(`Fleet database read exceeded ${seconds} seconds`));
		const bytes = walBytes();
		smallestWal = Math.min(smallestWal, bytes);
		if (bytes - smallestWal > walMegabytes * 1024 ** 2) controller.abort(new Error(`Fleet WAL grew by more than ${walMegabytes} MiB during the read`));
	}, 1000);
	reader.once('message', () => clearInterval(watch)); // The source is closed; only the private copy remains.
	let failure;
	reader.once('error', error => { failure = error; });
	// Wait for the reader to exit, even after killing it, so nothing writes to staging during cleanup.
	const code = await new Promise(resolve => reader.once('close', resolve));
	clearInterval(watch);
	if (code !== 0) throw controller.signal.reason ?? failure ?? new Error('Fleet database operation failed');
}

async function read(source, snapshot) {
	process.once('disconnect', () => process.exit(1));
	const db = new DatabaseSync(source, { readOnly: true });
	try {
		db.exec('PRAGMA busy_timeout=3000');
		verify(db);
		if (snapshot) {
			await setImmediate(); // Notice a supervisor that died during the check.
			const { bytes } = db.prepare(`SELECT (page_count - freelist_count) * page_size AS bytes
				FROM pragma_page_count, pragma_freelist_count, pragma_page_size`).get();
			const { bavail, bsize } = statfsSync(dirname(snapshot));
			if (bavail * bsize < bytes + spaceReserve) throw new Error(`Not enough free space for a ${bytes} byte backup plus the 2 GiB reserve`);
			db.prepare('VACUUM INTO ?').run(snapshot);
		}
	} finally { db.close(); }
	process.send('source closed');
	if (snapshot) {
		await setImmediate();
		const file = openSync(snapshot, 'r+');
		try { fsyncSync(file); } finally { closeSync(file); }
		const copy = new DatabaseSync(snapshot, { readOnly: true });
		try { verify(copy); } finally { copy.close(); }
	}
	process.removeAllListeners('disconnect');
	process.disconnect();
}

function verify(db) {
	const result = db.prepare('PRAGMA integrity_check').all();
	if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('Database integrity check failed');
	let version;
	try {
		// Preparing each query proves that the tables and columns used by the fleet service exist.
		for (const columns of ['id,data,last,signature FROM cars', 'id,car_id,data FROM assertions', 'id,data FROM consists',
			'id,timestamp,data FROM events', 'event_id,car_id FROM event_cars', 'key,data FROM meta']) db.prepare(`SELECT ${columns}`);
		({ version } = db.prepare('SELECT MAX(version) AS version FROM migrations').get());
	} catch (error) { throw new Error(`Not a compatible fleet database: ${error.message}`); }
	if (version !== 1) throw new Error(`Not a compatible fleet database: schema version ${version}`);
}

// Another backup may still own these directories, so report them and never remove them.
function reportStaging(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith(stagingPrefix)) continue;
		const path = join(directory, entry.name);
		let size = 'unknown size';
		try { size = `${readdirSync(path).reduce((sum, name) => sum + statSync(join(path, name)).size, 0)} bytes`; }
		catch { /* It can disappear or be unreadable while it is measured. */ }
		console.warn(`Existing backup staging: ${path} (${size}). It is in use or was abandoned; left in place.`);
	}
}

// Remove only the files this run created. Anything unexpected keeps the directory.
function discard(stage) {
	try {
		// SQLite leaves a journal when VACUUM INTO is killed.
		for (const name of ['snapshot.sqlite', 'snapshot.sqlite-journal']) rmSync(join(stage, name), { force: true });
		rmdirSync(stage);
	} catch (error) { console.warn(`Could not remove backup staging ${stage}: ${error.message}`); }
}
