import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { FleetReadBusy, FleetService } from '../server/fleet';
import { FleetStore } from '../server/fleet-store.mjs';
import { TransitService } from '../server/service';
import { createServer } from '../server/index';
import type { FleetSnapshot } from '../shared/fleet';
import { readerProbe, until } from './fixtures/fleet-reader-probe';

const car = 'nyct:R160:900001';
const anchor = 'nyct:R160:900002';
const api = (process.env.APP_BASE || '/subwaysForNerds/') + 'api/v1/fleet';
const url = (id: string) => `${api}/cars/${encodeURIComponent(id)}`;
function sample(timestamp: number, id = car): FleetSnapshot {
  return { namespace: 'nyct', cars: [{ number: id.split(':')[2], type: 'R160' }], observation: {
    timestamp, route: 'E', location: `Position ${timestamp}`, tripKey: 'synthetic',
  } };
}

async function fixture(t: TestContext, mode: Parameters<typeof readerProbe>[1], options?: ConstructorParameters<typeof FleetService>[1]) {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-review-'));
  const file = join(dir, 'synthetic.sqlite');
  const seed = new FleetStore(file);
  try { seed.importRoster([{ car_number: '900001', car_class: 'R160' }], '2026-01-01', 1); }
  finally { seed.close(); }
  const probe = readerProbe(dir, mode);
  const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
  const originalState = process.env.STATE_DIR;
  process.env.STATE_DIR = dir;
  const app = await createServer(service);
  if (originalState === undefined) delete process.env.STATE_DIR; else process.env.STATE_DIR = originalState;
  const fleet = service.fleet = new FleetService(file, options);
  t.after(async () => {
    probe.release(1000);
    await app.close();
    probe.close();
    await rm(dir, { recursive: true, force: true });
  });
  await fleet.ready;
  return { fleet, file, probe, app, health: async () => (await app.inject(`${api}/health`)).json() };
}

test('WAL pressure sheds sequential fleet reads and recovers after a reader-free checkpoint', async t => {
  const limit = 512 * 1024;
  const { fleet, file, probe, app } = await fixture(t, 'serial', { walReadLimitBytes: limit });
  await fleet.call('observe', [sample(1000)], 1000);
  const pin = new DatabaseSync(file, { readOnly: true });
  let complete = 0;
  try {
    pin.exec('BEGIN');
    pin.prepare('SELECT count(*) FROM events').get();
    for (let n = 1; n <= 70; n++) {
      const read = fleet.detail(car, 1000 + n);
      void read.catch(() => {});
      await probe.waitFor('history', n);
      await fleet.call('observe', [sample(1000 + n)], 1000 + n);
      probe.release(n);
      assert.equal((await read)?.cars[0].last?.timestamp, 999 + n);
      complete++;
      if ((await stat(file + '-wal')).size >= limit) break;
    }
    assert.ok(complete > 1 && (await stat(file + '-wal')).size >= limit);
    const shed = await app.inject(`${api}?q=pressure`);
    assert.equal(shed.statusCode, 503);
    assert.equal(shed.headers['retry-after'], '1');
    await fleet.call('observe', [sample(1200)], 1200);
    assert.equal((await app.inject(`${api}?q=pressure`)).statusCode, 503);
  } finally { pin.close(); }
  const deadline = performance.now() + 6000;
  for (;;) {
    const response = await app.inject(`${api}?q=900001`);
    if (response.statusCode === 200) break;
    assert.equal(response.statusCode, 503);
    assert.ok(performance.now() < deadline, 'reader should recover after a successful checkpoint');
    await delay(20);
  }
  assert.ok((await stat(file + '-wal')).size < limit);
  t.diagnostic(`shed after ${complete} sequential reads, WAL after recovery ${(await stat(file + '-wal')).size} B`);
});

