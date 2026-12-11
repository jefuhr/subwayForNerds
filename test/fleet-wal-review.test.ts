import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, open, readdir, readFile, copyFile, cp, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFile, spawn, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { FleetStore } from '../server/fleet-store.mjs';
import { FleetPackService } from '../server/fleet-pack';
import { acquireFleetReader, fleetWalHealth } from '../server/fleet-wal.mjs';

const cli = resolve('scripts/fleet-db.mjs');
const run = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function exists(file: string) { return !!await stat(file).catch(() => undefined); }

test('backup refuses a source with committed data made invisible by page damage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-corrupt-'));
  const source = join(dir, 'source.sqlite'), output = join(dir, 'backup.sqlite');
  try {
    const db = new DatabaseSync(source);
    db.exec('CREATE TABLE events(id INTEGER PRIMARY KEY,data BLOB); INSERT INTO events VALUES(1,zeroblob(24000))');
    const root = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='events'").get()!.rootpage);
    const page = Number(db.prepare('PRAGMA page_size').get()!.page_size);
    db.close();
    const fd = await open(source, 'r+');
    try { await fd.write(Buffer.alloc(2), 0, 2, (root - 1) * page + 3); } finally { await fd.close(); }
    const corrupt = new DatabaseSync(source, { readOnly: true });
    try { assert.notDeepEqual(corrupt.prepare('PRAGMA integrity_check').all().map(r=>r.integrity_check), ['ok']); } finally { corrupt.close(); }
    await assert.rejects(run(process.execPath, [cli, 'check', source]), /integrity check failed/);
    await assert.rejects(run(process.execPath, [cli, 'backup', source, output]), /integrity check failed/);
    assert.equal(await exists(output), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('final Docker stage packages both fleet maintenance commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-packaged-'));
  try {
    // Mirror maintenance-relevant COPY instructions, not a hand-maintained file list.
    const dockerfile = await readFile('Dockerfile', 'utf8');
    const finalStage = dockerfile.split(/^FROM /m).at(-1)!;
    for (const line of finalStage.split('\n')) {
      const match = /^COPY --from=build --chown=node:node \/app\/(server|scripts\/[^ ]+) ([^ ]+)$/.exec(line);
      if (!match) continue;
      const [, source, target] = match;
      await mkdir(dirname(join(dir, target)), { recursive: true });
      if (source === 'server') await cp(source, join(dir, target), { recursive: true });
      else await copyFile(source, join(dir, target));
    }
    const source = join(dir, 'source.sqlite'), output = join(dir, 'backup.sqlite');
    const store = new FleetStore(source);
    store.db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES(7)'); store.close();
    const packaged = join(dir, 'scripts/fleet-db.mjs');
    await run(process.execPath, [packaged, 'check', source]);
    await run(process.execPath, [packaged, 'backup', source, output]);
    const copy = new DatabaseSync(output, { readOnly: true });
    try { assert.equal(copy.prepare('SELECT id FROM sample').get()!.id, 7); } finally { copy.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('busy gate denial preserves the last usable pack under disk pressure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-cache-'));
  const source = join(dir, 'db'), store = new FleetStore(source), options = { reserveBytes: 0 };
  const packs = new FleetPackService(source, join(dir, 'packs'), options);
  store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
  const make = async (days: 7 | 30) => {
    const job = await packs.request({ equipment: [], yards: [], historyDays: days });
    for (let i = 0; i < 1000 && packs.status(job.jobId)?.state === 'preparing'; i++) await sleep(8);
    return packs.status(job.jobId)!;
  };
  try {
    await packs.start();
    const first = await make(7);
    assert.equal(first.state, 'ready');
    const release = acquireFleetReader(source);
    try {
      options.reserveBytes = Number.MAX_SAFE_INTEGER;
      const second = await make(30);
      assert.equal(second.state, 'unavailable'); assert.match(second.error || '', /Another fleet export/);
      assert.equal(packs.status(first.jobId)?.state, 'ready');
      const artifact = await packs.artifact(first.manifest!.id);
      assert.ok(artifact); await artifact.file.close(); artifact.release();
    } finally { release(); }
  } finally { await packs.stop(); store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('next backup reports but preserves staging abandoned by a killed supervisor', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-orphan-'));
  const source = join(dir, 'source.sqlite'), output = join(dir, 'aborted.sqlite'), next = join(dir, 'next.sqlite');
  let child: ReturnType<typeof spawn> | undefined, groupClosed = false;
  try {
    const store = new FleetStore(source);
    store.db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY,data BLOB); INSERT INTO sample VALUES(1,zeroblob(20000000))'); store.close();
    child = spawn(process.execPath, [cli, 'backup', source, output], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close').then(value => { groupClosed = true; return value; });
    let staging: string | undefined;
    for (let i=0;i<2000 && !staging;i++) {
      for (const name of await readdir(dir)) if (name.startsWith('.fleet-backup-')) {
        const candidate = join(dir, name);
        const size = (await stat(join(candidate, 'snapshot.sqlite')).catch(() => undefined))?.size || 0;
        if (size > 0) { staging = candidate; break; }
      }
      if (!staging) await sleep(1);
    }
    assert.ok(staging, 'must observe nonempty private snapshot before killing supervisor');
    child.kill('SIGKILL');
    await closed;
    assert.equal(await exists(output), false);
    assert.ok(await exists(staging), 'supervisor death should leave private staging for recovery');
    const prior = await readFile(join(staging,'snapshot.sqlite'));
    const result = await run(process.execPath, [cli, 'backup', source, next]);
    assert.deepEqual(await readFile(join(staging,'snapshot.sqlite')),prior);
    for (const text of [result.stdout, result.stderr]) {
      assert.ok(text.includes(realpathSync.native(staging)));
      assert.match(text, /Orphaned backup staging:.*bytes/);
    }
    const restored = new DatabaseSync(next, { readOnly: true });
    try { assert.equal(restored.prepare('SELECT length(data) AS n FROM sample').get()!.n, 20000000); } finally { restored.close(); }
  } finally {
    if (child?.pid && !groupClosed) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing source is not healthy while an existing database without WAL is healthy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-missing-'));
  try {
    assert.throws(() => fleetWalHealth(join(dir, 'missing.sqlite')), /ENOENT/);
    const file = join(dir,'real.sqlite'), db = new DatabaseSync(file);
    db.exec('CREATE TABLE t(x)'); db.close();
    assert.equal(await exists(file + '-wal'), false);
    assert.equal(fleetWalHealth(file).status, 'ok');
    assert.equal(fleetWalHealth(file).bytes, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('orphan detection defers while a separate child owns staging and never deletes unknown directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-live-staging-'));
  const source = join(dir, 'source.sqlite');
  const script = join(dir, 'owner.mjs');
  const legacy = join(dir, '.fleet-backup-legacy'), unknown = join(dir, '.fleet-backup-v2-AbCd12');
  let owner: ReturnType<typeof fork> | undefined;
  try {
    const store = new FleetStore(source);
    store.db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES(7)'); store.close();
    await mkdir(legacy); await mkdir(unknown);
    await writeFile(script, `import { createBackupStaging, acquireBackupStaging } from ${JSON.stringify(new URL('../scripts/fleet-backup-staging.mjs', import.meta.url).href)};
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const job = createBackupStaging(process.argv[2]);
const release = acquireBackupStaging(job.path);
job.release();
writeFileSync(join(job.path,'snapshot.sqlite'), 'active staging');
process.send(job.path);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
release();`);
    owner = fork(script, [dir], { execArgv: [] });
    const closed = once(owner, 'close');
    const [staging] = await Promise.race([once(owner, 'message'), closed.then(() => { throw new Error('Staging owner exited early'); })]) as [string];
    const live = await run(process.execPath, [cli, 'backup', source, join(dir, 'copy1.sqlite')]);
    assert.doesNotMatch(live.stderr, /Orphaned backup staging:/);
    assert.match(live.stderr, /scan deferred/);
    assert.equal(await readFile(join(staging, 'snapshot.sqlite'), 'utf8'), 'active staging');
    owner.kill('SIGKILL'); await closed;
    const dead = await run(process.execPath, [cli, 'backup', source, join(dir, 'copy2.sqlite')]);
    assert.ok(dead.stderr.includes(realpathSync.native(staging)));
    assert.match(dead.stderr, /Orphaned backup staging:.*bytes/);
    assert.equal(await readFile(join(staging, 'snapshot.sqlite'), 'utf8'), 'active staging');
    assert.equal(await exists(legacy), true);
    assert.equal(await exists(unknown), true);
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) {
      const closed = once(owner, 'close'); owner.kill('SIGKILL'); await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('backup copies the source read snapshot and committed WAL, while a writer can commit', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-backup-snapshot-'));
  const source = join(dir, 'source.sqlite'), output = join(dir, 'output.sqlite');
  const store = new FleetStore(source), db = store.db;
  try {
    db.exec("CREATE TABLE sample(id INTEGER PRIMARY KEY,data BLOB); CREATE TABLE latest(v TEXT); INSERT INTO sample VALUES(1,zeroblob(20000000)); INSERT INTO latest VALUES('before')");
    const copying = run(process.execPath, [cli, 'backup', source, output]);
    let sawCopy = false;
    for (let i=0;i<2000 && !sawCopy;i++) {
      for (const name of await readdir(dir)) if (name.startsWith('.fleet-backup-v2-')) {
        if (((await stat(join(dir, name, 'snapshot.sqlite')).catch(() => undefined))?.size || 0) > 0) { sawCopy = true; break; }
      }
      if (!sawCopy) await sleep(1);
    }
    assert.ok(sawCopy);
    db.exec("UPDATE latest SET v='after'");
    await copying;
    const restored = new DatabaseSync(output, { readOnly: true });
    try {
      assert.equal(restored.prepare('SELECT v FROM latest').get()!.v,'before');
      assert.equal(restored.prepare('SELECT length(data) AS n FROM sample').get()!.n,20000000);
      assert.equal(restored.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
      assert.equal(restored.prepare('PRAGMA journal_mode').get()!.journal_mode,'delete');
      assert.equal(db.prepare('SELECT v FROM latest').get()!.v,'after');
      assert.equal(await exists(output+'-wal'),false);
    } finally { restored.close(); }
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});
