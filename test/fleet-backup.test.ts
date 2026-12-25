import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { FleetStore } from '../server/fleet-store.mjs';

const cli = resolve('scripts/fleet-db.mjs');
const faultModule = new URL('./fixtures/fleet-backup-faults.mjs', import.meta.url).href;
const megabyte = 1024 ** 2;
type Env = Record<string, string>;

function start(args: string[], env: Env = {}) {
	const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '', stderr = '';
	child.stdout.on('data', data => { stdout += data; });
	child.stderr.on('data', data => { stderr += data; });
	const done = once(child, 'close').then(([code]) => ({ code: code as number | null, stdout, stderr }));
	return { child, done };
}
const run = (args: string[], env?: Env) => start(args, env).done;
const inject = (dir: string, faults: string, env: Env = {}) => ({ NODE_OPTIONS: `--import=${faultModule}`, FAULT_DIR: dir, FAULTS: faults, ...env });

function initialize(file: string, car = '1') {
	const store = new FleetStore(file);
	store.importRoster([{ car_number: car, car_class: 'R160' }], '2026-01-01', 1);
	store.close();
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'sfn-fleet-backup-')));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const source = join(dir, 'fleet.sqlite');
	initialize(source);
	const db = new DatabaseSync(source);
	db.exec('CREATE TABLE filler(data BLOB); INSERT INTO filler VALUES(zeroblob(1000000))');
	db.close();
	return { dir, source, output: join(dir, 'backup.sqlite') };
}

const staging = async (dir: string) => (await readdir(dir)).filter(name => name.startsWith('.fleet-backup-')).map(name => join(dir, name));

async function until(what: string, condition: () => boolean | Promise<boolean>, attempts = 4000) {
	for (let i = 0; i < attempts; i++) {
		if (await condition()) return;
		await sleep(5);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

function running(pid: number) {
	try { process.kill(pid, 0); return true; }
	catch { return false; }
}

// Start a backup whose reader is blocked, by default inside a partly finished copy with its source snapshot open.
async function pausedBackup(dir: string, source: string, output: string, env: Env = {}, faults = 'pause-copy') {
	await rm(join(dir, 'paused'), { force: true });
	const job = start(['backup', source, output], inject(dir, faults, env));
	await until('the reader to pause', () => existsSync(join(dir, 'paused')));
	const [stage] = await staging(dir);
	return { ...job, stage, reader: Number(await readFile(join(dir, 'reader-pid'), 'utf8')), resume: () => writeFile(join(dir, 'resume'), '') };
}

async function assertStopped(job: Awaited<ReturnType<typeof pausedBackup>>, started: number, dir: string, output: string, reason: RegExp) {
	const result = await job.done;
	assert.equal(result.code, 1);
	assert.match(result.stderr, reason);
	assert.ok(performance.now() - started < 10000, 'the blocked reader must be killed, not waited for');
	assert.equal(running(job.reader), false);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
}

function assertCheckpoints(db: DatabaseSync) {
	const { busy, log, checkpointed } = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
	assert.equal(busy, 0);
	assert.equal(checkpointed, log, 'no reader may still pin the live WAL');
}

test('backup publishes one standalone snapshot with committed WAL rows and leaves no staging', async t => {
	const { dir, source, output } = await fixture(t);
	const store = new FleetStore(source);
	try {
		store.db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(id INTEGER PRIMARY KEY, data TEXT)');
		for (let i = 0; i < 100; i++) store.db.prepare('INSERT INTO sample VALUES(?,?)').run(i, `row ${i} 🚇`);
		assert.ok(store.health().walSizeBytes! > 0);
		const result = await run(['backup', source, output]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /Consistent snapshot created: .*backup\.sqlite/);
		const copy = new DatabaseSync(output, { readOnly: true });
		try {
			for (const table of ['sample', 'cars', 'assertions', 'meta', 'migrations']) {
				assert.deepEqual(copy.prepare(`SELECT * FROM ${table}`).all(), store.db.prepare(`SELECT * FROM ${table}`).all());
			}
			assert.equal(copy.prepare('PRAGMA journal_mode').get()!.journal_mode, 'delete');
		} finally { copy.close(); }
		assert.equal((await run(['check', output])).code, 0);
		// Checking a standalone snapshot leaves nothing beside it.
		assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('backup.sqlite')), ['backup.sqlite']);
		assert.deepEqual(await staging(dir), []);
	} finally { store.close(); }
});

