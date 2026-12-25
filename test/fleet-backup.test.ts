import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { FleetStore } from '../server/fleet-store.mjs';

const cli = resolve('scripts/fleet-db.mjs');

function start(args: string[], env: Record<string, string> = {}) {
	const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '', stderr = '';
	child.stdout.on('data', data => { stdout += data; });
	child.stderr.on('data', data => { stderr += data; });
	const done = once(child, 'close').then(([code]) => ({ code: code as number | null, stdout, stderr }));
	return { child, done };
}
const run = (args: string[], env?: Record<string, string>) => start(args, env).done;

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-backup-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const source = join(dir, 'fleet.sqlite');
	const store = new FleetStore(source);
	store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
	store.close();
	return { dir, source, output: join(dir, 'backup.sqlite') };
}

const staging = async (dir: string) => (await readdir(dir)).filter(name => name.startsWith('.fleet-backup-')).map(name => join(dir, name));

async function waitForStaging(dir: string) {
	for (let i = 0; i < 1000; i++) {
		const [stage] = await staging(dir);
		if (stage) return stage;
		await sleep(5);
	}
	throw new Error('Backup did not create a private staging directory');
}

// An exclusive WAL connection keeps the backup reader waiting inside SQLite,
// so interruption tests do not depend on database size or machine speed.
function blockReaders(source: string) {
	const db = new DatabaseSync(source);
	db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA wal_autocheckpoint=0;
		CREATE TABLE filler(data BLOB); INSERT INTO filler VALUES(zeroblob(10))`);
	return db;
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
		assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('backup.sqlite')), ['backup.sqlite']);
		assert.deepEqual(await staging(dir), []);
		assert.equal((await run(['check', output])).code, 0);
	} finally { store.close(); }
});

test('check and backup reject empty, unrelated, partial and newer databases', async t => {
	const { dir } = await fixture(t);
	const cases = {
		empty: '',
		unrelated: 'CREATE TABLE unrelated(id INTEGER)',
		partial: 'CREATE TABLE migrations(version INTEGER PRIMARY KEY); INSERT INTO migrations VALUES(1)',
		newer: 'CREATE TABLE migrations(version INTEGER PRIMARY KEY); INSERT INTO migrations VALUES(2)',
	};
	for (const [name, sql] of Object.entries(cases)) {
		const file = join(dir, `${name}.sqlite`), output = join(dir, `${name}-backup.sqlite`);
		await writeFile(file, '');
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

test('a damaged source is never published', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE sample(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO sample VALUES(1,zeroblob(24000))');
	const root = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='sample'").get()!.rootpage);
	const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size);
	db.close();
	const file = await open(source, 'r+');
	// Clear the table root's cell count, which hides its rows from ordinary queries.
	try { await file.write(Buffer.alloc(2), 0, 2, (root - 1) * pageSize + 3); } finally { await file.close(); }
	const result = await run(['backup', source, output]);
	assert.notEqual(result.code, 0);
	assert.match(result.stderr, /integrity check failed/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	test(`${signal} stops a blocked backup without publishing or leaving staging`, async t => {
		const { dir, source, output } = await fixture(t);
		const db = blockReaders(source);
		try {
			const { child, done } = start(['backup', source, output]);
			await waitForStaging(dir);
			child.kill(signal);
			const result = await done;
			assert.equal(result.code, 1);
			assert.match(result.stderr, new RegExp(`interrupted by ${signal}`));
			assert.equal(existsSync(output), false);
			assert.deepEqual(await staging(dir), []);
			db.exec('INSERT INTO filler VALUES(zeroblob(10))');
		} finally { db.close(); }
	});
}

test('stopping a backup in the middle of the copy removes the partial files', async t => {
	const { dir, source, output } = await fixture(t);
	const db = new DatabaseSync(source);
	db.exec(`CREATE TABLE sample(id INTEGER PRIMARY KEY, data BLOB);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<150) INSERT INTO sample SELECT i, zeroblob(1000000) FROM n`);
	db.close();
	const { child, done } = start(['backup', source, output]);
	const partial = join(await waitForStaging(dir), 'snapshot.sqlite');
	while (child.exitCode === null && !(await stat(partial).catch(() => undefined))?.size) await sleep(1);
	assert.equal(existsSync(output), false, 'the copy must be private while it is incomplete');
	child.kill('SIGTERM');
	const result = await done;
	assert.equal(result.code, 1);
	assert.match(result.stderr, /interrupted by SIGTERM/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

test('a backup that outlives its deadline is stopped', async t => {
	const { dir, source, output } = await fixture(t);
	const db = blockReaders(source);
	try {
		const result = await run(['backup', source, output], { SFN_FLEET_DB_TIMEOUT_SECONDS: '1' });
		assert.equal(result.code, 1);
		assert.match(result.stderr, /exceeded 1 seconds/);
		assert.equal(existsSync(output), false);
		assert.deepEqual(await staging(dir), []);
	} finally { db.close(); }
});

test('a backup stops when the live WAL grows past its budget, and the writer keeps every commit', async t => {
	const { dir, source, output } = await fixture(t);
	const db = blockReaders(source);
	try {
		const { done } = start(['backup', source, output], { SFN_FLEET_DB_WAL_GROWTH_MB: '1' });
		await waitForStaging(dir);
		for (let i = 0; i < 3; i++) db.exec('INSERT INTO filler VALUES(zeroblob(1000000))');
		const result = await done;
		assert.equal(result.code, 1);
		assert.match(result.stderr, /WAL grew by more than 1 MiB/);
		assert.equal(existsSync(output), false);
		assert.deepEqual(await staging(dir), []);
		assert.equal(db.prepare('SELECT count(*) AS n FROM filler').get()!.n, 4);
	} finally { db.close(); }
});

test('invalid limits fail before a backup starts', async t => {
	const { dir, source, output } = await fixture(t);
	for (const name of ['SFN_FLEET_DB_TIMEOUT_SECONDS', 'SFN_FLEET_DB_WAL_GROWTH_MB']) {
		for (const value of ['', '0', '-1', '1.5', 'none']) {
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
	const preload = join(dir, 'low-space.mjs');
	await writeFile(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
fs.statfsSync = () => ({ bavail: 2 * 1024 ** 3 / 4096, bsize: 4096 });
syncBuiltinESMExports();`);
	const result = await run(['backup', source, output], { NODE_OPTIONS: `--import=${preload}` });
	assert.equal(result.code, 1);
	assert.match(result.stderr, /Not enough free space/);
	assert.equal(existsSync(output), false);
	assert.deepEqual(await staging(dir), []);
});

