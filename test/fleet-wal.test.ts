import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { acquireFleetReader, fleetWalHealth, watchFleetReader } from '../server/fleet-wal.mjs';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { FleetStore } from '../server/fleet-store.mjs';
import { FleetOfflineService } from '../server/fleet-offline';
import { FleetPackService } from '../server/fleet-pack';

test('a released reader must not leave a recycled high-water WAL allocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-wal-'));
  const file = join(dir, 'fleet.sqlite'), store = new FleetStore(file);
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    store.db.exec('CREATE TABLE synthetic(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO synthetic VALUES(1, zeroblob(400000))');
    reader.exec('BEGIN'); reader.prepare('SELECT * FROM synthetic').get();
    const update = store.db.prepare('UPDATE synthetic SET data=? WHERE id=1');
    const latencies: number[] = [], sizes: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      update.run(Buffer.alloc(400000, i % 255)); latencies.push(performance.now() - start);
      if (i % 50 === 49) sizes.push((await stat(file + '-wal')).size);
    }
    const pinned = store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
    assert.ok(Number(pinned.log) > Number(pinned.checkpointed));
    reader.exec('COMMIT');
    const recovered = store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
    assert.equal(recovered.log, recovered.checkpointed);
    update.run(Buffer.alloc(400000, 253));
    const recycled = (await stat(file + '-wal')).size;
    console.log(JSON.stringify({ sizes, pinned, recovered, recycled, writerMaxMs: Math.max(...latencies), writerP95Ms: latencies.sort((a,b)=>a-b)[189] }));
    assert.equal(store.db.prepare('SELECT hex(substr(data,1,1)) AS v FROM synthetic').get()!.v, 'FD');
    assert.ok(recycled <= 64 * 1024 ** 2, 'recycled WAL must release its high-water allocation');
  } finally { reader.close(); store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('live readers refuse an excessive WAL and preserve the last good artifact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-wal-export-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const now = 1800000000;
  store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
  const offline = new FleetOfflineService(source, join(dir, 'offline'));
  const guarded = new FleetOfflineService(source, join(dir, 'offline'), { maximumWalBytes: 1 });
  const packs = new FleetPackService(source, join(dir, 'packs'), { maximumWalBytes: 1 });
  try {
    const first = await offline.rebuild(now);
    await guarded.restore();
    await assert.rejects(guarded.rebuild(now + 1), /WAL.*budget/);
    assert.deepEqual(guarded.manifest, first);
    await packs.start();
    const request = await packs.request({ equipment: [], yards: [], historyDays: 7 }, now);
    for (let i = 0; i < 200 && packs.status(request.jobId)?.state === 'preparing'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const status = packs.status(request.jobId);
    assert.equal(status?.state, 'unavailable');
    assert.match(status?.error || '', /WAL.*budget/);
  } finally { await packs.stop(); await guarded.stop(); await offline.stop(); store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('cross-process reader gate defers retention and rejects overlapping exports and backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-reader-gate-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const offline = new FleetOfflineService(source, join(dir, 'offline'));
  const now = 1800000000;
  store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
  const release = acquireFleetReader(source);
  try {
    assert.equal(store.cleanupBatch(now), 'deferred');
    await assert.rejects(offline.rebuild(now), /Another fleet export/);
    await assert.rejects(promisify(execFile)(process.execPath, ['scripts/fleet-db.mjs','backup',source,join(dir,'copy.sqlite')]), /Another fleet export/);
    assert.equal(fleetWalHealth(source).status, 'ok');
  } finally {
    release();
    try {
      assert.equal(store.cleanupBatch(now), 'done');
      assert.equal((await offline.rebuild(now)).counts.cars, 1);
    } finally { await offline.stop(); store.close(); await rm(dir, { recursive:true, force:true }); }
  }
});

test('timed-out offline worker does not publish or retain its reader lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-reader-timeout-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const offline = new FleetOfflineService(source, join(dir, 'offline'), { readerTimeoutMs: 1 });
  try {
    await assert.rejects(offline.rebuild(1800000000), /timed out/);
    assert.equal(offline.manifest, undefined);
    const release = acquireFleetReader(source); release();
  } finally { await offline.stop(); store.close(); await rm(dir, { recursive:true, force:true }); }
});

test('an active pack aborts when concurrent committed writes exceed its WAL budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-reader-growth-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const now = 1800000000, id = 'nyct:R160:1';
  store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
  const insert = store.db.prepare('INSERT INTO events VALUES(?,?,?)');
  store.db.exec('BEGIN');
  for (let i = 0; i < 12000; i++) insert.run(String(i), now, JSON.stringify({ cars: [id], timestamp: now, location: 'Synthetic ' + i }));
  store.db.exec('COMMIT');
  store.db.exec('CREATE TABLE synthetic(v BLOB); INSERT INTO synthetic VALUES(zeroblob(4000000)); PRAGMA wal_checkpoint(TRUNCATE)');
  const worker = new Worker(new URL('../server/fleet-pack-worker.mjs', import.meta.url), {
    workerData: { source, destination: join(dir, 'pack.gz'), generatedAt: now,
      selection: { equipment: [], yards: [], historyDays: 7 }, maximumWalBytes: 1024 * 1024 },
  });
  let wrote = false, elapsed = 0;
  try {
    const message: any = await new Promise((resolve, reject) => {
      let result: unknown;
      worker.on('message', value => {
        if (value.progress?.stage === 'history' && !wrote) {
          wrote = true;
          const start = performance.now();
          store.db.prepare('UPDATE synthetic SET v=?').run(Buffer.alloc(4000000, 15));
          elapsed = performance.now() - start;
        }
        if (!value.progress) result = value;
      });
      worker.once('error', reject);
      worker.once('exit', () => resolve(result));
    });
    assert.ok(wrote);
    assert.match(message.error, /WAL.*budget/);
    assert.equal(store.db.prepare('SELECT hex(substr(v,1,1)) AS v FROM synthetic').get()!.v, '0F');
    const frames = store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
    assert.equal(frames.log, frames.checkpointed);
    const release = acquireFleetReader(source); release();
    console.log(JSON.stringify({ midExportWriterMs: elapsed, frames }));
  } finally { await worker.terminate(); store.close(); await rm(dir, { recursive:true, force:true }); }
});

test('parent watchdog kills a native-blocked reader without interrupting committed writes', { timeout: 6000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-native-reader-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const script = join(dir, 'blocked.mjs');
  store.db.exec('CREATE TABLE synthetic(v BLOB); INSERT INTO synthetic VALUES(zeroblob(4000000)); PRAGMA wal_checkpoint(TRUNCATE)');
  await writeFile(script, `import { DatabaseSync } from 'node:sqlite';
import { acquireFleetReader } from ${JSON.stringify(new URL('../server/fleet-wal.mjs', import.meta.url).href)};
const release = acquireFleetReader(process.argv[2]);
const db = new DatabaseSync(process.argv[2], { readOnly: true });
db.exec('BEGIN'); db.prepare('SELECT length(v) FROM synthetic').get();
process.send('pinned');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
release();`);
  const child = fork(script, [source], { execArgv: [] });
  const closed = once(child, 'close');
  let stopWatch: (() => void) | undefined, failure: Error | undefined;
  try {
    const ready = await Promise.race([once(child, 'message'), closed.then(() => { throw new Error('Reader exited before pinning'); })]);
    assert.equal(ready[0], 'pinned');
    assert.throws(() => acquireFleetReader(source), /Another fleet export/);
    stopWatch = watchFleetReader(source, { maximumWalBytes: 1024 * 1024 }, error => {
      failure = error; child.kill('SIGKILL');
    });
    store.db.prepare('UPDATE synthetic SET v=?').run(Buffer.alloc(4000000, 42));
    const [code, signal] = await closed;
    assert.equal(code, null); assert.equal(signal, 'SIGKILL');
    assert.match(failure?.message || '', /WAL.*budget/);
    const checkpoint = store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
    assert.equal(checkpoint.log, checkpoint.checkpointed);
    assert.equal(store.db.prepare('SELECT hex(substr(v, 1, 1)) AS v FROM synthetic').get()!.v, '2A');
    const release = acquireFleetReader(source); release();
  } finally {
    stopWatch?.(); child.kill('SIGKILL'); await closed;
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('retention commits bounded batches and preserves the cutoff, memberships and last report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-retention-batches-'));
  const source = join(dir, 'fleet.sqlite'), store = new FleetStore(source);
  const now = 1800000000, cutoff = now - 30 * 86400, car = 'nyct:R160:1';
  try {
    store.observe([{ namespace: 'nyct', cars: [{ number: '1', type: 'R160' }],
      observation: { timestamp: now, location: 'Test', route: 'E', tripKey: 'synthetic' } }], now);
    const last = store.db.prepare('SELECT last FROM cars WHERE id=?').get(car);
    const event = store.db.prepare('INSERT INTO events VALUES(?,?,?)');
    const member = store.db.prepare('INSERT INTO event_cars VALUES(?,?)');
    store.db.exec('BEGIN');
    for (let i = 0; i < 5002; i++) { event.run('old-'+i, cutoff-1, '{}'); member.run('old-'+i,car); }
    event.run('boundary',cutoff,'{}'); member.run('boundary',car);
    store.db.exec('COMMIT');
    assert.equal(store.cleanupBatch(now),'more');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE timestamp<?').get(cutoff)!.n,2);
    assert.equal(store.cleanupBatch(now),'done');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM events').get()!.n,2);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM event_cars').get()!.n,2);
    assert.ok(store.db.prepare("SELECT id FROM events WHERE id='boundary'").get());
    assert.deepEqual(store.db.prepare('SELECT last FROM cars WHERE id=?').get(car),last);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { store.close(); await rm(dir,{recursive:true,force:true}); }
});