test('a writer keeps committing during the copy and the backup holds the earlier snapshot', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		db.exec("CREATE TABLE latest(v TEXT); INSERT INTO latest VALUES('before')");
		const job = await pausedBackup(dir, source, output);
		db.exec("UPDATE latest SET v='after'");
		assert.equal(existsSync(output), false, 'the copy must stay private while it is incomplete');
		await job.resume();
		const result = await job.done;
		assert.equal(result.code, 0, result.stderr);
		const copy = new DatabaseSync(output, { readOnly: true });
		try { assert.equal(copy.prepare('SELECT v FROM latest').get()!.v, 'before'); } finally { copy.close(); }
		assert.equal(db.prepare('SELECT v FROM latest').get()!.v, 'after');
		assertCheckpoints(db);
	} finally { db.close(); }
});

test('check and backup reject databases the fleet service could not open', async t => {
	const { dir, source } = await fixture(t);
	const cases: Record<string, string | null> = {
		empty: null,
		unrelated: 'CREATE TABLE unrelated(id INTEGER)',
		partial: 'CREATE TABLE migrations(version INTEGER PRIMARY KEY); INSERT INTO migrations VALUES(1)',
		newer: 'INSERT INTO migrations VALUES(2)',
		view: "DROP TABLE events; CREATE VIEW events AS SELECT 1 AS id, 2 AS timestamp, '{}' AS data",
		column: 'ALTER TABLE cars DROP COLUMN signature',
	};
	for (const [name, sql] of Object.entries(cases)) {
		const file = join(dir, `${name}.sqlite`), output = join(dir, `${name}-backup.sqlite`);
		if (['newer', 'view', 'column'].includes(name)) await copyFile(source, file);
		else await writeFile(file, '');
		if (sql) { const db = new DatabaseSync(file); db.exec(sql); db.close(); }
		for (const args of [['check', file], ['backup', file, output]]) {
			const result = await run(args);
			assert.notEqual(result.code, 0, `${args[0]} accepted the ${name} database`);
			assert.match(result.stderr, /Not a compatible fleet database/);
		}
		assert.equal(existsSync(output), false);
	}
	assert.deepEqual(await staging(dir), []);
});