for (const stop of ['abort', 'deadline'] as const) test(`active fleet ${stop} stops synchronous SQL and allows reader recovery`, async t => {
  const { fleet, file, probe, app, health } = await fixture(t, 'native', { readDeadlineMs: stop === 'abort' ? 3500 : 750 });
  await fleet.call('observe', [sample(1000)], 1000);
  const request = stop === 'abort' ? get(await app.listen({ host: '127.0.0.1', port: 0 }) + url(car)) : undefined;
  request?.on('error', () => { /* Destroying the client resets the socket. */ });
  const read = stop === 'deadline' ? app.inject(url(car)).then(response => response) : undefined;
  await probe.waitFor('history');
  const started = performance.now();
  if (stop === 'abort') {
    request!.destroy();
  } else {
    const response = await read;
    assert.ok(response && 'statusCode' in response);
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers['retry-after'], '1');
  }
  await until(() => probe.isStopped(0), 'blocked reader must exit');
  assert.ok(performance.now() - started < 2500, 'reader must exit before the 4.5 s SQLite probe returns');
  const db = new DatabaseSync(file);
  try { assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy, 0); }
  finally { db.close(); }
  const deadline = performance.now() + 6000;
  while (!(await health()).available) {
    assert.ok(performance.now() < deadline, 'reader must recover after exit');
    await delay(10);
  }
  assert.equal((await app.inject(`${api}?q=900001`)).statusCode, 200);
});

test('repeated query deadlines do not open the reader cooldown', async t => {
  const { fleet, app, probe, health } = await fixture(t, 'hold', { readDeadlineMs: 500 });
  await fleet.call('observe', [sample(1000)], 1000);
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await app.inject(url(car));
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers['retry-after'], '1');
    assert.equal(probe.isStopped(attempt), true);
    await until(() => fleet.readAvailable, `reader should recover after deadline ${attempt + 1}`);
    assert.equal((await health()).error, null);
  }
  assert.equal((await app.inject(`${api}?q=900001`)).statusCode, 200);
});

test('a fast HTTP detail queued behind a timed-out list runs on the replacement reader', async t => {
  const { fleet, app, probe } = await fixture(t, 'slow-list', { readDeadlineMs: 750 });
  await fleet.call('observe', [sample(1000)], 1000);
  const list = app.inject(`${api}?q=900001`).then(response => response);
  await probe.waitFor('list');
  const detail = fleet.detail.bind(fleet);
  let markQueued!: () => void;
  const queued = new Promise<void>(resolve => { markQueued = resolve; });
  fleet.detail = (...args) => { const read = detail(...args); markQueued(); return read; };
  const waiting = app.inject(url(car)).then(response => response);
  await queued;
  const failed = await list;
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.headers['retry-after'], '1');
  assert.equal(probe.isStopped(0), true);
  const result = await waiting;
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().cars[0].id, car);
  assert.equal((await probe.waitFor('history')).reader, 2);
});

test('a reader process that repeatedly crashes still opens the cooldown', async t => {
  const { fleet, app, probe, health } = await fixture(t, 'opening');
  await probe.waitFor('opening');
  probe.release();
  for (let crash = 0; crash < 4; crash++) {
    await until(() => fleet.readAvailable, `reader should open before crash ${crash + 1}`);
    await probe.stopReader(crash);
  }
  assert.equal((await health()).available, false);
  assert.match((await health()).error, /reader process exited/);
  assert.ok(fleet['retryReaderAfter'] - performance.now() > 25000);
  assert.equal((await app.inject(api)).statusCode, 503);
  assert.equal(probe.steps.filter(step => step.step === 'opening').length, 4);
});

