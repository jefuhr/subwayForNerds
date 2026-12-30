import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from '../server/index';
import { TransitService } from '../server/service';
import { FleetStore } from '../server/fleet-store.mjs';
import { decode } from '../server/decode';
import { installLegacyFleetFixtures } from './legacy-fleet-fixtures';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { FleetSnapshot } from '../shared/fleet';

const id = 'a'.repeat(64);
const routes = [
  ['POST', 'v2/packs', 410],
  ['GET', 'v2/packs/old-job', 410],
  ['GET', 'manifest', 410],
  ['GET', `v2/artifacts/${id}.jsonl.gz`, 409],
  ['GET', `snapshots/${id}.sqlite`, 409],
  ['GET', `snapshots/${id}.sqlite.gz`, 409],
] as const;

test('retired fleet routes are terminal, non-cacheable and independent of publishers at every configured mount', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-retirement-routes-'));
  const originalState = process.env.STATE_DIR;
  process.env.STATE_DIR = dir;
  t.after(async () => { if (originalState === undefined) delete process.env.STATE_DIR; else process.env.STATE_DIR = originalState; await rm(dir, { recursive: true, force: true }); });
  const originalBase = process.env.APP_BASE;
  t.after(() => { if (originalBase === undefined) delete process.env.APP_BASE; else process.env.APP_BASE = originalBase; });
  for (const base of ['/subwaysForNerds/', '/', '/custom/transit/']) {
    process.env.APP_BASE = base;
    const service = new TransitService({ trackMapTopology: null });
    for (const property of ['offline', 'packs']) Object.defineProperty(service, property, {
      get() { assert.fail('Retired request accessed a publisher'); },
    });
    const app = await createServer(service);
    // Avoid invoking legacy stop() on the deliberately poisoned test properties.
    service.stop = async () => {};
    try {
      for (const [method, suffix, code] of routes) {
        for (const verb of method === 'GET' ? ['GET', 'HEAD'] as const : ['POST'] as const) {
          for (const headers of [{}, { range: 'bytes=0-15' }, { range: 'bytes=0-15', 'if-range': '"old-etag"' }, { 'if-none-match': '*' }, { 'if-none-match': '"old-etag"' }]) {
            const response = await app.inject({
              method: verb, url: base + 'api/v1/fleet/offline/' + suffix, headers,
              ...(verb === 'POST' ? { payload: { equipment: [], yards: [], historyDays: 7 } } : {}),
            });
            assert.equal(response.statusCode, code, `${verb} ${base}${suffix}`);
            assert.equal(response.headers['cache-control'], 'no-store');
            for (const header of ['retry-after', 'location', 'etag', 'content-range', 'accept-ranges', 'last-modified']) assert.equal(response.headers[header], undefined, header);
            assert.match(String(response.headers['content-type']), /^application\/json/);
            if (verb === 'HEAD') assert.equal(response.body, '');
            else {
              assert.ok(response.body.length < 256);
              assert.match(response.json().error, /retired.*board and trip saving/i);
            }
          }
        }
      }
      assert.equal((await app.inject(base + 'api/v1/fleet/offline/not-a-download-route')).statusCode, 404);
    } finally { await app.close(); }
  }
});

