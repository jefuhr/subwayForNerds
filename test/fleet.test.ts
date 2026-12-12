import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { FleetStore } from '../server/fleet-store.mjs';
import { fleetSnapshot } from '../server/fleet';
import type { FleetSnapshot } from '../shared/fleet';
import type { Train } from '../shared/types';

const now = 1800000000;
const raw = (number: string, equipment = 'R160') => ({ car_number: number, car_class: equipment, retirement_date: 'In-Service' });
const snapshot = (numbers = ['1', '2'], timestamp = now, location = 'At Test'): FleetSnapshot => ({ namespace: 'nyct', cars: numbers.map(number => ({ number, type: 'R160A' })), observation: { timestamp, location, locationTimestamp: timestamp, route: 'E', tripKey: 'trip', next: { name: 'Next', time: timestamp + 90 } } });

test('an automatically rolled-back fleet write preserves the original SQLITE_FULL error', () => {
  const store = new FleetStore(':memory:');
  try {
    store.db.exec(`CREATE TABLE write_budget (id INTEGER PRIMARY KEY AUTOINCREMENT);
      INSERT INTO write_budget VALUES (9223372036854775807);
      CREATE TRIGGER full_write BEFORE INSERT ON events WHEN new.timestamp=${now}
      BEGIN INSERT INTO write_budget VALUES (NULL); END;`);
    assert.throws(() => store.observe([snapshot()], now), { errcode: 13, message: /database or disk is full/ });
    for (const table of ['cars', 'consists', 'events', 'event_cars']) {
      assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
    }
    store.observe([snapshot(['1', '2'], now + 1)], now + 1);
    assert.equal(store.detail('nyct:R160:1', now + 1)!.history[0].timestamp, now + 1);
  } finally { store.close(); }
});