test('fleet validates the configured reader deadline and retains the 3000 ms default', async t => {
  for (const [value, expected] of [
    [undefined, 3000], ['15000', 15000], ['1000', 1000], ['30000', 30000],
    ['', 3000], ['999', 3000], ['30001', 3000], ['-1000', 3000],
    ['15e3', 3000], ['15000.5', 3000], ['15000ms', 3000], ['15000\n', 3000], ['NaN', 3000],
  ] as const) await t.test(String(value), async subtest => {
    const previous = process.env.SFN_FLEET_READ_DEADLINE_MS;
    if (value === undefined) delete process.env.SFN_FLEET_READ_DEADLINE_MS;
    else process.env.SFN_FLEET_READ_DEADLINE_MS = value;
    try {
      const { fleet } = await fixture(subtest, 'slow');
      assert.equal(fleet['limits'].readDeadlineMs, expected);
    } finally {
      if (previous === undefined) delete process.env.SFN_FLEET_READ_DEADLINE_MS;
      else process.env.SFN_FLEET_READ_DEADLINE_MS = previous;
    }
  });
});

test('the environment deadline governs a dispatched read without an options override', async t => {
  const previous = process.env.SFN_FLEET_READ_DEADLINE_MS;
  process.env.SFN_FLEET_READ_DEADLINE_MS = '1000';
  try {
    const { fleet, app, probe } = await fixture(t, 'native');
    await fleet.call('observe', [sample(1000)], 1000);
    const read = app.inject(url(car)).then(response => response);
    await probe.waitFor('history');
    const started = performance.now();
    assert.equal((await read).statusCode, 503);
    assert.equal(probe.isStopped(0), true);
    assert.ok(performance.now() - started < 2300, 'configured deadline should retire the reader before the default');
  } finally {
    if (previous === undefined) delete process.env.SFN_FLEET_READ_DEADLINE_MS;
    else process.env.SFN_FLEET_READ_DEADLINE_MS = previous;
  }
});

for (const phase of ['queued', 'retry'] as const) test(`${phase} HTTP detail takes its clock from the established snapshot`, async t => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock * 1000);
  const { fleet, probe, app } = await fixture(t, phase === 'queued' ? 'hold' : 'pin', { clock: () => clock });
  let holding: Promise<unknown> | undefined;
  if (phase === 'queued') {
    await fleet.call('observe', [sample(1000, anchor)], 1000);
    holding = fleet.detail(anchor, 1000);
    void holding.catch(() => {});
    await probe.waitFor('history');
  }
  let markRequest!: () => void;
  const reached = new Promise<void>(resolve => { markRequest = resolve; });
  const detail = fleet.detail.bind(fleet);
  fleet.detail = (...args) => { const read = detail(...args); markRequest(); return read; };
  const response = app.inject(url(car)).then(value => value);
  await reached;
  if (phase === 'retry') await probe.waitFor('pin');
  clock = 1001;
  await fleet.call('observe', [sample(910)], clock);
  probe.release();
  await holding;
  const result = await response;
  assert.equal(result.statusCode, 200);
  const data = result.json();
  assert.equal(data.generatedAt, 1001);
  assert.equal(data.cars[0].last.timestamp, 910);
  assert.equal(data.cars[0].reporting, false);
});

test('fleet caps all live subscribers and reuses capacity after abort, completion and worker error', async t => {
  const { fleet, probe, app } = await fixture(t, 'serial', { readSubscriberLimit: 3 });
  await fleet.call('observe', [sample(1000)], 1000);
  const active = fleet.detail(car, 1000);
  void active.catch(() => {});
  const controller = new AbortController();
  const leaving = assert.rejects(fleet.detail(car, 1000, controller.signal), { name: 'AbortError' });
  const duplicate = fleet.detail(car, 1000);
  void duplicate.catch(() => {});
  await probe.waitFor('history');
  const excess = assert.rejects(fleet.detail(car, 1000), FleetReadBusy);
  await Promise.race([excess, delay(250, undefined, { ref: false }).then(() => assert.fail('duplicate exceeded the subscriber budget without rejection'))]);
  const overloaded = await app.inject(url(car));
  assert.equal(overloaded.statusCode, 503);
  assert.equal(overloaded.headers['retry-after'], '1');
  controller.abort();
  await leaving;
  const replacement = fleet.detail(car, 1000);
  void replacement.catch(() => {});
  probe.release();
  assert.strictEqual(await active, await duplicate);
  assert.strictEqual(await active, await replacement);
  // Admit three more after successful settlement, then force the reader to exit.
  const failed = [fleet.detail(car, 1001), fleet.detail(car, 1001), fleet.detail(car, 1001)];
  const settled = Promise.allSettled(failed);
  await probe.waitFor('history', 2);
  await probe.stopReader(0);
  assert.ok((await settled).every(result => result.status === 'rejected'));
  await until(() => fleet.readAvailable, 'reader must reopen after failure');
  const fresh = await Promise.all([fleet.detail(car, 1002), fleet.detail(car, 1002), fleet.detail(car, 1002)]);
  assert.ok(fresh.every(Boolean));
});