test('a destination created during the backup is not overwritten and the verified copy is kept', async t => {
	const { dir, source, output } = await fixture(t);
	const db = blockReaders(source);
	let stage: string;
	try {
		const { done } = start(['backup', source, output]);
		stage = await waitForStaging(dir);
		await writeFile(output, 'another file');
		db.close();
		const result = await done;
		assert.equal(result.code, 1);
		assert.match(result.stderr, /EEXIST.*verified copy kept at .*snapshot\.sqlite/s);
	} finally { if (db.isOpen) db.close(); }
	assert.equal(await readFile(output, 'utf8'), 'another file');
	assert.equal((await run(['check', join(stage, 'snapshot.sqlite')])).code, 0);
});

test('the next backup reports staging left by a killed supervisor and does not touch it', async t => {
	const { dir, source, output } = await fixture(t);
	const db = blockReaders(source);
	let stage: string;
	try {
		const { child, done } = start(['backup', source, output]);
		stage = await waitForStaging(dir);
		child.kill('SIGKILL');
		await once(child, 'exit');
		db.close();
		await done; // The orphaned reader notices the lost supervisor and exits.
	} finally { if (db.isOpen) db.close(); }
	assert.equal(existsSync(output), false);
	const partial = join(stage, 'snapshot.sqlite');
	await writeFile(partial, Buffer.alloc(4096, 7));
	const result = await run(['backup', source, output]);
	assert.equal(result.code, 0, result.stderr);
	assert.ok(result.stderr.includes(stage), result.stderr);
	assert.match(result.stderr, /4096 bytes/);
	assert.deepEqual(await readFile(partial), Buffer.alloc(4096, 7));
	assert.deepEqual(await staging(dir), [stage]);
	assert.ok((await stat(output)).size > 0);
});
