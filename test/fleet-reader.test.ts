import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { FleetReadBusy, FleetService } from '../server/fleet';
import { TransitService } from '../server/service';
import { createServer } from '../server/index';
import { FleetStore } from '../server/fleet-store.mjs';
import type { FleetSnapshot } from '../shared/fleet';
import { readerProbe, until } from './fixtures/fleet-reader-probe';

const now = 1800000000;
const car = 'nyct:R160:900001';
function snapshot(position: number, number = '900001'): FleetSnapshot {
  return { namespace: 'nyct', cars: [{ number, type: 'R160' }], observation: {
    timestamp: now + position, route: 'E', location: `Position ${position}`, tripKey: 'synthetic',
  } };
}

test('a pinned history read leaves writer progress and burst drops unchanged', async t => {
  async function runBurst(withRead: boolean) {
    const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-reader-'));
    const file = join(dir, 'synthetic.sqlite');
    const probe = readerProbe(dir, 'hold', { holdWriterCommits: true });
    let service: FleetService | undefined;
    try {
      const fleet = service = new FleetService(file);
      await fleet.ready;
      await fleet.call('observe', [snapshot(0)], now);
      await until(() => fleet.readAvailable, 'reader must be ready before either burst');
      const read = withRead ? fleet.detail(car, now) : undefined;
      let readSettled = false;
      if (read) {
        void read.then(() => { readSettled = true; }, () => { readSettled = true; });
        await probe.waitFor('history');
      }

      const acknowledged: number[] = [];
      const call = fleet.call.bind(fleet);
      fleet.call = async <T>(action: string, ...args: unknown[]): Promise<T> => {
        const result = await call<T>(action, ...args);
        if (action === 'observe') acknowledged.push(Number(args[1]) - now);
        return result;
      };
      const submit = (batch: number) => fleet.observe([snapshot(batch)], now + batch);

      // Fill one running slot and eight waiting slots, then let two writes
      // acknowledge before submitting the last three batches in the burst.
      probe.allowCommits(0);
      submit(1);
      await probe.waitFor('commit');
      for (let batch = 2; batch <= 9; batch++) submit(batch);
      probe.allowCommits(2);
      await probe.waitFor('commit', 3);
      assert.deepEqual(acknowledged, [1, 2]);
      for (let batch = 10; batch <= 12; batch++) submit(batch);
      probe.allowCommits(12);

      const expectedAcks = 12 - fleet.droppedSnapshots;
      await until(() => acknowledged.length === expectedAcks, 'writer must acknowledge retained batches before the history read is released');
      if (read) {
        assert.equal(readSettled, false, 'history must still hold its snapshot while writes finish');
        probe.release();
        assert.equal((await read)?.history.length, 1);
      }
      await fleet.close();
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const persisted = db.prepare('SELECT timestamp FROM events ORDER BY timestamp').all().map(row => Number(row.timestamp) - now);
        assert.deepEqual(persisted, [0, ...acknowledged]);
      } finally { db.close(); }
      return { acknowledged, droppedBatches: fleet.droppedSnapshots, droppedObservations: fleet.droppedObservations };
    } finally {
      probe.allowCommits(12);
      probe.release();
      if (service && service.worker.threadId !== -1) await service.close();
      probe.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  const control = await runBurst(false);
  const withRead = await runBurst(true);
  t.diagnostic(JSON.stringify({ submitted: 12, control, withRead }));
  assert.deepEqual(control, {
    acknowledged: [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12], droppedBatches: 1, droppedObservations: 1,
  });
  assert.deepEqual(withRead, control);
});

test('fleet overload sheds distinct reads, and disconnects free waiting capacity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-admission-'));
  const probe = readerProbe(dir, 'hold');
  const originalState = process.env.STATE_DIR;
  process.env.STATE_DIR = dir;
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  const pending: Promise<unknown>[] = [];
  const track = <T>(read: Promise<T>) => {
    pending.push(read);
    void read.catch(() => {});
    return read;
  };
  try {
    const service = new TransitService({ cacheDir: dir, trackMapTopology: null });
    const server = await createServer(service);
    app = server;
    const fleet = service.fleet = new FleetService(join(dir, 'synthetic.sqlite'));
    await fleet.call('observe', [snapshot(0), snapshot(0, '900002')], now);
    const active = track(fleet.detail(car, now));
    const duplicate = track(fleet.detail(car, now));
    const left = new AbortController();
    const leftRead = assert.rejects(fleet.detail(car, now, left.signal), { name: 'AbortError' });
    await probe.waitFor('history');
    left.abort();
    await leftRead;
    const first = track(fleet.list({ q: '900001', view: 'cars' }, now));
    const reordered = track(fleet.list({ view: 'cars', q: '900001' }, now));
    const waiting = [track(fleet.list({ q: '900002' }, now)), track(fleet.list({ q: '900003' }, now))];

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const api = (process.env.APP_BASE || '/subwaysForNerds/') + 'api/v1/fleet';
    const abandonedId = 'nyct:R160:900002';
    const detail = fleet.detail.bind(fleet);
    let notifyDisconnect!: () => void;
    let notifyAdmission!: () => void;
    const disconnected = new Promise<void>(resolve => { notifyDisconnect = resolve; });
    const admitted = new Promise<void>(resolve => { notifyAdmission = resolve; });
    fleet.detail = (id, time, signal) => {
      const result = detail(id, time, signal);
      if (id === abandonedId) {
        signal?.addEventListener('abort', notifyDisconnect, { once: true });
        notifyAdmission();
      }
      return result;
    };
    const request = get(base + api + '/cars/' + encodeURIComponent(abandonedId));
    request.on('error', () => { /* Destroying the client resets the socket. */ });
    await Promise.race([admitted, delay(2000, undefined, { ref: false }).then(() => assert.fail('queued request never reached the route'))]);
    for (const url of [api + '?q=overflow', api + '/consists/overflow']) {
      const response = await server.inject({ url });
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['retry-after'], '1');
      assert.match(response.json().error, /reads are busy/);
    }
    request.destroy();
    await Promise.race([disconnected, delay(2000, undefined, { ref: false }).then(() => assert.fail('HTTP disconnect was not observed'))]);
    const replacement = track(fleet.list({ q: 'replacement' }, now));
    await assert.rejects(fleet.list({ q: 'overflow' }, now), FleetReadBusy);
    probe.release();

    assert.strictEqual(await active, await duplicate);
    assert.strictEqual(await first, await reordered);
    await Promise.all([...waiting, replacement]);
    const history = probe.steps.filter(entry => entry.step === 'history');
    assert.equal(history.length, 1, 'abandoned queued detail must never run');
    assert.notEqual(history[0].threadId, fleet.worker.threadId);
    const writeProbe = await probe.waitFor('write-probe');
    assert.equal(writeProbe.threadId, history[0].threadId);
    assert.equal(Number(writeProbe.errcode) & 0xff, 8, 'reader DDL must fail with SQLITE_READONLY');

    await probe.stopReader(0);
    assert.equal((await server.inject({ url: api })).statusCode, 503);
    assert.equal((await server.inject({ url: api + '/health' })).json().available, false);
    fleet.observe([snapshot(1)], now + 1);
    await fleet.call('current'); // FIFO barrier on the writer after the observation.
    assert.equal(fleet.droppedSnapshots, 0);
    const db = new DatabaseSync(join(dir, 'synthetic.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()!.n, 3); }
    finally { db.close(); }
  } finally {
    probe.release();
    await app?.close();
    await Promise.allSettled(pending);
    if (originalState === undefined) delete process.env.STATE_DIR; else process.env.STATE_DIR = originalState;
    probe.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a commit between membership capture and the SQLite snapshot forces a retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-generation-'));
  const probe = readerProbe(dir, 'pin');
  const fleet = new FleetService(join(dir, 'synthetic.sqlite'));
  try {
    await fleet.call('observe', [snapshot(0)], now);
    const read = fleet.detail(car, now + 1);
    await probe.waitFor('pin');
    const update = snapshot(1);
    update.cars.push({ number: '900002', type: 'R160' });
    await fleet.call('observe', [update], now + 1);
    probe.release();
    const result = await read;
    assert.equal(result?.cars[0].reporting, true);
    assert.equal(result.cars[0].last?.location, 'Position 1');
    assert.equal(probe.steps.filter(entry => entry.step === 'pin').length, 2);
  } finally {
    probe.release();
    await fleet.close();
    probe.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('isolated fleet reads match the original store across retention, tied events and formations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-fleet-parity-'));
  const file = join(dir, 'synthetic.sqlite');
  const legacy = new FleetStore(':memory:');
  const seed = new FleetStore(file);
  let fleet: FleetService | undefined;
  try {
    const secondCar = 'nyct:R160:900002';
    const fixedSet = 'set:synthetic';
    for (const store of [seed, legacy]) {
      store.importRoster([{ car_number: '900001', car_class: 'R160', retirement_date: 'Retired' }], '2026-09-01', 1);
      store.importSupplement({ sources: [], cars: [car, secondCar].map((id, index) => ({
        id, number: String(900001 + index), equipment: 'R160', category: 'passenger', fixedSet,
        lifecycle: 'In-Service', aliases: [], evidence: [{ url: 'https://example.test', date: '2026-09-01', note: 'Synthetic' }],
      })) });
    }
    seed.close();
    legacy.importSupplement(JSON.parse(await readFile(new URL('../data/fleet-supplement.json', import.meta.url), 'utf8')));
    fleet = new FleetService(file);
    const write = async (batch: FleetSnapshot[]) => {
      const time = batch[0].observation.timestamp;
      legacy.observe(batch, time);
      await fleet!.call('observe', batch, time);
    };
    const cutoff = now - 7 * 86400;
    const group = (position: number, reverse = false) => {
      const item = snapshot(position);
      item.cars.push({ number: '900002', type: 'R160' });
      if (reverse) item.cars.reverse();
      return item;
    };
    await write([group(cutoff - now - 1)]);
    await write([group(cutoff - now)]);
    const tie = group(cutoff - now);
    tie.observation.location = 'Equal timestamp, different position';
    await write([tie]);
    await write([snapshot(-1)]);
    await write([group(0, true)]);
    const consist = legacy.detail(car, now)!.cars[0].last!.consistId;
    const compare = async () => {
      const queries: Record<string, string>[] = [{}, { q: '900001', status: 'reporting' }, { q: '900001', retired: 'true', view: 'cars' }];
      for (const query of queries) {
        assert.deepEqual(await fleet!.list(query, now), legacy.list(query, now));
      }
      for (const id of [car, fixedSet, consist, 'unknown']) {
        assert.deepEqual(await fleet!.detail(id, now), legacy.detail(id, now));
      }
    };
    await compare();
    const recorded = await fleet.detail(consist, now);
    assert.deepEqual(recorded?.cars.map(member => member.id), [secondCar, car]);
    assert.deepEqual(recorded?.history.map(event => event.timestamp), [now, cutoff, cutoff]);
    assert.equal(recorded?.cars[0].reporting, true);
    assert.equal((await fleet.detail(fixedSet, now))?.history.length, 4);
    // Queue clear immediately before the read, preserving arrival order without a stale result.
    const clear = fleet.call('clearCurrent');
    const afterClear = fleet.detail(consist, now);
    legacy.clearCurrent();
    await clear;
    assert.deepEqual(await afterClear, legacy.detail(consist, now));
    assert.equal((await afterClear)?.cars[0].reporting, false);
    assert.deepEqual((await afterClear)?.cars.map(member => member.id), [car, secondCar]);
    await compare();
  } finally {
    if (seed.db.isOpen) seed.close();
    legacy.close();
    await fleet?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
