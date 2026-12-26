import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import protobuf from 'protobufjs';
import { createServer } from '../server/index';
import { TransitService } from '../server/service';

const start = 1_800_000_000;
const api = '/subwaysForNerds/api/v1/';
const regressed = 'Error: Feed timestamp regressed';

const pathFeed = (...updated: number[]) => ({ results: [{ consideredStation: '09S', destinations: [{ label: 'ToNY', messages: updated.map((time, i) => ({
	target: '33S', secondsToArrival: String(300 + i * 300), lineColor: 'FF9900', headSign: '33rd Street', lastUpdated: new Date(time * 1000).toISOString(),
})) }] }] });
const alertFeed = (timestamp: number) => protobuf.Writer.create()
	.uint32(10).fork().uint32(10).string('2.0').uint32(24).uint64(timestamp).ldelim().finish();

/** Runs the real PATH and alert pollers against fake upstreams and a fake clock. */
async function poll(t: TestContext, upstream: { path: (elapsed: number) => unknown; alerts: (elapsed: number) => Uint8Array }) {
	const cacheDir = await mkdtemp(path.join(tmpdir(), 'sfn-health-'));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	t.mock.method(console, 'warn', () => {});
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start * 1000 });
	const pathAttempts: number[] = [];
	const elapsed = () => Math.floor(Date.now() / 1000) - start;
	const service = new TransitService({ cacheDir, trackMapTopology: null, njtCredentials: { username: '', password: '' }, fetcher: async url => {
		if (String(url).includes('ridepath')) { pathAttempts.push(elapsed()); return Response.json(upstream.path(elapsed())); }
		if (String(url).includes('subway-alerts')) return new Response(upstream.alerts(elapsed()) as BodyInit);
		throw new Error('Unexpected upstream');
	} });
	// Only the two feeds under test run; every unrelated poller is inert.
	for (const id of service.slots.keys()) if (id !== 'path' && id !== 'subway-alerts') service.slots.delete(id);
	service.startFleet = service.startNjt = service.startContext = () => {};
	service.refreshConsists = service.refreshSchedules = service.refreshSlowZones = async () => {};
	const settle = async () => {
		// Two feeds plus the three inert pollers are idle once each holds a timer.
		const deadline = performance.now() + 10_000;
		while (service.timers.size < 5) {
			assert.ok(performance.now() < deadline, 'pollers did not settle');
			await new Promise(resolve => setImmediate(resolve));
		}
	};
	const app = await createServer(service);
	t.after(() => app.close());
	await service.start();
	await settle();
	return {
		service, pathAttempts, elapsed,
		get: async (route: string) => (await app.inject(api + route)).json(),
		health: async () => (await app.inject(api + 'health')).json(),
		advance: async (seconds: number) => {
			for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await settle(); }
		},
	};
}

for (const drop of [15, 30, 45, 60, 75]) test(`PATH stepping every 90 seconds and losing its newest train after ${drop} never flaps health`, async t => {
	const run = await poll(t, {
		// Each step publishes 20 seconds late. Later in the step, the newest train drops out.
		path: elapsed => {
			const step = start - 20 + Math.floor(elapsed / 90) * 90;
			return elapsed % 90 < drop ? pathFeed(step - 20, step) : pathFeed(step - 20);
		},
		alerts: () => alertFeed(start),
	});
	let oldest = 0, regressions = 0;
	while (run.elapsed() < 600) {
		const health = await run.health();
		const feed = health.feeds.find((s: any) => s.id === 'path');
		oldest = Math.max(oldest, feed.age);
		if (feed.error) { assert.equal(feed.error, regressed); regressions++; }
		assert.equal(health.arrivals.status, 'ok', `at ${run.elapsed()} s, age ${feed.age}, error ${feed.error}`);
		await run.advance(5);
	}
	assert.ok(oldest > 90, 'the scenario must cross the subway limit');
	assert.ok(regressions > 0, 'the scenario must include a regression');
});

