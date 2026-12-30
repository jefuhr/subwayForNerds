import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { FleetService } from '../server/fleet';
import { FleetStore } from '../server/fleet-store.mjs';
import { TransitService } from '../server/service';
import { createServer } from '../server/index';
import { decode } from '../server/decode';
import type { FleetSnapshot } from '../shared/fleet';

test('fleet APIs use local paginated inventory, reject malformed filters, and isolate worker failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-api-'));
  let upstream = 0;
  const service = new TransitService({ fetcher: (async () => { upstream++; throw new Error('No request-time fetch'); }) as typeof fetch });
  const raw = decode(new Uint8Array(await readFile(new URL('fixtures/gtfs.pb', import.meta.url))));
  service.accept('gtfs', raw, Number(raw.header.timestamp));
  service.fleet = new FleetService(join(dir, 'fleet.sqlite'));
  const app = await createServer(service);
  try {
    await service.fleet.ready;
    const list = await app.inject('/subwaysForNerds/api/v1/fleet');
    assert.equal(list.statusCode, 200); assert.equal(list.json().rows.length, 100);
    assert.ok(list.json().coverage.find((c: any) => c.category === 'passenger').count > 4000);
    const second = await app.inject('/subwaysForNerds/api/v1/fleet?page=2');
    assert.notEqual(second.json().rows[0].id, list.json().rows[0].id);
    assert.equal((await app.inject('/subwaysForNerds/api/v1/fleet?page=-1')).statusCode, 400);
    assert.equal((await app.inject('/subwaysForNerds/api/v1/fleet/cars/not-recorded')).statusCode, 404);
    const work = await app.inject('/subwaysForNerds/api/v1/fleet?q=OL912');
    assert.equal(work.json().total, 1);
    const car = await app.inject('/subwaysForNerds/api/v1/fleet/cars/' + encodeURIComponent(work.json().rows[0].cars[0].id));
    assert.equal(car.statusCode, 200); assert.equal(car.json().cars[0].last, undefined);
    const detail = [...service.details.values()][0].train;
    const result = await app.inject('/subwaysForNerds/api/v1/trips/transfers?' + new URLSearchParams({ key: detail.key, stopId: detail.stops[0].id }));
    assert.equal(result.statusCode, 200); assert.ok(result.json().message);
    assert.equal((await app.inject('/subwaysForNerds/api/v1/trips/transfers?sequence=no')).statusCode, 400);
    await service.fleet.worker.terminate();
    assert.equal((await app.inject('/subwaysForNerds/api/v1/fleet')).statusCode, 503);
    assert.equal((await app.inject('/subwaysForNerds/api/v1/stations/602/board')).statusCode, 200);
    assert.equal(upstream, 0);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('fleet health reports a pinned checkpoint, a clear checkpoint, and the live WAL size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-wal-'));
  const file = join(dir, 'fleet.sqlite');
  const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
  const app = await createServer(service);
  const health = async () => {
    const response = await app.inject('/subwaysForNerds/api/v1/fleet/health');
    assert.equal(response.statusCode, 200);
    return response.json();
  };
  let reader: DatabaseSync | undefined;
  try {
    assert.deepEqual(await health(), {
      available: false, error: null, lastCheckpoint: null, walSizeBytes: null,
      sampledAt: null, cleanup: null, observationError: null, droppedSnapshots: 0, droppedObservations: 0, lastDropAt: null,
      offline: { available: false, generatedAt: null, error: null }, offlineV2: { available: false, error: null },
    });
    service.fleet = new FleetService(file);
    await service.fleet.ready;
    await service.fleet.list({ q: 'handshake' }, 1800000000);
    assert.equal((await health()).lastCheckpoint, null);
    const now = 1800000000, old = now - 8 * 86400;
    const observe = (timestamp: number) => service.fleet!.call('observe', [{ namespace: 'nyct',
      cars: [{ number: '1', type: 'R160' }], observation: { timestamp, route: 'E', location: 'At Test', tripKey: 'trip' },
    }], timestamp);
    await observe(old);
    reader = new DatabaseSync(file, { readOnly: true });
    reader.exec('BEGIN');
    assert.equal(reader.prepare('SELECT count(*) AS n FROM events').get()!.n, 1);

    const startedAt = Date.now();
    await service.fleet.call('cleanup', now);
    const blocked = await health();
    assert.equal(blocked.available, true);
    assert.equal(blocked.error, null);
    assert.equal(blocked.cleanup.state, 'completed');
    assert.equal(blocked.cleanup.trimFinished, true);
    assert.equal(blocked.cleanup.walTruncated, false);
    assert.ok(Date.parse(blocked.sampledAt) >= startedAt);
    assert.deepEqual(Object.keys(blocked.lastCheckpoint).sort(), ['busy', 'checkpointedFrames', 'logFrames', 'ranAt']);
    assert.equal(blocked.lastCheckpoint.busy, 1);
    assert.ok(Number.isInteger(blocked.lastCheckpoint.logFrames));
    assert.ok(Number.isInteger(blocked.lastCheckpoint.checkpointedFrames));
    assert.ok(blocked.lastCheckpoint.logFrames > blocked.lastCheckpoint.checkpointedFrames);
    assert.ok(Date.parse(blocked.lastCheckpoint.ranAt) >= startedAt && Date.parse(blocked.lastCheckpoint.ranAt) <= Date.now());
    assert.ok(blocked.walSizeBytes > 0);
    assert.equal(blocked.walSizeBytes, (await stat(file + '-wal')).size);

    reader.exec('ROLLBACK');
    await service.fleet.call('cleanup', now);
    const clear = await health();
    assert.equal(clear.cleanup.trimFinished, true);
    assert.equal(clear.cleanup.walTruncated, true);
    assert.deepEqual(clear.lastCheckpoint, { busy: 0, logFrames: 0, checkpointedFrames: 0, ranAt: clear.lastCheckpoint.ranAt });
    assert.ok(Date.parse(clear.lastCheckpoint.ranAt) >= Date.parse(blocked.lastCheckpoint.ranAt));
    assert.equal(clear.walSizeBytes, 0);

    await observe(now);
    const followingWrite = await health();
    assert.deepEqual(followingWrite.lastCheckpoint, clear.lastCheckpoint);
    assert.equal(followingWrite.cleanup.walTruncated, true);
    assert.ok(followingWrite.walSizeBytes > 0);
    assert.equal(followingWrite.walSizeBytes, (await stat(file + '-wal')).size);
  } finally { reader?.close(); await app.close(); await rm(dir, { recursive: true, force: true }); }
});