test('inventory deduplicates identical records and isolates reused numbers and conflicting status', () => {
  const db = new FleetStore(':memory:');
  try {
    db.importRoster([raw('1'), raw('1'), raw('1', 'R32'), { ...raw('2'), retirement_date: 'Unknown - Retired' }, raw('2')], '2026-09-06', 1);
    assert.equal(db.all(now).length, 3);
    db.importRoster([{ ...raw('4'), controller: 'AL' }, { ...raw('4'), controller: 'GE' }], '2026-09-06', 1);
    assert.equal(db.detail('nyct:R160:4', now)!.cars[0].facts!.controller, 'Conflicting source records');
    assert.match(db.detail('nyct:R160:1', now)!.cars[0].conflicts![0], /reused/);
    assert.equal(db.detail('nyct:R160:2', now)!.cars[0].lifecycle, 'Conflicting roster status');
    db.observe([snapshot(['1'])], now);
    assert.equal(db.detail('nyct:R32:1', now)!.cars[0].last, undefined);
    assert.equal(db.detail('nyct:R160:1', now)!.cars[0].reporting, true);
    assert.throws(() => db.importRoster([], '2026-09-07'), /Incomplete/);
    assert.equal(db.all(now).length, 4);
  } finally { db.close(); }
});
test('observations are monotonic, grouped, deduplicated and retain historical formations', () => {
  const db = new FleetStore(':memory:');
  try {
    db.observe([snapshot()], now);
    const first = db.list({}, now).rows[0]; assert.equal(first.cars.length, 2);
    db.observe([snapshot()], now); assert.equal(db.detail(first.id, now)!.history.length, 1);
    db.observe([snapshot(['1', '2'], now - 10, 'Old')], now);
    assert.equal(db.detail('nyct:R160:1', now)!.cars[0].last!.location, 'At Test');
    db.observe([snapshot(['2', '1'], now + 10)], now + 10);
    assert.equal(db.list({}, now + 10).rows[0].id, first.id);
    assert.equal(db.list({}, now + 10).rows[0].cars[0].number, '2');
    assert.equal(db.detail(first.id, now + 10)!.cars[0].number, '2');
    db.observe([snapshot(['1', '3'], now + 20)], now + 20);
    assert.deepEqual(db.detail(first.id, now + 20)!.cars.map(c => c.number).sort(), ['1', '2']);
    assert.equal(db.detail('nyct:R160:2', now + 20)!.cars[0].reporting, false);
    assert.equal(db.list({}, now + 20).rows.filter(r => r.reporting).length, 1);
    db.observe([], now + 21); assert.equal(db.list({}, now + 21).rows.some(r => r.reporting), false);
  } finally { db.close(); }
});
test('ambiguous simultaneous claims do not acquire a physical identity or current position', () => {
  const db = new FleetStore(':memory:');
  try {
    db.observe([snapshot()], now);
    db.observe([snapshot(['1', '2'], now + 10), snapshot(['1', '3'], now + 10)], now + 10);
    assert.equal(db.all(now + 10).filter(c => c.reporting).length, 0);
    assert.equal(db.detail('nyct:R160:1', now)!.history.length, 1);
  } finally { db.close(); }
});
test('sourced home yards, aliases and linked sets remain independent of observations', () => {
  const db = new FleetStore(':memory:');
  try {
    db.importSupplement({ cars: [{ id: 'nyct:R156:0L912', number: '0L912', equipment: 'R156', category: 'work', aliases: ['OL912'], lifecycle: 'Unverified', evidence: [{ url: 'https://example.org', date: '2026-01-01', note: 'Test' }] }], sources: [], yardRules: [{ routes: ['E'], name: 'Jamaica', date: '2026-01-01', url: 'https://example.org', note: 'Test' }] });
    assert.equal(db.list({ q: 'OL912' }, now).total, 1);
    assert.equal(db.list({ q: 'OL912' }, now).rows[0].cars[0].last, undefined);
    db.observe([snapshot()], now); db.observe([], now + 1);
    assert.equal(db.detail('nyct:R160:1', now + 1)!.cars[0].estimatedYard!.name, 'Jamaica');
    assert.equal(db.detail('nyct:R160:1', now + 31 * 86400)!.cars[0].estimatedYard, undefined);
  } finally { db.close(); }
});
test('backup and restart preserve last seen; detail and cleanup include the seven-day boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-test-'));
  let db: FleetStore | undefined;
  try {
    db = new FleetStore(join(dir, 'fleet.sqlite'));
    db.observe([snapshot(['1', '2'], now - 2, 'Old')], now);
    db.observe([snapshot(['1', '2'], now - 1, 'Boundary')], now);
    db.observe([snapshot()], now);
    db.backup(join(dir, 'backup.sqlite')); db.close();
    db = new FleetStore(join(dir, 'backup.sqlite'));
    assert.equal(db.detail('nyct:R160:1', now)!.cars[0].last!.timestamp, now);
    assert.equal(db.detail('nyct:R160:1', now)!.cars[0].reporting, false);
    const cleanupTime = now + 7 * 86400 - 1;
    const history = [now, now - 1];
    const consistId = db.detail('nyct:R160:1', now)!.cars[0].last!.consistId;
    assert.deepEqual(db.detail('nyct:R160:1', cleanupTime)!.history.map(event => event.timestamp), history);
    assert.deepEqual(db.detail(consistId, cleanupTime)!.history.map(event => event.timestamp), history);
    await db.cleanup(cleanupTime);
    assert.deepEqual(db.db.prepare('SELECT timestamp FROM events ORDER BY timestamp DESC').all().map(event => event.timestamp), history);
    await db.cleanup(cleanupTime + 2);
    assert.equal(db.detail('nyct:R160:1', cleanupTime + 2)!.history.length, 0);
    assert.equal(db.detail('nyct:R160:1', cleanupTime + 2)!.cars[0].last!.timestamp, now);
  } finally { db?.close(); await rm(dir, { recursive: true, force: true }); }
});
test('cleanup commits cascading deletes and resumes after interruption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-cleanup-'));
  const file = join(dir, 'fleet.sqlite');
  const cutoff = now - 7 * 86400;
  let store = new FleetStore(file);
  try {
    store.db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<22000)
      INSERT INTO events SELECT 'old-' || n, ? + n - 22001, '{}' FROM ids`).run(now - 31 * 86400);
    store.db.exec(`INSERT INTO event_cars SELECT id, 'nyct:R160:1' FROM events;
      INSERT INTO event_cars SELECT id, 'nyct:R160:2' FROM events;
      CREATE TRIGGER interrupt_cleanup BEFORE DELETE ON events WHEN old.id='old-1001'
      BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`);

    const cleanup = async () => store.cleanup(now);
    const interrupted = assert.rejects(cleanup(), /simulated interruption/);
    const writer = new DatabaseSync(file);
    try {
      assert.equal(writer.prepare('SELECT count(*) AS n FROM events').get()!.n, 21000);
      writer.prepare('INSERT INTO events VALUES (?, ?, ?)').run('recent', cutoff + 1, '{}');
      writer.prepare('INSERT INTO event_cars VALUES (?, ?)').run('recent', 'nyct:R160:1');
    } finally { writer.close(); await interrupted; }

    store.close();
    store = new FleetStore(file);
    assert.equal(store.db.prepare('PRAGMA journal_size_limit').get()!.journal_size_limit, 67108864);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM event_cars').get()!.n, 42001);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    store.db.exec('DROP TRIGGER interrupt_cleanup');
    await store.cleanup(now);
    assert.deepEqual(store.db.prepare('SELECT id FROM events').all().map(event => event.id), ['recent']);
    assert.deepEqual(store.db.prepare('SELECT event_id FROM event_cars').all().map(link => link.event_id), ['recent']);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
test('cleanup rechecks space and stops growing a pinned WAL before the reserve, then resumes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const reason of ['low-space', 'wal-pinned']) {
    const file = join(dir, reason + '.sqlite');
    const store = new FleetStore(file);
    let reader: DatabaseSync | undefined;
    try {
      const cutoff = now - 7 * 86400;
      store.db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<3200)
        INSERT INTO events SELECT 'old-' || n, ? + n - 3201, '{}' FROM ids`).run(cutoff);
      store.db.prepare('INSERT INTO events VALUES (?, ?, ?)').run('boundary', cutoff, '{}');
      store.db.exec("INSERT INTO event_cars SELECT id, 'nyct:R160:1' FROM events; PRAGMA wal_checkpoint(TRUNCATE)");
      let samples = 0;
      store.freeDiskBytes = () => ++samples > 1 && reason === 'low-space' ? 2 * 1024 ** 3 + 32 * 1024 ** 2 : 4 * 1024 ** 3;
      if (reason === 'wal-pinned') {
        reader = new DatabaseSync(file, { readOnly: true });
        reader.exec('BEGIN');
        assert.equal(reader.prepare('SELECT count(*) AS n FROM events').get()!.n, 3201);
      }
      await store.cleanup(now);
      const deferred = store.health().cleanup!;
      assert.equal(deferred.state, 'deferred');
      assert.equal(deferred.reason, reason);
      assert.equal(deferred.deletedEvents, 1000);
      assert.equal(deferred.oldestExpiredAt, cutoff - 2200);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM event_cars').get()!.n, 2201);
      if (reader) {
        assert.ok(store.health().walSizeBytes! > 0);
        reader.exec('ROLLBACK');
      }
      store.freeDiskBytes = () => 4 * 1024 ** 3;
      await store.cleanup(now);
      assert.equal(store.health().cleanup!.state, 'completed');
      assert.equal(store.health().cleanup!.oldestExpiredAt, null);
      assert.deepEqual(store.db.prepare('SELECT event_id FROM event_cars').all().map(row => row.event_id), ['boundary']);
      assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { reader?.close(); store.close(); }
  }
});
test('cleanup halves the next batch after a slow commit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-slow-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FleetStore(join(dir, 'fleet.sqlite'));
  try {
    store.db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<2500)
      INSERT INTO events SELECT 'old-' || n, ? + n - 2501, '{}' FROM ids`).run(now - 7 * 86400);
    const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    store.db.function('slow_batch', () => { Atomics.wait(pause, 0, 0, 275); return null; });
    store.db.exec(`CREATE TRIGGER slow_first_batch BEFORE DELETE ON events WHEN old.id='old-1'
      BEGIN SELECT slow_batch(); END;
      CREATE TRIGGER interrupt_third_batch BEFORE DELETE ON events WHEN old.id='old-1501'
      BEGIN SELECT RAISE(ABORT, 'batch size probe'); END;`);
    await assert.rejects(store.cleanup(now), /batch size probe/);
    assert.equal(store.health().cleanup!.deletedEvents, 1500);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, 1000);
  } finally { store.close(); }
});
for (const probe of ['noop', 'legacy']) {
  test(`cleanup resumes when a large WAL can checkpoint (${probe})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-large-wal-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'fleet.sqlite');
    const store = new FleetStore(file);
    let reader: DatabaseSync | undefined;
    try {
      store.freeDiskBytes = () => 4 * 1024 ** 3;
      store.db.exec("CREATE TABLE pressure (value BLOB); INSERT INTO events VALUES ('old', 1, '{}'); PRAGMA wal_checkpoint(TRUNCATE)");
      reader = new DatabaseSync(file, { readOnly: true });
      reader.exec('BEGIN');
      assert.equal(reader.prepare('SELECT count(*) AS n FROM events').get()!.n, 1);
      store.db.exec('INSERT INTO pressure VALUES (zeroblob(18 * 1024 * 1024))');
      await store.cleanup(now);
      assert.equal(store.health().cleanup!.reason, 'checkpoint-backlog');
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, 1);
      reader.exec('ROLLBACK');

      if (probe === 'legacy') {
        Object.assign(store, { supportsCheckpointNoop: false });
        const checkpoint = store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!;
        assert.ok(Number(checkpoint.log) > 0);
        assert.equal(checkpoint.log, checkpoint.checkpointed);
      }
      assert.ok(store.health().walSizeBytes! > 16 * 1024 ** 2);
      await store.cleanup(now);
      assert.equal(store.health().cleanup!.state, 'completed', probe);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, 0);
      assert.equal(store.health().walSizeBytes, 0);
    } finally { reader?.close(); store.close(); }
  });
}