test('riders keep the regression warning while health tolerates a PATH train dropping out', async t => {
	const held = pathFeed(start - 20, start), next = pathFeed(start - 10, start - 5);
	Object.assign(next.results[0].destinations[0].messages[1], { headSign: 'Hoboken', target: 'HOB' });
	const run = await poll(t, { path: elapsed => elapsed ? next : held, alerts: () => alertFeed(start) });
	await run.advance(15);
	const source = { id: 'path', timestamp: start, fetchedAt: start, error: regressed };
	const board = await run.get('stations/path-09s/board');
	assert.deepEqual(board.sources, [source]);
	assert.deepEqual(board.departures.map((d: any) => [d.destination, d.timestamp]), [['33rd Street', start - 20], ['33rd Street', start]]);
	const key = encodeURIComponent(board.departures[0].tripKey);
	assert.deepEqual((await run.get('trips?key=' + key)).source.state, source);
	const transfers = await run.get(`trips/transfers?key=${key}&stopId=path-09s`);
	assert.deepEqual(transfers.connections, []);
	assert.equal(transfers.message, 'Your train’s prediction is stale or unavailable.');
	const health = await run.health();
	assert.equal(health.arrivals.status, 'ok');
	assert.deepEqual(health.feeds.find((s: any) => s.id === 'path'), { ...source, age: 15, fetchAge: 15 });
	// Health tolerance does not cancel the poller's backoff or outlast the PATH age limit.
	await run.advance(165);
	assert.deepEqual(run.pathAttempts, [0, 15, 45, 105]);
	assert.equal((await run.health()).arrivals.status, 'ok');
	await run.advance(1);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});

test('PATH frozen upstream becomes degraded even though polling succeeds', async t => {
	const run = await poll(t, { path: () => pathFeed(start - 5), alerts: () => alertFeed(start) });
	await run.advance(175);
	assert.equal((await run.health()).arrivals.status, 'ok');
	await run.advance(1);
	const health = await run.health();
	const feed = health.feeds.find((s: any) => s.id === 'path');
	assert.equal(health.arrivals.status, 'degraded');
	assert.equal(feed.error, null);
	assert.ok(feed.fetchAge <= 15);
});

test('an already-stale PATH replay is degraded immediately', async t => {
	const run = await poll(t, { path: elapsed => pathFeed(elapsed ? start - 86400 : start), alerts: () => alertFeed(start) });
	await run.advance(15);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});

for (const age of [30, 86400]) test(`a PATH snapshot ${age} seconds older does not count as recovery from a failure`, async t => {
	const run = await poll(t, { path: elapsed => {
		if (elapsed === 15) throw new Error('Network failure');
		return pathFeed(elapsed >= 200 ? start + 200 : elapsed ? start - age : start);
	}, alerts: () => alertFeed(start) });
	assert.equal((await run.health()).arrivals.status, 'ok');
	for (let i = 0; i < 12; i++) {
		await run.advance(i ? 5 : 15);
		assert.equal((await run.health()).arrivals.status, 'degraded', `at ${run.elapsed()} s`);
	}
	await run.advance(170);
	assert.equal((await run.health()).arrivals.status, 'ok', 'a newer snapshot is recovery');
});

test('a PATH failure after a tolerated drop is degraded', async t => {
	const run = await poll(t, { path: elapsed => { if (elapsed >= 45) throw new Error('Network failure'); return pathFeed(elapsed ? start - 20 : start); }, alerts: () => alertFeed(start) });
	await run.advance(15);
	assert.equal((await run.health()).arrivals.status, 'ok');
	await run.advance(30);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});

for (const [name, held] of [['empty', []], ['future-dated', [start + 3600]]] as const) test(`a lower PATH timestamp when the held snapshot is ${name} is degraded`, async t => {
	const run = await poll(t, { path: elapsed => elapsed ? pathFeed(start - 20) : pathFeed(...held), alerts: () => alertFeed(start) });
	await run.advance(15);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});

test('failing PATH fetches are degraded immediately', async t => {
	const run = await poll(t, { path: elapsed => { if (elapsed >= 15) throw new Error('Network failure'); return pathFeed(start - 5); }, alerts: () => alertFeed(start) });
	assert.equal((await run.health()).arrivals.status, 'ok');
	await run.advance(15);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});