test('two production-path starts preserve legacy synthetic artifacts and keep live fleet, boards and trips working across the old export interval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-retirement-'));
  const originalState = process.env.STATE_DIR, originalBase = process.env.APP_BASE;
  const originalDefer = process.env.SFN_FLEET_DEFER_CLEANUP;
  process.env.STATE_DIR = dir; process.env.APP_BASE = '/subwaysForNerds/';
  t.after(async () => {
    if (originalState === undefined) delete process.env.STATE_DIR; else process.env.STATE_DIR = originalState;
    if (originalBase === undefined) delete process.env.APP_BASE; else process.env.APP_BASE = originalBase;
    if (originalDefer === undefined) delete process.env.SFN_FLEET_DEFER_CLEANUP; else process.env.SFN_FLEET_DEFER_CLEANUP = originalDefer;
    await rm(dir, { recursive: true, force: true });
  });
  const now = Math.floor(Date.now() / 1000);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 });
  const source = join(dir, 'fleet.sqlite');
  const store = new FleetStore(source);
  const snapshot = (timestamp: number): FleetSnapshot => ({
    namespace: 'nyct', cars: [{ number: '4149', type: 'R211A' }],
    observation: { timestamp, route: 'L', tripKey: 'synthetic', location: 'Test station ' + timestamp },
  });
  store.importRoster([{ car_number: '4149', car_class: 'R211A', retirement_date: 'In-Service' }], '2026-09-06', 1);
  store.observe([snapshot(now - 31 * 86400)], now - 31 * 86400);
  store.close();
  const raw = decode(await readFile(new URL('fixtures/gtfs.pb', import.meta.url)));
  await writeFile(join(dir, 'gtfs.json'), JSON.stringify({ raw, fetchedAt: now }));
  const legacy = join(dir, 'fleet-offline'), v2 = join(dir, 'fleet-offline-v2');
  await mkdir(legacy); await mkdir(v2);
  const bytes = await readFile(source), hash = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(legacy, hash + '.sqlite'), bytes);
  await writeFile(join(legacy, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: hash, sha256: hash, byteLength: bytes.length, generatedAt: now,
    historyStart: now - 30 * 86400, historyEnd: now, counts: { cars: 1, consists: 1, events: 1, assertions: 1 },
    downloadURL: '/subwaysForNerds/api/v1/fleet/offline/snapshots/' + hash + '.sqlite',
  }));
  // Interrupted staging and unrecognized files must not be inspected or cleaned.
  await writeFile(join(legacy, '.building-old.sqlite'), 'synthetic interrupted export');
  await writeFile(join(v2, '.building-old.jsonl.gz'), 'synthetic interrupted pack');
  const inventory = async () => {
    const result = [];
    for (const path of [legacy, v2]) for (const name of (await readdir(path)).sort()) {
      const file = join(path, name);
      result.push([file, (await stat(file)).mtimeMs, createHash('sha256').update(await readFile(file)).digest('hex')]);
    }
    return result;
  };
  const original = await inventory();
  let workers = 0, readers = 0;
  const hook = createHook({ init(_id, type) {
    if (type === 'WORKER') workers++;
    if (type === 'PROCESSWRAP') readers++;
  } });
  try {
    for (let start = 0; start < 2; start++) {
      const deferred = start === 0;
      process.env.SFN_FLEET_DEFER_CLEANUP = deferred ? '1' : '0';
      const service = new TransitService({ cacheDir: dir, trackMapTopology: null, fetcher: async () => { throw new Error('No upstream requests in startup regression'); } });
      const scheduled: Promise<void>[] = [];
      const schedule = service.schedule.bind(service);
      const startFleet = service.startFleet.bind(service);
      let startingFleet = false;
      // Run the real fleet scheduler, while suppressing unrelated startup pollers.
      t.mock.method(service, 'startFleet', () => {
        startingFleet = true;
        try { startFleet(); } finally { startingFleet = false; }
      });
      t.mock.method(service, 'schedule', (task: () => Promise<void>, interval: number) => {
        if (startingFleet) schedule(() => {
          const result = task();
          scheduled.push(result);
          return result;
        }, interval);
      });
      t.mock.method(service, 'refreshSchedules', async () => {});
      const app = await createServer(service);
      // The API also has an unrelated analytics worker, started by createServer.
      workers = 0; readers = 0;
      hook.enable();
      try {
        await service.start();
        await service.fleet!.ready;
        await Promise.allSettled(scheduled);
        const reader = new DatabaseSync(source, { readOnly: true });
        try {
          assert.equal(reader.prepare('SELECT count(*) AS n FROM events WHERE timestamp<?').get(now - 7 * 86400)!.n, deferred ? 1 : 0);
        } finally { reader.close(); }
        const carPath = '/subwaysForNerds/api/v1/fleet/cars/nyct%3AR211A%3A4149';
        const cleaned = (await app.inject(carPath)).json();
        if (!start) assert.equal(cleaned.history.length, 0);
        await service.fleet!.call('observe', [snapshot(now + start)], now + start);
        const car = await app.inject(carPath);
        assert.equal(car.statusCode, 200);
        assert.equal(car.json().cars[0].last.timestamp, now + start);
        assert.ok(car.json().history.length);
        const consistId = car.json().cars[0].last.consistId;
        assert.ok(consistId);
        const consist = await app.inject('/subwaysForNerds/api/v1/fleet/consists/' + encodeURIComponent(consistId));
        assert.equal(consist.statusCode, 200);
        assert.ok(consist.json().cars.some((member: { id: string }) => member.id === 'nyct:R211A:4149'));
        const fleet = await app.inject('/subwaysForNerds/api/v1/fleet?q=4149');
        assert.equal(fleet.statusCode, 200);
        assert.ok(fleet.json().rows.length);
        const { lastCheckpoint, walSizeBytes, cleanup, sampledAt, observationError, ...health } = (await app.inject('/subwaysForNerds/api/v1/fleet/health')).json();
        assert.deepEqual(health, { available: true, error: null, droppedSnapshots: 0, droppedObservations: 0, lastDropAt: null, offline: { available: false, generatedAt: null, error: null }, offlineV2: { available: false, error: null } });
        assert.equal(cleanup.state, deferred ? 'deferred' : 'completed');
        assert.equal(cleanup.reason, deferred ? 'operator-disabled' : null);
        assert.equal(cleanup.oldestExpiredAt, deferred ? now - 31 * 86400 : null);
        assert.equal(lastCheckpoint?.busy ?? null, deferred ? null : 0);
        assert.ok(Date.parse(sampledAt) > 0);
        assert.equal(observationError, null);
        assert.equal(walSizeBytes, (await stat(join(dir, 'fleet.sqlite-wal'))).size);
        const board = await app.inject('/subwaysForNerds/api/v1/stations/602/board');
        assert.equal(board.statusCode, 200);
        assert.ok(board.json().departures.length);
        const tripKey = board.json().departures[0].tripKey;
        const trip = await app.inject('/subwaysForNerds/api/v1/trips?' + new URLSearchParams({ key: tripKey }));
        assert.equal(trip.statusCode, 200);
        assert.equal(trip.json().train.key, tripKey);
        // Keep the old artifact on disk while exercising the exact retired URL.
        assert.equal((await app.inject('/subwaysForNerds/api/v1/fleet/offline/snapshots/' + hash + '.sqlite')).statusCode, 409);
        t.mock.timers.tick(3600001);
        await new Promise(resolve => setImmediate(resolve));
      } finally { await app.close(); }
      hook.disable();
      assert.deepEqual(await inventory(), original);
      assert.equal(workers, 1, 'Only the fleet writer thread should start during service startup');
      assert.equal(readers, 1, 'Only the fleet reader process should start during service startup');
    }
    // A fresh state root must not create the retired directories either.
    const clean = join(dir, 'clean');
    const fresh = new TransitService({ cacheDir: clean, trackMapTopology: null });
    t.mock.method(fresh, 'schedule', () => {});
    try {
      fresh.startFleet();
      await fresh.fleet!.ready;
      t.mock.timers.tick(3600001);
      await new Promise(resolve => setImmediate(resolve));
    } finally { await fresh.stop(); }
    assert.ok(!(await readdir(clean)).some(name => name.startsWith('fleet-offline')));
  } finally { hook.disable(); }
});

