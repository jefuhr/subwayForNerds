import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, statfsSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import sqlite from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const stagingPrefix = '.fleet-backup-';
const sidecars = ['-wal', '-shm', '-journal'];
const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const spaceReserve = 2 * 1024 ** 3;
const sampleMs = 250;
const liveReadReleased = 'live read released';
const changedSnapshot = 'The private snapshot was changed by another process';
// SQLite calls can block their process, so a separate reader lets the supervisor stop one mid-query.
const readerFlag = '--reader';
const schema = {
	migrations: 'version', cars: 'id,data,last,signature', assertions: 'id,car_id,data', consists: 'id,data',
	events: 'id,timestamp,data', event_cars: 'event_id,car_id', meta: 'key,data',
};

const args = process.argv.slice(2);
// The reader takes its job only from a supervisor, so its flag cannot be used to write to a chosen path.
if (args.length === 1 && args[0] === readerFlag && process.connected) await read();
else await supervise(...args);

async function supervise(action, input, output) {
	if (!['backup', 'check'].includes(action) || !input || (action === 'backup' && !output)) {
		throw new Error('Usage: node scripts/fleet-db.mjs check <database> | backup <database> <new-snapshot>');
	}
	if (!existsSync(resolve(input))) throw new Error('Source database does not exist');
	const source = realpathSync.native(resolve(input));
	const limits = {
		liveReadSeconds: limit('SFN_FLEET_DB_LIVE_READ_SECONDS', 1200),
		walMegabytes: limit('SFN_FLEET_DB_WAL_LIMIT_MB', 512),
		jobSeconds: limit('SFN_FLEET_DB_JOB_SECONDS', 3600),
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

async function backup(source, output, limits, controller) {
	if (!sqlite.backup) throw new Error('Fleet backups require Node.js 22.16 or newer');
	// Use stored names so that links and differently cased paths cannot hide a staging directory.
	const directory = realpathSync.native(dirname(output));
	const destination = join(directory, basename(output));
	if (directory.split(sep).some(name => name.startsWith(stagingPrefix))) {
		throw new Error('Destination is inside a private backup staging directory');
	}
	requireVacant(destination);
	reportStaging(directory);
	// Only a finished, verified copy ever appears at the requested path.
	const stage = mkdtempSync(join(directory, stagingPrefix));
	const snapshot = join(stage, 'snapshot.sqlite');
	let created;
	let keep = false;
	try {
		closeSync(openSync(snapshot, 'wx'));
		created = identity(snapshot);
		const verified = await runReader(source, { path: snapshot, created }, limits, controller);
		try { publish(snapshot, destination, verified); }
		catch (error) {
			keep = true;
			const advice = contents(snapshot) === verified ? `verified copy kept at ${snapshot}` : `do not use the files in ${stage}`;
			throw new Error(`Could not publish the backup: ${error.message}; ${advice}`);
		}
		try { sync(directory, 'r'); }
		catch (error) { console.warn(`The backup is complete, but could not sync its directory: ${error.message}`); }
		console.log(`Consistent snapshot created: ${destination}`);
	} finally { if (!keep) discard(stage, snapshot, created); }
}

function publish(snapshot, destination, verified) {
	requireVacant(destination);
	linkSync(snapshot, destination); // Atomic, and fails if the destination now exists.
	try {
		// Look again after linking, because other processes can act between any two of these calls.
		if (contents(destination) !== verified) throw new Error('The file at the destination is not the verified copy');
		requireNoSidecars(destination);
	} catch (error) {
		// Withdraw only a name for the staged file, which keeps its own name in staging.
		const staged = identity(snapshot);
		if (staged && identity(destination) === staged) rmSync(destination);
		throw error;
	}
}

// Identify a regular file without following links. Anything else has no identity.
function identity(path) {
	const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return info?.isFile() ? `${info.dev}:${info.ino}` : undefined;
}

// Also changes when the file is rewritten in place.
function contents(path) {
	const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` : undefined;
}

function limit(name, fallback) {
	const value = process.env[name];
	if (value === undefined) return fallback;
	if (!/^[1-9]\d{0,8}$/.test(value)) throw new Error(`${name} must be a positive whole number`);
	return Number(value);
}

function pathExists(path) { return !!lstatSync(path, { throwIfNoEntry: false }); }

function requireVacant(destination) {
	if (pathExists(destination)) throw new Error('Destination exists; refusing to overwrite it');
	requireNoSidecars(destination);
}

// SQLite would replay a leftover WAL or journal into a new database with the same name.
function requireNoSidecars(destination) {
	for (const suffix of sidecars) {
		if (pathExists(destination + suffix)) throw new Error(`${destination + suffix} exists; refusing to publish a database beside it`);
	}
}

async function runReader(source, snapshot, { liveReadSeconds, walMegabytes, jobSeconds }, controller) {
	const walLimit = walMegabytes * 1024 ** 2;
	const requireWalHeadroom = () => {
		let bytes;
		try { bytes = activeWalBytes(source, walLimit); }
		catch (error) { throw new Error(`Could not measure the live WAL: ${error.message}`); }
		if (bytes > walLimit) throw new Error(`The live WAL is over ${walMegabytes} MiB; retry after it has been checkpointed`);
	};
	requireWalHeadroom();
	const started = performance.now();
	let reading = true;
	const reader = fork(fileURLToPath(import.meta.url), [readerFlag], { signal: controller.signal, killSignal: 'SIGKILL' });
	const watch = setInterval(() => {
		try {
			const elapsed = performance.now() - started;
			if (elapsed >= jobSeconds * 1000) throw new Error(`Fleet database operation exceeded ${jobSeconds} seconds`);
			if (!reading) return;
			// An open source snapshot stops WAL reuse, so bound how long and how far the live WAL can grow.
			if (elapsed >= liveReadSeconds * 1000) throw new Error(`Fleet database live read exceeded ${liveReadSeconds} seconds`);
			requireWalHeadroom();
		} catch (error) { controller.abort(error); }
	}, sampleMs);
	let verified;
	reader.on('message', message => {
		if (message === liveReadReleased) reading = false;
		else if (message.verified) verified = message.verified;
	});
	let failure;
	reader.on('error', error => { failure ??= error; });
	reader.send({ source, snapshot });
	// Wait for the reader to exit, even after killing it, so nothing writes to staging during cleanup.
	const code = await new Promise(resolve => reader.once('close', resolve));
	// The channel closes separately, after its last message has been delivered.
	if (reader.connected) await once(reader, 'disconnect');
	clearInterval(watch);
	if (controller.signal.aborted) throw controller.signal.reason;
	if (failure || code !== 0) throw failure ?? new Error('Fleet database operation failed');
	if (!verified) throw new Error('The fleet database reader ended without verifying its result');
	return verified;
}

// A WAL file keeps its allocation after a checkpoint, so count frames once its size alone is over the limit.
function activeWalBytes(source, walLimit) {
	const size = statSync(source + '-wal', { throwIfNoEntry: false })?.size ?? 0;
	if (size <= walLimit) return size;
	let db;
	try {
		db = new sqlite.DatabaseSync(source, { readOnly: true });
		const { version } = db.prepare('SELECT sqlite_version() AS version').get();
		const [major, minor] = version.split('.').map(Number);
		// Older SQLite versions treat NOOP as a real checkpoint.
		if (major > 3 || (major === 3 && minor >= 51)) {
			const { page_size: pageSize } = db.prepare('PRAGMA page_size').get();
			const { busy, log, checkpointed } = db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
			if (!busy && log >= 0) return log === checkpointed ? 0 : 32 + log * (pageSize + 24);
		}
	} catch { /* Without frame counts, treat the whole file as active. */ }
	finally { db?.close(); }
	return size;
}

async function read() {
	// The copy yields between steps, so this also stops it if the supervisor is killed.
	process.once('disconnect', () => process.exit(1));
	const [{ source, snapshot }] = await once(process, 'message');
	const db = new sqlite.DatabaseSync(source, { readOnly: true });
	let release;
	try {
		db.exec('PRAGMA busy_timeout=3000');
		if (db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal') release = lockLiveReads(source);
		db.exec('BEGIN');
		requireFleetSchema(db); // The first query fixes the snapshot used by everything below.
		if (snapshot) {
			const { bytes } = db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get();
			const { bavail, bsize } = statfsSync(dirname(snapshot.path));
			if (bavail * bsize < bytes + spaceReserve) throw new Error(`Not enough free space for a ${bytes} byte backup plus the 2 GiB reserve`);
			// Copy pages unchanged. Damage is copied too, so checking the copy also checks this snapshot
			// without holding the live database open for the check.
			requireStaged(snapshot);
			if (lstatSync(snapshot.path).size) throw new Error('The private snapshot is not empty');
			await sqlite.backup(db, snapshot.path, { rate: 1000 });
		} else requireIntegrity(db);
	} finally {
		db.close();
		release?.();
	}
	process.send(liveReadReleased);
	let verified = true;
	if (snapshot) {
		requireStaged(snapshot);
		const copy = new sqlite.DatabaseSync(snapshot.path);
		try {
			if (copy.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') throw new Error('Could not make the backup standalone');
		} finally { copy.close(); }
		sync(snapshot.path, 'r+');
		requireStaged(snapshot);
		// Taken before the check, so the supervisor can tell if the file changed at any time after this.
		verified = contents(snapshot.path);
		const finished = new sqlite.DatabaseSync(snapshot.path, { readOnly: true });
		try {
			requireIntegrity(finished);
			requireFleetSchema(finished);
		} finally { finished.close(); }
	}
	await new Promise((resolve, reject) => process.send({ verified }, error => error ? reject(error) : resolve()));
	process.removeAllListeners('disconnect');
	process.disconnect();
}

function requireStaged(snapshot) {
	if (!snapshot.created || identity(snapshot.path) !== snapshot.created) throw new Error(changedSnapshot);
}

// Overlapping snapshots could pin the WAL without a gap. The operating system releases this lock
// when the reader exits, so the empty lock file is left in place and must not be deleted.
function lockLiveReads(source) {
	const lock = new sqlite.DatabaseSync(source + '.read-lock');
	try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
	catch (error) {
		lock.close();
		if ([5, 6].includes(error.errcode & 0xff)) throw new Error('Another fleet backup or check is reading this database; retry when it finishes');
		throw error;
	}
	return () => lock.close();
}

function requireIntegrity(db) {
	const result = db.prepare('PRAGMA integrity_check').all();
	if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('Database integrity check failed');
}

function requireFleetSchema(db) {
	const tables = new Set(db.prepare("SELECT lower(name) AS name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
	for (const [table, columns] of Object.entries(schema)) {
		if (!tables.has(table)) throw new Error(`Not a compatible fleet database: missing table ${table}`);
		// Let SQLite resolve the columns, because it ignores case.
		try { db.prepare(`SELECT ${columns} FROM ${table}`); }
		catch (error) { throw new Error(`Not a compatible fleet database: ${error.message}`); }
	}
	const { version } = db.prepare('SELECT MAX(version) AS version FROM migrations').get();
	if (version !== 1) throw new Error(`Not a compatible fleet database: schema version ${version}`);
}

function sync(path, flags) {
	const file = openSync(path, flags);
	try { fsyncSync(file); } finally { closeSync(file); }
}

// Another backup may still own these directories, so report them and never remove them.
function reportStaging(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith(stagingPrefix)) continue;
		const path = join(directory, entry.name);
		let size = 'unknown size';
		try {
			const files = readdirSync(path).map(name => lstatSync(join(path, name))).filter(info => info.isFile());
			size = `${files.reduce((sum, info) => sum + info.size, 0)} bytes`;
		} catch { /* It can disappear or be unreadable while it is measured. */ }
		console.warn(`Existing backup staging: ${path} (${size}). It is in use or was abandoned; left in place.`);
	}
}

// Remove only the snapshot this job created and its SQLite sidecars. Anything else stays, with its directory.
function discard(stage, snapshot, created) {
	try {
		if (created) {
			if (identity(snapshot) !== created) throw new Error(changedSnapshot);
			for (const suffix of ['', ...sidecars]) rmSync(snapshot + suffix, { force: true });
		}
		rmdirSync(stage);
	} catch (error) { console.warn(`Left backup staging in place at ${stage}: ${error.message}`); }
}