for (const mode of ['opening', 'failed-open'] as const) test(`fleet health waits for ${mode} reader handshake and writer stays ready`, async t => {
  const { fleet, probe, health } = await fixture(t, mode);
  await probe.waitFor('opening');
  assert.equal((await health()).available, false);
  await fleet.call('observe', [sample(1000)], 1000);
  probe.release();
  if (mode === 'failed-open') {
    await probe.waitFor('opening', 2);
    assert.equal((await health()).available, false);
    probe.release();
  }
  const deadline = performance.now() + 6000;
  for (;;) {
    const state = await health();
    if (state.available) { assert.equal(state.error, null); break; }
    assert.ok(performance.now() < deadline, 'health must recover after reader handshake');
    await delay(10);
  }
  assert.equal((await fleet.detail(car, 1000))?.cars[0].last?.timestamp, 1000);
});

test('four reads abandoned before pin dispatch keep the reader and queued clients available', async t => {
  const { fleet, probe, app } = await fixture(t, 'opening', { readDeadlineMs: 200 });
  await probe.waitFor('opening');
  probe.release();
  await until(() => fleet.readAvailable, 'reader must be ready');
  await fleet.call('observe', [sample(1000)], 1000);
  const send = fleet.worker.postMessage.bind(fleet.worker);
  const held: (() => void)[] = [];
  let blocking = true;
  fleet.worker.postMessage = (message, transfer) => {
    if (blocking && message.action === 'current') held.push(() => send(message, transfer));
    else send(message, transfer);
  };
  try {
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      const abandoned = assert.rejects(fleet.detail(car, 1000 + i, controller.signal), { name: 'AbortError' });
      controller.abort();
      await abandoned;
    }
    const unrelated = app.inject(`${api}?q=900001`).then(response => response);
    await until(() => held.length > 0, 'writer capture should be held');
    await delay(320);
    assert.equal(probe.isStopped(0), false, 'no pin RPC was sent and the idle reader must survive');
    assert.equal(fleet.readAvailable, true);
    blocking = false;
    for (const deliver of held.splice(0)) deliver();
    assert.equal((await unrelated).statusCode, 200);
    assert.equal(probe.steps.filter(step => step.step === 'opening').length, 1);
  } finally {
    blocking = false;
    for (const deliver of held) deliver();
  }
});

test('four pinned aborts recycle the child without opening the failure circuit', async t => {
  const { fleet, probe } = await fixture(t, 'hold');
  await fleet.call('observe', [sample(1000)], 1000);
  for (let n = 0; n < 4; n++) {
    const controller = new AbortController();
    const read = assert.rejects(fleet.detail(car, 1000, controller.signal), { name: 'AbortError' });
    await probe.waitFor('history', n + 1);
    controller.abort();
    await read;
    await until(() => probe.isStopped(n), 'pinned reader must exit');
    await until(() => fleet.readAvailable, 'abandoned reads must not open the failure circuit');
  }
  assert.equal((await fleet.list({ q: '900001' }, 1000)).rows.length, 1);
});

