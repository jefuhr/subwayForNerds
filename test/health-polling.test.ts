import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import protobuf from 'protobufjs';
import { createServer } from '../server/index';
import { TransitService } from '../server/service';

const start = 1_800_000_000;
const endpoint = '/subwaysForNerds/api/v1/health';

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
	const alertAttempts: number[] = [];
	const elapsed = () => Math.floor(Date.now() / 1000) - start;
	const service = new TransitService({ cacheDir, trackMapTopology: null, njtCredentials: { username: '', password: '' }, fetcher: async url => {
		if (String(url).includes('ridepath')) return Response.json(upstream.path(elapsed()));
		if (String(url).includes('subway-alerts')) { alertAttempts.push(elapsed()); return new Response(upstream.alerts(elapsed()) as BodyInit); }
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
		service, alertAttempts, elapsed,
		health: async () => (await app.inject(endpoint)).json(),
		advance: async (seconds: number) => {
			for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await settle(); }
		},
	};
}

test('PATH stepping every 90 seconds and losing its newest train never flaps health', async t => {
	const run = await poll(t, {
		// Each step publishes 20 seconds late. Halfway through, the newest train drops out.
		path: elapsed => {
			const step = start - 20 + Math.floor(elapsed / 90) * 90;
			return elapsed % 90 < 45 ? pathFeed(step - 20, step) : pathFeed(step - 20);
		},
		alerts: () => alertFeed(start),
	});
	let oldest = 0;
	while (run.elapsed() < 600) {
		const health = await run.health();
		const feed = health.feeds.find((s: any) => s.id === 'path');
		oldest = Math.max(oldest, feed.age);
		assert.equal(feed.error, null, `at ${run.elapsed()} s`);
		assert.equal(health.arrivals.status, 'ok', `at ${run.elapsed()} s, age ${feed.age}`);
		await run.advance(5);
	}
	assert.ok(oldest > 90, 'the scenario must cross the subway limit');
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

test('PATH replaying an older snapshot still ages into degraded', async t => {
	const run = await poll(t, { path: elapsed => pathFeed(elapsed < 15 ? start - 5 : start - 60 + elapsed % 30), alerts: () => alertFeed(start) });
	await run.advance(180);
	const health = await run.health();
	assert.equal(health.arrivals.status, 'degraded');
	assert.equal(health.feeds.find((s: any) => s.id === 'path').timestamp, start - 5);
});

test('failing PATH fetches are degraded immediately', async t => {
	const run = await poll(t, { path: elapsed => { if (elapsed >= 15) throw new Error('Network failure'); return pathFeed(start - 5); }, alerts: () => alertFeed(start) });
	assert.equal((await run.health()).arrivals.status, 'ok');
	await run.advance(15);
	assert.equal((await run.health()).arrivals.status, 'degraded');
});

test('alerts recover promptly when upstream is unreachable just after startup', async t => {
	const run = await poll(t, { path: () => pathFeed(start), alerts: elapsed => { if (elapsed < 25) throw new Error('Timed out'); return alertFeed(start); } });
	assert.equal((await run.health()).alerts.status, 'degraded');
	await run.advance(30);
	assert.equal((await run.health()).alerts.status, 'ok');
	await run.advance(60);
	assert.deepEqual(run.alertAttempts, [0, 15, 30, 90]);
});

test('a lasting alert outage stays degraded and backs off after the startup retries', async t => {
	const run = await poll(t, { path: () => pathFeed(start), alerts: () => { throw new Error('Timed out'); } });
	await run.advance(410);
	assert.deepEqual(run.alertAttempts, [0, 15, 30, 45, 165, 405]);
	assert.equal((await run.health()).alerts.status, 'degraded');
});

test('an alert failure after a successful poll backs off without startup retries', async t => {
	const run = await poll(t, { path: () => pathFeed(start), alerts: elapsed => { if (elapsed >= 60) throw new Error('Timed out'); return alertFeed(start); } });
	await run.advance(185);
	assert.deepEqual(run.alertAttempts, [0, 60, 180]);
});