const cleanupNow = 1800000000;
const expiryCutoff = cleanupNow - 7 * 86400;
function seedExpired(store: FleetStore, count: number) {
  store.db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
    INSERT INTO events SELECT 'old-' || n, ? - n, '{}' FROM ids`).run(count, expiryCutoff);
  store.db.exec("INSERT INTO event_cars SELECT id, 'nyct:R160:1' FROM events");
}

test('the fleet worker services queued observations during cleanup without coalescing changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-observe-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.sqlite');
  const seed = new FleetStore(file);
  try {
    seedExpired(seed, 8000);
    seed.db.exec(`CREATE TABLE observation_probe (expired INTEGER);
      CREATE TRIGGER record_ingest AFTER INSERT ON events WHEN new.timestamp >= ${expiryCutoff}
      BEGIN INSERT INTO observation_probe SELECT count(*) FROM events WHERE timestamp < ${expiryCutoff}; END;`);
  } finally { seed.close(); }
  const fleet = new FleetService(file);
  try {
    await fleet.ready;
    const cleanup = fleet.call('cleanup', cleanupNow);
    for (const [index, location] of ['Before', 'Intermediate', 'After'].entries()) {
      const timestamp = cleanupNow + index;
      fleet.observe([{ namespace: 'nyct', cars: [{ number: '1', type: 'R160' }],
        observation: { timestamp, route: 'E', location, tripKey: 'trip' } }], timestamp);
    }
    await cleanup;
  } finally { await fleet.close(); }
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const remaining = reader.prepare('SELECT expired FROM observation_probe ORDER BY rowid').all();
    assert.equal(remaining.length, 3);
    assert.ok(Number(remaining[0].expired) >= 7000, 'the first waiting observation should run by the first batch boundary');
    assert.deepEqual(reader.prepare('SELECT json_extract(data, \'$.location\') AS location FROM events ORDER BY timestamp').all().map(row => row.location),
      ['Before', 'Intermediate', 'After']);
  } finally { reader.close(); }
});

test('closing the real fleet worker interrupts cleanup at a commit boundary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.sqlite');
  const count = 30000;
  const seed = new FleetStore(file);
  try { seedExpired(seed, count); } finally { seed.close(); }
  const fleet = new FleetService(file);
  await fleet.ready;
  const reader = new DatabaseSync(file, { readOnly: true });
  const countRows = () => Number(reader.prepare('SELECT count(*) AS n FROM events').get()!.n);
  try {
    const cleanup = fleet.call('cleanup', cleanupNow);
    let beforeClose = count;
    for (let i = 0; i < 100 && beforeClose === count; i++) {
      await delay(1);
      beforeClose = countRows();
    }
    await fleet.close();
    await cleanup;
    const afterClose = countRows();
    assert.ok(beforeClose > 1000 && beforeClose < count, `expected cleanup in progress, found ${beforeClose} rows`);
    assert.ok(afterClose > 0 && beforeClose - afterClose <= 1000, `cleanup drained ${beforeClose - afterClose} rows after stop`);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM event_cars').get()!.n, afterClose);
    assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { reader.close(); if (fleet.worker.threadId !== -1) await fleet.close(); }
});

function queuePositions(fleet: FleetService, count: number, extraCarAt = -1) {
  for (let index = 0; index < count; index++) {
    const timestamp = cleanupNow + index;
    const batch: FleetSnapshot[] = [{ namespace: 'nyct', cars: [{ number: '1', type: 'R160' }],
      observation: { timestamp, route: 'E', location: `Position ${index}`, tripKey: 'trip' } }];
    if (index === extraCarAt) batch.push({ ...batch[0], cars: [{ number: '2', type: 'R160' }] });
    fleet.observe(batch, timestamp);
  }
}

function writtenPositions(file: string) {
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    return reader.prepare('SELECT json_extract(data, \'$.location\') AS location FROM events ORDER BY timestamp').all().map(row => row.location);
  } finally { reader.close(); }
}

for (const { failure, sql, resultCode, attempts } of [
  { failure: 'permanent row error', sql: `CREATE TRIGGER reject_position BEFORE INSERT ON events WHEN new.timestamp=${cleanupNow}
    BEGIN SELECT RAISE(ABORT, 'permanent observation error'); END;`, resultCode: 19, attempts: 1 },
  { failure: 'persistent SQLITE_FULL', sql: `CREATE TABLE write_budget (id INTEGER PRIMARY KEY AUTOINCREMENT);
    INSERT INTO write_budget VALUES (9223372036854775807);
    CREATE TRIGGER reject_position BEFORE INSERT ON events WHEN new.timestamp=${cleanupNow}
    BEGIN INSERT INTO write_budget VALUES (NULL); END;`, resultCode: 13, attempts: 3 },
]) {
  test(`fleet drops one observation after a ${failure} and writes the next one`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-retry-limit-'));
    const file = join(dir, 'fleet.sqlite');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const seed = new FleetStore(file);
    try { seed.db.exec(sql); } finally { seed.close(); }
    const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
    const app = await createServer(service);
    const fleet = service.fleet = new FleetService(file);
    const failures: { error: string; errcode?: number }[] = [];
    fleet.worker.on('message', message => { if (message.error) failures.push(message); });
    try {
      await fleet.ready;
      const startedAt = Date.now();
      queuePositions(fleet, 2);
      const deadline = performance.now() + 2500;
      while (!writtenPositions(file).length && performance.now() < deadline) await delay(15);
      assert.deepEqual(writtenPositions(file), ['Position 1']);
      await fleet.detail('nyct:R160:1', cleanupNow + 1);
      assert.deepEqual(failures.map(failure => Number(failure.errcode) & 0xff), Array(attempts).fill(resultCode));
      if (resultCode === 13) assert.ok(failures.every(failure => /database or disk is full/.test(failure.error)));
      const health = (await app.inject('/subwaysForNerds/api/v1/fleet/health')).json();
      assert.equal(health.available, true);
      assert.equal(health.observationError, null);
      assert.equal(health.droppedSnapshots, 1);
      assert.equal(health.droppedObservations, 1);
      assert.ok(Date.parse(health.lastDropAt) >= startedAt);
    } finally { await app.close(); }
  });
}

test('a busy timeout retries the oldest observation in order when there is queue room', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.sqlite');
  const fleet = new FleetService(file);
  await fleet.ready;
  const lock = new DatabaseSync(file);
  try {
    lock.exec('BEGIN IMMEDIATE');
    queuePositions(fleet, 2);
    const deadline = performance.now() + 6000;
    while (!fleet.observationError && performance.now() < deadline) await delay(10);
    assert.match(fleet.observationError ?? '', /database is locked/);
  } finally { lock.close(); await fleet.close(); }
  assert.deepEqual(writtenPositions(file), ['Position 0', 'Position 1']);
  assert.equal(fleet.droppedSnapshots, 0);
  assert.equal(fleet.lastDropAt, null);
});

test('empty board refreshes do not queue writes or count drops, and empty input clears current reporting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-empty-'));
  const file = join(dir, 'fleet.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
  const app = await createServer(service);
  const fleet = service.fleet = new FleetService(file);
  const health = async () => (await app.inject('/subwaysForNerds/api/v1/fleet/health')).json();
  let lock: DatabaseSync | undefined;
  try {
    await fleet.ready;
    lock = new DatabaseSync(file);
    lock.exec('BEGIN IMMEDIATE');
    for (let index = 0; index < 14; index++) service.refreshBoards(cleanupNow);
    const empty = await health();
    assert.equal(empty.droppedSnapshots, 0);
    assert.equal(empty.droppedObservations, 0);
    assert.equal(empty.lastDropAt, null);
    lock.exec('ROLLBACK');
    assert.equal(lock.prepare("SELECT data FROM meta WHERE key='observedAt'").get(), undefined);

    queuePositions(fleet, 1);
    assert.equal((await fleet.detail('nyct:R160:1', cleanupNow))?.cars[0].reporting, true);
    fleet.observe([], cleanupNow + 1);
    const detail = await fleet.detail('nyct:R160:1', cleanupNow + 1);
    assert.equal(detail?.cars[0].reporting, false);
    assert.equal(detail?.history.length, 1);
    assert.equal(lock.prepare("SELECT data FROM meta WHERE key='observedAt'").get()!.data, String(cleanupNow));
  } finally { lock?.close(); await app.close(); }
});

test('a full observation queue retains the newest pending transitions and reports drops after recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-overflow-'));
  const file = join(dir, 'fleet.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
  const app = await createServer(service);
  const fleet = service.fleet = new FleetService(file);
  const health = async () => (await app.inject('/subwaysForNerds/api/v1/fleet/health')).json();
  let lock: DatabaseSync | undefined;
  try {
    await fleet.ready;
    lock = new DatabaseSync(file);
    lock.exec('BEGIN IMMEDIATE');
    const before = Date.now();
    queuePositions(fleet, 20, 1);
    const blocked = await health();
    lock.exec('ROLLBACK');
    const deadline = performance.now() + 3000;
    for (;;) {
      const detail = await fleet.detail('nyct:R160:1', cleanupNow + 19);
      if (detail?.cars[0].last?.location === 'Position 19') break;
      assert.ok(performance.now() < deadline, 'latest snapshot did not land after unlock');
      await delay(5);
    }
    assert.deepEqual(writtenPositions(file), ['Position 0', ...Array.from({ length: 8 }, (_, index) => `Position ${index + 12}`)]);
    assert.equal(blocked.droppedSnapshots, 11);
    assert.equal(blocked.droppedObservations, 12);
    assert.ok(Date.parse(blocked.lastDropAt) >= before);
    const recovered = await health();
    assert.equal(recovered.available, true);
    assert.equal(recovered.observationError, null);
    assert.equal(recovered.droppedSnapshots, 11);
    assert.equal(recovered.droppedObservations, 12);
    assert.equal(recovered.lastDropAt, blocked.lastDropAt);
  } finally { lock?.close(); await app.close(); }
});

test('fleet health stays responsive under a write lock and clears the cleanup error on recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-lock-'));
  const file = join(dir, 'fleet.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = new FleetStore(file);
  try { seedExpired(seed, 1); } finally { seed.close(); }
  const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
  const app = await createServer(service);
  const health = async () => (await app.inject('/subwaysForNerds/api/v1/fleet/health')).json();
  const fleet = service.fleet = new FleetService(file);
  let lock: DatabaseSync | undefined;
  try {
    await fleet.ready;
    await fleet.list({ q: 'handshake' }, cleanupNow);
    lock = new DatabaseSync(file);
    lock.exec('BEGIN IMMEDIATE');
    await assert.rejects(fleet.call('cleanup', cleanupNow), /database is locked/);
    const observation = fleet.call('observe', [], cleanupNow).catch(() => {});
    const workerCall = t.mock.method(fleet, 'call');
    const failed = await health().finally(() => workerCall.mock.restore());
    assert.equal(workerCall.mock.callCount(), 0, 'health must use cached state without calling the worker');
    assert.equal(failed.available, true);
    assert.equal(failed.error, null);
    assert.equal(failed.cleanup.state, 'failed');
    assert.match(failed.cleanup.error, /database is locked/);
    assert.ok(Date.parse(failed.sampledAt) > 0);
    lock.exec('ROLLBACK');
    await observation;
    await fleet.call('cleanup', cleanupNow);
    const recovered = await health();
    assert.equal(recovered.available, true);
    assert.equal(recovered.cleanup.state, 'completed');
    assert.equal(recovered.cleanup.error, null);
    assert.equal(recovered.cleanup.oldestExpiredAt, null);
  } finally { lock?.close(); await app.close(); }
});

test('backup CLI includes WAL data and refuses overwrite; unsupported migrations are nonmutating', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-backup-'));
  const source = join(dir, 'fleet.sqlite'), snapshot = join(dir, 'snapshot.sqlite');
  const db = new FleetStore(source);
  try {
    db.importRoster([{ car_number: '1', car_class: 'R160', retirement_date: 'In-Service' }], '2026-09-06', 1);
    execFileSync(process.execPath, ['scripts/fleet-db.mjs', 'backup', source, snapshot]);
    assert.throws(() => execFileSync(process.execPath, ['scripts/fleet-db.mjs', 'backup', source, snapshot], { stdio: 'pipe' }));
    const restored = new FleetStore(snapshot);
    assert.equal(restored.all(1800000000).length, 1); restored.close();
    const future = new DatabaseSync(join(dir, 'future.sqlite'));
    future.exec('CREATE TABLE migrations(version INTEGER); INSERT INTO migrations VALUES(2)');
    assert.throws(() => new FleetStore(join(dir, 'future.sqlite')), /Unsupported/);
    assert.equal(future.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get()!.n, 1);
    future.close();
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});