test('check and backup accept older ledger rows and differently cased names that the service accepts', async t => {
	const { source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	db.exec('INSERT INTO migrations VALUES(0); ALTER TABLE meta RENAME COLUMN data TO DATA; ALTER TABLE meta RENAME TO meta_old; ALTER TABLE meta_old RENAME TO META');
	db.close();
	new FleetStore(source).close();
	for (const args of [['check', source], ['backup', source, output], ['check', output]]) {
		const result = await run(args);
		assert.equal(result.code, 0, result.stderr);
	}
	new FleetStore(output).close();
});

// The sample table's root page is found before the file is damaged.
function addSample(source: string) {
	const db = new DatabaseSync(source);
	db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE sample(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO sample VALUES(1,zeroblob(24000))');
	const root = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='sample'").get()!.rootpage);
	const offset = (root - 1) * Number(db.prepare('PRAGMA page_size').get()!.page_size) + 3;
	db.close();
	return offset;
}

test('a damaged source is never published', async t => {
	const { dir, source, output } = await fixture(t);
	const offset = addSample(source);
	const file = await open(source, 'r+');
	try { await file.write(Buffer.alloc(2), 0, 2, offset); } finally { await file.close(); }
	for (const args of [['check', source], ['backup', source, output]]) {
		const result = await run(args);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /integrity check failed/);
	}
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

for (const fault of ['damage-source', 'damage-copy']) {
	test(`the published bytes are the verified bytes: ${fault} after the source was opened`, async t => {
		const { dir, source, output } = await fixture(t);
		const FAULT_OFFSET = String(addSample(source));
		const result = await run(['backup', source, output], inject(dir, fault, { FAULT_OFFSET }));
		assert.equal(result.code, 1, 'a copy with silently missing rows was published');
		assert.match(result.stderr, /integrity check failed/);
		assert.equal(existsSync(output), false);
		assert.deepEqual(await staging(dir), []);
	});
}

test('a copy that cannot be synced is not published', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'sync-fails'));
	assert.equal(result.code, 1);
	assert.match(result.stderr, /injected sync failure/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	test(`${signal} promptly kills a reader blocked mid-copy and releases the live WAL`, async t => {
		const { dir, source, output } = await fixture(t);
		const db = new DatabaseSync(source);
		try {
			const job = await pausedBackup(dir, source, output);
			assert.ok((await readdir(job.stage)).length > 0);
			db.exec('INSERT INTO filler VALUES(zeroblob(100000))');
			const started = performance.now();
			job.child.kill(signal);
			await assertStopped(job, started, dir, output, new RegExp(`interrupted by ${signal}`));
			assertCheckpoints(db);
			assert.equal(db.prepare('SELECT count(*) AS n FROM filler').get()!.n, 2);
		} finally { db.close(); }
	});
}

test('a live read that passes its deadline is killed', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		const started = performance.now();
		const job = await pausedBackup(dir, source, output, { SFN_FLEET_DB_LIVE_READ_SECONDS: '1' });
		db.exec('INSERT INTO filler VALUES(zeroblob(100000))');
		await assertStopped(job, started, dir, output, /live read exceeded 1 seconds/);
		assertCheckpoints(db);
	} finally { db.close(); }
});

test('a failed WAL measurement stops the reader instead of stranding it', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		const started = performance.now();
		const job = await pausedBackup(dir, source, output, {}, 'pause-copy,wal-stat-fails');
		await assertStopped(job, started, dir, output, /Could not measure the live WAL.*injected stat failure/);
		db.exec('INSERT INTO filler VALUES(zeroblob(100000))');
		assertCheckpoints(db);
	} finally { db.close(); }
});

test('the default live-read limits are 1200 seconds and 512 MiB', async t => {
	const { dir, source, output } = await fixture(t);
	await writeFile(join(dir, 'clock'), '0');
	await writeFile(join(dir, 'wal-size'), '0');
	for (const [name, allowed, refused, reason] of [
		['clock', 1_199_999, 1_200_000, /live read exceeded 1200 seconds/],
		['wal-size', 512 * megabyte, 512 * megabyte + 1, /live WAL is over 512 MiB/],
	] as const) {
		const job = await pausedBackup(dir, source, output, {}, `pause-copy,${name}`);
		await writeFile(join(dir, name), String(allowed));
		await sleep(700);
		assert.equal(job.child.exitCode, null, `${name} stopped the backup early`);
		const started = performance.now();
		await writeFile(join(dir, `${name}.new`), String(refused));
		await rename(join(dir, `${name}.new`), join(dir, name));
		await assertStopped(job, started, dir, output, reason);
	}
});

const [sqliteMajor, sqliteMinor] = process.versions.sqlite!.split('.').map(Number);
const countsFrames = sqliteMajor > 3 || (sqliteMajor === 3 && sqliteMinor >= 51);
test('the WAL limit counts active frames, including those written into reused space', { skip: !countsFrames && 'needs SQLite 3.51' }, async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		// Leave a fully checkpointed 3 MB allocation. It is reusable, so it must not block a backup.
		db.exec('PRAGMA wal_autocheckpoint=0; INSERT INTO filler VALUES(zeroblob(3000000)); PRAGMA wal_checkpoint(PASSIVE)');
		const allocated = (await stat(source + '-wal')).size;
		assert.ok(allocated > 2 * megabyte);
		const started = performance.now();
		const job = await pausedBackup(dir, source, output, { SFN_FLEET_DB_WAL_LIMIT_MB: '1' });
		db.exec('INSERT INTO filler VALUES(zeroblob(1500000))');
		assert.equal((await stat(source + '-wal')).size, allocated, 'the file must not grow in this scenario');
		await assertStopped(job, started, dir, output, /live WAL is over 1 MiB/);
		assert.equal(db.prepare('SELECT count(*) AS n FROM filler').get()!.n, 3);
		assertCheckpoints(db);
	} finally { db.close(); }
});

