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