test('conditional detail does not coalesce across the 90-second reporting boundary', async t => {
  let clock = 1000;
  const { fleet, probe, app } = await fixture(t, 'serial', { clock: () => clock });
  await fleet.call('observe', [sample(910)], 1000);
  probe.release(1);
  const old = await app.inject(url(car));
  assert.equal(old.statusCode, 200);
  assert.equal(old.json().cars[0].reporting, true);
  const held = app.inject(url(car)).then(response => response);
  await probe.waitFor('history', 2);

  clock = 1001;
  const detail = fleet.detail.bind(fleet);
  let markAdmission!: () => void;
  const admitted = new Promise<void>(resolve => { markAdmission = resolve; });
  fleet.detail = (...args) => { const read = detail(...args); markAdmission(); return read; };
  const conditional = app.inject({ url: url(car), headers: { 'if-none-match': old.headers.etag } }).then(response => response);
  await admitted;
  probe.release(3);
  assert.equal((await held).headers.etag, old.headers.etag);
  const later = await conditional;
  assert.equal(later.statusCode, 200);
  assert.notEqual(later.headers.etag, old.headers.etag);
  assert.equal(later.json().generatedAt, 1001);
  assert.equal(later.json().cars[0].reporting, false);
});

test('checkpoint recovery distinguishes reusable WAL and a blocked low-space checkpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-review-wal-'));
  const file = join(dir, 'synthetic.sqlite');
  const store = new FleetStore(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM events').get();
    for (let i = 0; i < 10; i++) store.observe([sample(1000 + i)], 1000 + i);
    store.freeDiskBytes = () => 0;
    assert.equal(store.checkpointForReads(32 * 1024), 'checkpoint-low-space');
  } finally { reader.close(); }
  store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  const size = (await stat(file + '-wal')).size;
  assert.ok(size > 32 * 1024);
  assert.equal(store.checkpointForReads(32 * 1024), 'reusable');
  assert.equal((await stat(file + '-wal')).size, size);
});

test('an over-budget idle reader is recycled before giving its slot to queued work', async t => {
  const { fleet, probe } = await fixture(t, 'memory');
  await fleet.call('observe', [sample(1000)], 1000);
  const detail = fleet.detail(car, 1000);
  const list = fleet.list({ q: '900001' }, 1000);
  assert.equal((await detail)?.cars[0].reporting, true);
  assert.equal((await list).rows[0].reporting, true);
  assert.equal(probe.isStopped(0), true);
  assert.equal(fleet.readAvailable, true);
});

test('WAL checkpoint blockage backs off while large commits continue', async t => {
  const { fleet, file, app, health } = await fixture(t, 'slow', { walReadLimitBytes: 512 * 1024 });
  await fleet.call('observe', [sample(1000)], 1000);
  const pin = new DatabaseSync(file, { readOnly: true });
  const post = fleet.worker.postMessage.bind(fleet.worker);
  const attempts: number[] = [];
  fleet.worker.postMessage = (message, transfer) => {
    if (message.action === 'checkpointForReads') attempts.push(performance.now());
    post(message, transfer);
  };
  try {
    pin.exec('BEGIN');
    pin.prepare('SELECT count(*) FROM events').get();
    const loads = Array.from({ length: 320 }, (_, i) => sample(1001, `nyct:R160:${910000 + i}`));
    const writes: number[] = [];
    for (let n = 0; n < 4; n++) {
      for (const load of loads) {
        load.observation.timestamp = 1001 + n;
        load.observation.location = `${n} ` + 'Synthetic checkpoint pressure '.repeat(80);
      }
      const started = performance.now();
      await fleet.call('observe', loads, 1001 + n);
      writes.push(performance.now() - started);
      assert.equal((await app.inject(api)).statusCode, 503);
    }
    await until(() => attempts.length >= 2, 'pressure should retry the blocked checkpoint');
    assert.ok(attempts[1] - attempts[0] >= 400, 'a failed checkpoint must increase the retry delay');
    assert.match((await health()).error, /checkpoint blocked/);
    assert.ok(Math.max(...writes) < 1000, 'synthetic commits should keep completing under checkpoint pressure');
    t.diagnostic(`large commit acknowledgements in ms: ${writes.map(ms => ms.toFixed(1)).join(', ')}`);
  } finally { pin.close(); }
});