test('SQLite before 3.51 counts the whole WAL file and is never asked to checkpoint', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		db.exec('PRAGMA wal_autocheckpoint=0; INSERT INTO filler VALUES(zeroblob(3000000)); PRAGMA wal_checkpoint(PASSIVE)');
		const result = await run(['backup', source, output], inject(dir, 'old-sqlite', { SFN_FLEET_DB_WAL_LIMIT_MB: '1' }));
		assert.equal(result.code, 1);
		assert.match(result.stderr, /live WAL is over 1 MiB/);
		assert.equal(existsSync(join(dir, 'checkpointed')), false);
		assert.equal((await run(['backup', source, output], inject(dir, 'old-sqlite', { SFN_FLEET_DB_WAL_LIMIT_MB: '8' }))).code, 0);
	} finally { db.close(); }
});

test('a backup or check does not start while the live WAL is already over its limit', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source), reader = new DatabaseSync(source, { readOnly: true });
	try {
		reader.exec('BEGIN');
		reader.prepare('SELECT count(*) FROM filler').get();
		db.exec('INSERT INTO filler VALUES(zeroblob(2000000))');
		for (const args of [['backup', source, output], ['check', source]]) {
			const result = await run(args, inject(dir, 'none', { SFN_FLEET_DB_WAL_LIMIT_MB: '1' }));
			assert.equal(result.code, 1);
			assert.match(result.stderr, /live WAL is over 1 MiB/);
		}
		assert.equal(existsSync(join(dir, 'reader-pid')), false, 'no reader may open the source');
		assert.deepEqual(await staging(dir), []);
	} finally { reader.close(); db.close(); }
});

test('only one backup or check reads a live database at a time', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		const job = await pausedBackup(dir, source, output);
		for (const args of [['backup', source, join(dir, 'second.sqlite')], ['check', source]]) {
			const result = await run(args);
			assert.equal(result.code, 1);
			assert.match(result.stderr, /Another fleet backup or check is reading this database/);
		}
		assert.equal(existsSync(join(dir, 'second.sqlite')), false);
		assert.deepEqual(await staging(dir), [job.stage]);
		await job.resume();
		assert.equal((await job.done).code, 0);
		assert.equal((await run(['check', source])).code, 0);
	} finally { db.close(); }
});

test('the live-read limit ends with the copy, and the 3600 second job limit still covers verification', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	try {
		const setClock = async (ms: number) => {
			await writeFile(join(dir, 'clock.new'), String(ms));
			await rename(join(dir, 'clock.new'), join(dir, 'clock'));
		};
		await setClock(0);
		const job = await pausedBackup(dir, source, output, {}, 'pause-sync,clock');
		db.exec('INSERT INTO filler VALUES(zeroblob(100000))');
		assertCheckpoints(db);
		await setClock(3_599_999);
		await sleep(700);
		assert.equal(job.child.exitCode, null, 'verification must not count as a live read');
		const started = performance.now();
		await setClock(3_600_000);
		await assertStopped(job, started, dir, output, /operation exceeded 3600 seconds/);
	} finally { db.close(); }
});