test('native-only compatibility fixture supplies static valid archives and staged progress without a publisher', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-legacy-ui-fixtures-'));
  const originalState = process.env.STATE_DIR;
  process.env.STATE_DIR = dir;
  t.after(async () => { if (originalState === undefined) delete process.env.STATE_DIR; else process.env.STATE_DIR = originalState; await rm(dir, { recursive: true, force: true }); });
  const offline = (process.env.APP_BASE || '/subwaysForNerds/') + 'api/v1/fleet/offline/';
  const prefix = offline + 'v2/';
  const defaultApp = await createServer(new TransitService({ cacheDir: dir, trackMapTopology: null }));
  try {
    assert.equal((await defaultApp.inject({ method: 'POST', url: prefix + 'packs', payload: { equipment: ['R211A'], yards: [], historyDays: 7 } })).statusCode, 410);
    assert.equal((await defaultApp.inject(offline + 'manifest')).statusCode, 410);
    const pack = JSON.parse(await readFile(new URL('fixtures/legacy-fleet/7-R211A.json', import.meta.url), 'utf8'));
    const snapshot = JSON.parse(await readFile(new URL('fixtures/legacy-fleet/snapshot/manifest.json', import.meta.url), 'utf8'));
    assert.equal((await defaultApp.inject(prefix + 'artifacts/' + pack.id + '.jsonl.gz')).statusCode, 409);
    assert.equal((await defaultApp.inject(offline + 'snapshots/' + snapshot.id + '.sqlite.gz')).statusCode, 409);
  } finally { await defaultApp.close(); }
  const app = await createServer(new TransitService({ cacheDir: dir, trackMapTopology: null }));
  try {
    await installLegacyFleetFixtures(app);
    for (const selection of [
      { equipment: [], yards: [], historyDays: 7 },
      { equipment: [], yards: [], historyDays: 30 },
      { equipment: ['R211A'], yards: [], historyDays: 7 },
    ]) {
      const { historyDays } = selection;
      let response = await app.inject({ method: 'POST', url: prefix + 'packs', payload: selection });
      assert.equal(response.statusCode, historyDays === 7 ? 200 : 202);
      const jobId = response.json().jobId;
      if (historyDays === 30) {
        assert.ok(response.json().progress.fraction > 0);
        response = await app.inject(prefix + 'packs/' + jobId);
        assert.equal(response.statusCode, 202);
        response = await app.inject(prefix + 'packs/' + jobId);
      }
      assert.equal(response.statusCode, 200);
      const manifest = response.json().manifest;
      assert.deepEqual(manifest.selection, selection);
      const archive = await app.inject(manifest.downloadURL);
      assert.equal(archive.statusCode, 200);
      assert.equal(archive.rawPayload.length, manifest.archiveByteLength);
      assert.equal(createHash('sha256').update(archive.rawPayload).digest('hex'), manifest.archiveSha256);
      const decoded = gunzipSync(archive.rawPayload);
      assert.equal(decoded.length, manifest.uncompressedByteLength);
      const records = decoded.toString().trimEnd().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(records[0], ['header', 2, manifest.generatedAt, manifest.historyStart, manifest.historyEnd, manifest.selection]);
      assert.deepEqual(records.at(-1), ['end', manifest.counts]);
      const cars = records.filter(record => record[0] === 'car').map(record => JSON.parse(record[2]));
      assert.equal(cars.length, manifest.counts.cars);
      assert.ok(cars.some(car => car.id === 'nyct:R211A:4149'));
      assert.ok(cars.every(car => car.reporting === false));
      assert.ok(records.some(record => record[0] === 'event' && record[4].includes('nyct:R211A:4149')));
      if (historyDays === 30) {
        // Preserve the recorded-fleet size/summary and archive scale the original
        // LoadingBarUITests exercised, rather than a tiny five-car import.
        assert.equal(manifest.counts.cars, 8442);
        assert.equal(manifest.counts.matchedCars, 8442);
        assert.equal(manifest.counts.linkedCars, 0);
        assert.equal(manifest.counts.events, 1);
        assert.equal(manifest.counts.assertions, 9814);
        assert.equal(manifest.archiveByteLength, 540523);
        assert.equal(manifest.estimatedSavedByteLength, 24586559);
        assert.ok(new Set(cars.map(car => car.equipment)).size > 1);
      } else {
        assert.ok(cars.every(car => car.equipment === 'R211A'));
      }
    }
    const snapshotResponse = await app.inject(offline + 'manifest');
    assert.equal(snapshotResponse.statusCode, 200);
    const manifest = snapshotResponse.json();
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.compression, 'gzip');
    assert.equal(manifest.id, manifest.sha256);
    const archive = await app.inject(manifest.downloadURL);
    assert.equal(archive.statusCode, 200);
    assert.equal(archive.headers['content-type'], 'application/gzip');
    assert.equal(archive.headers['content-encoding'], undefined);
    assert.equal(archive.rawPayload.length, manifest.compressedByteLength);
    assert.equal(createHash('sha256').update(archive.rawPayload).digest('hex'), manifest.compressedSha256);
    const bytes = gunzipSync(archive.rawPayload);
    assert.equal(bytes.length, manifest.byteLength);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.sha256);
    const saved = join(dir, 'legacy-test.sqlite');
    await writeFile(saved, bytes);
    const db = new DatabaseSync(saved, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
      assert.equal(db.prepare('PRAGMA quick_check').get()!.quick_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const metadata = JSON.parse(String(db.prepare("SELECT data FROM meta WHERE key='snapshot'").get()!.data));
      for (const key of ['schemaVersion', 'generatedAt', 'historyStart', 'historyEnd', 'observedAt', 'counts']) {
        assert.deepEqual(metadata[key], manifest[key]);
      }
      for (const table of ['cars', 'consists', 'events', 'assertions']) {
        assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, manifest.counts[table]);
      }
      assert.ok(db.prepare("SELECT id FROM cars WHERE id='nyct:R211A:4149'").get());
      assert.ok(db.prepare("SELECT event_id FROM event_cars WHERE car_id='nyct:R211A:4149'").get());
      assert.equal(db.prepare("SELECT count(*) AS n FROM cars WHERE json_extract(data, '$.reporting') != 0").get()!.n, 0);
    } finally { db.close(); }
    const unsupported = await app.inject({ method: 'POST', url: prefix + 'packs', payload: { equipment: ['R46'], yards: [], historyDays: 7 } });
    assert.equal(unsupported.statusCode, 400);
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('fleet-offline')));
  } finally { await app.close(); }
});