test('checkpoint-only cleanup defers at the reserve and when the main file would grow into headroom', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-checkpoint-reserve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.sqlite');
  const store = new FleetStore(file);
  try {
    store.db.exec('CREATE TABLE pressure (value BLOB); PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0; INSERT INTO pressure VALUES (zeroblob(1024 * 1024))');
    const mainBytes = statSync(file).size;
    const walBytes = store.health().walSizeBytes;
    const reserve = 2 * 1024 ** 3;
    for (const free of [reserve, reserve + 320 * 1024 ** 2 + 4096]) {
      store.freeDiskBytes = () => free;
      await store.cleanup(now);
      assert.equal(store.health().cleanup!.state, 'deferred');
      assert.equal(store.health().cleanup!.reason, 'checkpoint-low-space');
      assert.equal(store.health().cleanup!.oldestExpiredAt, null);
      assert.equal(store.health().cleanup!.trimFinished, true);
      assert.equal(store.health().cleanup!.walTruncated, null);
      assert.equal(store.health().lastCheckpoint, null);
      assert.equal(statSync(file).size, mainBytes);
      assert.equal(store.health().walSizeBytes, walBytes);
    }
    let samples = 0;
    store.freeDiskBytes = () => ++samples === 1 ? 4 * 1024 ** 3 : reserve;
    await store.cleanup(now);
    assert.equal(store.health().cleanup!.reason, 'checkpoint-low-space');
    assert.equal(store.health().lastCheckpoint, null);
    assert.equal(store.health().walSizeBytes, walBytes);
    assert.ok(statSync(file).size > mainBytes, 'the guarded passive probe ran before space fell');

    store.freeDiskBytes = () => 4 * 1024 ** 3;
    await store.cleanup(now);
    assert.equal(store.health().cleanup!.state, 'completed');
    assert.equal(store.health().cleanup!.trimFinished, true);
    assert.equal(store.health().cleanup!.walTruncated, true);
    assert.equal(store.health().walSizeBytes, 0);
    assert.ok(statSync(file).size > mainBytes);
  } finally { store.close(); }
});
test('next stop skips the current platform, skipped and passed predictions', () => {
  const train: Train = { key: 't', tripId: 't', route: 'E', feed: 'gtfs-ace', destination: 'End', direction: 'NORTH', timestamp: now, alerts: [],
    consist: { cars: [{ number: '1', type: 'R160' }], updatedAt: now, fetchedAt: now, source: 'helium' },
    position: { stopId: 'A', name: 'Current', status: 'STOPPED_AT', timestamp: now }, stops: [
      { id: 'A', name: 'Current', arrival: now, departure: now + 20 },
      { id: 'B', name: 'Skipped', relationship: 'SKIPPED', arrival: now + 30, departure: now + 30 },
      { id: 'C', name: 'Next', arrival: now + 90, departure: now + 100 },
    ] };
  assert.equal(fleetSnapshot(train, now)!.observation.next!.name, 'Next');
  train.stops = []; assert.equal(fleetSnapshot(train, now)!.observation.next, undefined);
  train.assigned = false; assert.equal(fleetSnapshot(train, now), undefined);
});

test('fleet ordering keeps numeric car names, tied identities and documented members stable', () => {
  const db = new FleetStore(':memory:');
  try {
    const numbers = ['100', '02', '2', '10', '1', '0L912', '0L91', '11A', '11'];
    db.importRoster([...numbers.map(number => raw(number)), raw('2', 'R32')], '2026-09-06', 1);
    const expected = db.all(now).sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }) || a.id.localeCompare(b.id));
    assert.deepEqual(db.list({ view: 'cars' }, now).rows.map(row => row.id), expected.map(car => car.id));
    const linked = numbers.map(number => ({ id: `nyct:R160:${number}`, number, equipment: 'R160', category: 'passenger' as const,
      lifecycle: 'In-Service', aliases: [], fixedSet: 'set:ordering-fixture', evidence: [{ url: 'https://example.org', date: '2026-09-06', note: 'Ordering fixture' }] }));
    db.importSupplement({ cars: linked, sources: [] });
    assert.deepEqual(db.list({}, now).rows.find(row => row.id === 'set:ordering-fixture')!.cars.map(car => car.number),
      [...numbers].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  } finally { db.close(); }
});