test('an aborted job is rejected even if its reader finishes successfully', async t => {
	const { dir, source, output } = await fixture(t);
	const job = await pausedBackup(dir, source, output, {}, 'pause-sync,no-kill');
	job.child.kill('SIGTERM');
	await sleep(300);
	await job.resume();
	const result = await job.done;
	assert.equal(result.code, 1);
	assert.match(result.stderr, /interrupted by SIGTERM/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

test('invalid limits fail before a backup starts', async t => {
	const { dir, source, output } = await fixture(t);
	for (const name of ['SFN_FLEET_DB_LIVE_READ_SECONDS', 'SFN_FLEET_DB_WAL_LIMIT_MB', 'SFN_FLEET_DB_JOB_SECONDS']) {
		for (const value of ['', '0', '1.5']) {
			const result = await run(['backup', source, output], { [name]: value });
			assert.equal(result.code, 1);
			assert.match(result.stderr, new RegExp(`${name} must be a positive whole number`));
		}
	}
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

test('a backup that would use the free-space reserve is refused before copying', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'low-space'));
	assert.equal(result.code, 1);
	assert.match(result.stderr, /Not enough free space/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

// Write the WAL of another copy of the same database that deletes its cars.
async function staleWal(dir: string, source: string, target: string) {
	const other = join(dir, 'other.sqlite');
	assert.equal((await run(['backup', source, other])).code, 0);
	const db = new DatabaseSync(other);
	db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE stale(id TEXT); DELETE FROM cars');
	await copyFile(other + '-wal', target);
	db.close();
	return readFile(target);
}

test('leftover SQLite sidecars at the destination are refused, preserved and never replayed', async t => {
	const { dir, source, output } = await fixture(t);
	const wal = await staleWal(dir, source, output + '-wal');
	const refused = await run(['backup', source, output]);
	assert.equal(refused.code, 1, 'a backup was published beside another database\'s WAL');
	assert.match(refused.stderr, /backup\.sqlite-wal exists/);
	assert.equal(existsSync(output), false);
	assert.ok(wal.equals(await readFile(output + '-wal')));
	await rm(output + '-wal');

	for (const suffix of ['-shm', '-journal']) {
		await writeFile(output + suffix, 'leftover');
		const result = await run(['backup', source, output]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, new RegExp(`backup\\.sqlite${suffix} exists`));
		assert.equal(await readFile(output + suffix, 'utf8'), 'leftover');
		await rm(output + suffix);
	}
	assert.deepEqual(await staging(dir), []);

	assert.equal((await run(['backup', source, output])).code, 0);
	const restored = new FleetStore(output);
	try {
		assert.equal(restored.all(1800000000).length, 1);
		assert.equal(restored.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='stale'").get()!.n, 0);
	} finally { restored.close(); }
});

for (const suffix of ['', '-wal']) {
	test(`a destination${suffix} created during the copy blocks publication and keeps the verified copy`, async t => {
		const { dir, source, output } = await fixture(t);
		const job = await pausedBackup(dir, source, output);
		await writeFile(output + suffix, 'another file');
		await job.resume();
		const result = await job.done;
		assert.equal(result.code, 1);
		assert.match(result.stderr, /Could not publish the backup.*exists.*verified copy kept at .*snapshot\.sqlite/s);
		assert.equal(await readFile(output + suffix, 'utf8'), 'another file');
		if (suffix) assert.equal(existsSync(output), false);
		assert.equal(existsSync(join(dir, 'publishing')), false, 'the public name must not appear, even briefly');
		// The kept copy remains usable as a recovery source.
		const kept = join(job.stage, 'snapshot.sqlite'), recovered = join(dir, 'recovered.sqlite');
		assert.equal((await run(['check', kept])).code, 0);
		assert.equal((await run(['backup', kept, recovered])).code, 0);
		assert.equal((await run(['check', recovered])).code, 0);
		assert.equal(existsSync(kept), true);
	});
}

for (const fault of ['file-after-publish', 'links-after-publish']) {
	test(`withdrawing a failed publication never removes another job's entry: ${fault}`, async t => {
		const { dir, source, output } = await fixture(t);
		const prior = join(dir, 'prior.sqlite');
		await writeFile(prior, 'another job');
		const result = await run(['backup', source, output], inject(dir, fault));
		assert.equal(result.code, 1);
		assert.match(result.stderr, /not the verified copy/);
		assert.equal(await readFile(output, 'utf8'), 'another job');
		assert.equal(await readFile(prior, 'utf8'), 'another job');
	});
}

async function assertKeptCopy(dir: string, stderr: string) {
	const [stage] = await staging(dir);
	const kept = join(stage, 'snapshot.sqlite');
	assert.ok(stderr.includes(`verified copy kept at ${kept}`), stderr);
	assert.equal((await run(['check', kept])).code, 0);
}

test('publication never replaces a file created at the last instant', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'destination-at-publish'));
	assert.equal(await readFile(output, 'utf8'), 'another job');
	assert.equal(result.code, 1);
	await assertKeptCopy(dir, result.stderr);
});

test('a sidecar created at the last instant withdraws the backup instead of reporting success', async t => {
	const { dir, source, output } = await fixture(t);
	const wal = await staleWal(dir, source, join(dir, 'saved-wal'));
	const result = await run(['backup', source, output], inject(dir, 'sidecar-at-publish'));
	assert.equal(result.code, 1, 'a backup was published beside another database\'s WAL');
	assert.match(result.stderr, /backup\.sqlite-wal exists/);
	assert.equal(existsSync(output), false);
	assert.ok(wal.equals(await readFile(output + '-wal')));
	await assertKeptCopy(dir, result.stderr);
});

for (const fault of ['swap-before-copy', 'swap-at-copy', 'swap-after-copy', 'swap-after-verify', 'edit-after-verify', 'swap-at-publish']) {
	test(`changed staging is never published or called verified: ${fault}`, async t => {
		const { dir, source, output } = await fixture(t);
		const prior = join(dir, 'prior.sqlite');
		initialize(join(dir, 'other.sqlite'), '9');
		assert.equal((await run(['backup', join(dir, 'other.sqlite'), prior])).code, 0);
		// In WAL mode, even making the wrong file standalone would change it.
		const db = new DatabaseSync(prior);
		db.exec('PRAGMA journal_mode=WAL');
		db.close();
		const bytes = await readFile(prior);
		const result = await run(['backup', source, output], inject(dir, fault));
		assert.equal(result.code, 1);
		assert.match(result.stderr, /Error: .*(private snapshot was changed|not the verified copy)/);
		assert.doesNotMatch(result.stderr, /verified copy kept/);
		assert.equal(existsSync(output), false);
		assert.equal((await staging(dir)).length, 1, 'files this job did not verify must be left alone');
		// A swap in the instant SQLite opens the path cannot be prevented, only reported.
		if (fault !== 'swap-at-copy') assert.ok(bytes.equals(await readFile(prior)));
	});
}

for (const fault of ['exit-at-start', 'exit-before-verify']) {
	test(`a reader that exits 0 without reporting verification fails the job: ${fault}`, async t => {
		const { dir, source, output } = await fixture(t);
		const commands = [['backup', source, output], ...(fault === 'exit-at-start' ? [['check', source]] : [])];
		for (const args of commands) {
			const result = await run(args, inject(dir, fault));
			assert.equal(result.code, 1, `${args[0]} succeeded without verification`);
			assert.match(result.stderr, /ended without verifying/);
			assert.doesNotMatch(result.stdout, /ok|created/);
		}
		assert.equal(existsSync(output), false);
		assert.deepEqual(await staging(dir), []);
	});
}

test('the internal reader cannot be pointed at an existing file', async t => {
	const { dir, source, output } = await fixture(t);
	initialize(join(dir, 'other.sqlite'), '9');
	assert.equal((await run(['backup', join(dir, 'other.sqlite'), output])).code, 0);
	const bytes = await readFile(output);
	const direct = await run(['--reader', source, output]);
	assert.ok(bytes.equals(await readFile(output)), 'a direct call overwrote a verified backup');
	assert.equal(direct.code, 1);
	assert.match(direct.stderr, /Usage:/);
	assert.match((await run(['--reader'])).stderr, /Usage:/);

	// Even a caller with an IPC channel cannot name a file that already has contents.
	const { dev, ino } = await lstat(output, { bigint: true });
	for (const args of [['--reader', source, output], ['--reader']]) {
		const reader = fork(cli, args, { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
		reader.on('error', () => {});
		reader.send({ source, snapshot: { path: output, created: `${dev}:${ino}` } }, () => {});
		const [code] = await once(reader, 'close');
		assert.equal(code, 1);
		assert.ok(bytes.equals(await readFile(output)));
	}
	assert.equal((await run(['check', output])).code, 0);
});

test('a staging directory is removed when its snapshot cannot be created', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'claim-fails'));
	assert.equal(result.code, 1);
	assert.match(result.stderr, /injected claim failure/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

test('a filesystem without hard links keeps the verified copy', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'link-fails'));
	assert.equal(result.code, 1);
	assert.match(result.stderr, /EPERM.*verified copy kept at/s);
	assert.equal(existsSync(output), false);
	const [stage] = await staging(dir);
	assert.equal((await run(['check', join(stage, 'snapshot.sqlite')])).code, 0);
});

test('a published backup survives a failed directory sync with a warning', async t => {
	const { dir, source, output } = await fixture(t);
	const result = await run(['backup', source, output], inject(dir, 'directory-sync-fails'));
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stderr, /could not sync its directory/);
	assert.equal((await run(['check', output])).code, 0);
	assert.deepEqual(await staging(dir), []);
});

test('no backup can be written into another job\'s staging, including through aliases', async t => {
	const { dir, source, output } = await fixture(t);
	const other = join(dir, 'other.sqlite');
	initialize(other, '2');
	const job = await pausedBackup(dir, source, output);
	const alias = join(dir, 'alias'), upper = join(dir, basename(job.stage).replace('.fleet', '.FLEET'));
	await symlink(job.stage, alias);
	await mkdir(join(job.stage, 'nested'));
	const targets = [job.stage, alias, join(job.stage, 'nested'), ...(existsSync(upper) ? [upper] : [])];
	for (const target of targets) {
		const result = await run(['backup', other, join(target, 'copy.sqlite')]);
		assert.equal(result.code, 1, `a backup was written into ${target}`);
		assert.match(result.stderr, /inside a private backup staging directory/);
		assert.equal(existsSync(join(target, 'copy.sqlite')), false);
	}
	job.child.kill('SIGTERM');
	assert.equal((await job.done).code, 1);
});

test('cleanup leaves a snapshot that this job did not create', async t => {
	const { dir, source, output } = await fixture(t);
	const job = await pausedBackup(dir, source, output);
	const snapshot = join(job.stage, 'snapshot.sqlite');
	await rename(snapshot, join(dir, 'moved.sqlite'));
	await writeFile(snapshot, 'another job');
	job.child.kill('SIGTERM');
	const result = await job.done;
	assert.equal(result.code, 1);
	assert.match(result.stderr, /Left backup staging in place/);
	assert.equal(await readFile(snapshot, 'utf8'), 'another job');
});

test('a killed supervisor leaves a reported partial copy, and its reader exits before continuing', async t => {
	const { dir, source, output } = await fixture(t);
	const complete = (await stat(source)).size;
	const db = new DatabaseSync(source);
	try {
		const job = await pausedBackup(dir, source, output);
		job.child.kill('SIGKILL');
		await once(job.child, 'exit');
		assert.equal(running(job.reader), true, 'the blocked reader outlives its supervisor');
		const blocked = await run(['backup', source, join(dir, 'blocked.sqlite')]);
		assert.match(blocked.stderr, /Another fleet backup or check is reading this database/);
		await job.resume();
		await job.done;
		await until('the orphaned reader to exit', () => !running(job.reader));
		assert.equal(existsSync(output), false);
		db.exec('INSERT INTO filler VALUES(zeroblob(100000))');
		assertCheckpoints(db);

		const partial = join(job.stage, 'snapshot.sqlite'), size = (await lstat(partial)).size;
		assert.ok(size < complete, 'the orphaned reader must stop before finishing its copy');
		await symlink(source, join(job.stage, 'link'));
		const total = (await Promise.all((await readdir(job.stage)).filter(name => name !== 'link').map(name => lstat(join(job.stage, name)))))
			.reduce((sum, info) => sum + info.size, 0);
		const result = await run(['backup', source, output]);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(result.stderr.includes(`${job.stage} (${total} bytes)`), result.stderr);
		assert.equal((await lstat(partial)).size, size);
		assert.deepEqual(await staging(dir), [job.stage]);
		assert.equal((await run(['check', output])).code, 0);
	} finally { db.close(); }
});
