import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NjtLiveService, parseStatic } from '../server/njt-live';
import { runCapture, summarizeIdentity, summarizeTripUpdates, summarizeVehiclePositions } from '../server/njt-capture';
import { decode } from '../server/decode';
import { captured, capturedIdentity, capturedTrips, encode, liveUpdate } from './njt-g2-fixture';

const now = 1_791_777_440;
const credentials = { username: 'username-secret', password: 'password-secret' };
const secrets = /username-secret|password-secret|token-secret/;
const feed = (entity: any[], timestamp = now) => ({ header: { gtfs_realtime_version: '2.0', incrementality: 'FULL_DATASET', timestamp }, entity });
const vehicle = (id: string, trip: any, timestamp = now - 5) => ({ id: `vehicle-${id}`, vehicle: {
	trip, vehicle: { id, label: 'free text label' }, timestamp, position: { latitude: 40.7, longitude: -74.1 }, current_status: 'IN_TRANSIT_TO',
} });
const sampleKeys = new Set(['tripId', 'routeId', 'startDate', 'startTime', 'directionId', 'tripRelationship', 'timestamp', 'known', 'drop', 'stops']);
const stopKeys = new Set(['stopId', 'sequence', 'relationship', 'arrivalTime', 'arrivalDelay', 'departureTime', 'departureDelay', 'drop', 'stationId']);
const vehicleKeys = new Set(['vehicleId', 'tripId', 'routeId', 'startDate', 'startTime', 'timestamp', 'ageSeconds', 'stopId', 'status', 'known', 'drop']);

/** HBLR has more than five trips here, so the sample limit applies. */
function liveFeed() {
	const trips = capturedTrips(), hblr = trips.find(trip => trip.routeId === 'HBLR')!;
	return feed([
		...trips.map(trip => liveUpdate(trip, now)),
		...[1, 2, 3, 4].map(hour => {
			const update = liveUpdate(hblr, now);
			return { ...update, id: `${update.id}-${hour}`, trip_update: { ...update.trip_update, trip: { ...update.trip_update.trip, start_time: `0${hour}:00:00` } } };
		}),
		{ id: 'unknown-light-rail', trip_update: { trip: { trip_id: 'not-in-static', route_id: 'HBLR', start_date: '20261011' },
			stop_time_update: [{ stop_id: '30829', arrival: { time: now + 60 } }] } },
		{ id: 'bus', trip_update: { trip: { trip_id: '26699268', route_id: '100' }, stop_time_update: [
			{ stop_id: '15260', schedule_relationship: 'SCHEDULED', arrival: { time: now + 60, delay: 10 } },
			{ stop_id: '32125', schedule_relationship: 'NO_DATA' },
		] } },
	]);
}

async function liveState(t: TestContext) {
	t.mock.method(Date, 'now', () => now * 1000);
	const stateDir = await mkdtemp(path.join(tmpdir(), 'njt-capture-'));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	const responses: Record<string, Uint8Array | number | object> = {
		authenticateUser: { Authenticated: 'True', UserToken: 'token-secret' },
		getGTFS: capturedIdentity(), getTripUpdates: encode(liveFeed()),
		getVehiclePositions: encode(feed([vehicle('Train 1', { trip_id: capturedTrips()[0].tripId, start_time: '05:00:00' }), vehicle('Bus 9', { trip_id: 'bus', route_id: '100' })])),
	};
	const calls: string[] = [];
	const fetcher: typeof fetch = async url => {
		const method = String(url).split('/').at(-1)!;
		calls.push(method);
		const response = responses[method];
		if (typeof response === 'number') return new Response('token-secret password-secret upstream body', { status: response });
		if (response instanceof Uint8Array) return new Response(response as Uint8Array<ArrayBuffer>);
		return Response.json(response);
	};
	return { stateDir, responses, calls, fetcher };
}

async function snapshot(dir: string) {
	const names = (await readdir(dir)).sort();
	return Promise.all(names.map(async name => ({ name, mtime: (await stat(path.join(dir, name))).mtimeMs, body: await readFile(path.join(dir, name), 'utf8') })));
}

test('captured NO_DATA subset summary attributes every light rail stop update to upstream NO_DATA', () => {
	const identity = parseStatic(captured('static.zip'));
	const updates = summarizeTripUpdates(identity, decode(captured('trip-updates.pb')), now);
	assert.deepEqual(updates.header, { timestamp: 1_791_777_439, incrementality: 'FULL_DATASET', version: '2.0', ageSeconds: 1 });
	assert.equal(updates.entities, 4);
	assert.equal(updates.counts.accepted, 0);
	assert.equal(updates.byRoute.NLR.noPredictedStops, 4);
	assert.equal(updates.byRoute.NLR.noData, 48);
	assert.equal(updates.byRoute.HBLR.tripUpdates, 0);
	assert.deepEqual(updates.tripRelationships.lightRail, { SCHEDULED: 4 });
	assert.deepEqual(updates.stopRelationships.lightRail, { NO_DATA: 48 });
	assert.deepEqual(updates.stopTimes.lightRail, { arrivalTime: 0, departureTime: 0, delayOnly: 0, none: 48 });
	assert.deepEqual(updates.descriptor.lightRail, { trip_id: 4, route_id: 0, start_date: 0, start_time: 0, direction_id: 0 });
	assert.equal(updates.samples.NLR.length, 4);
	assert.deepEqual(updates.samples.NLR[0].stops[0], { stopId: '30539', sequence: 1, relationship: 'NO_DATA', drop: 'noData' });
	assert.equal(updates.stations.NLR.withPredictions, 0);
	const vehicles = summarizeVehiclePositions(identity, decode(captured('vehicle-positions.pb')), now);
	assert.equal(vehicles.byRoute.RvLN.accepted, 2);
	assert.deepEqual(vehicles.samples.RvLN.map(sample => [sample.vehicleId, sample.ageSeconds, sample.known]), [['Train 3501', 19, true], ['Train 3511', 19, true]]);
	assert.deepEqual(vehicles.descriptor.lightRail, { trip_id: 2, route_id: 2, start_date: 0, start_time: 2, direction_id: 0 });
});

test('summary counts reuse the server join exactly, cap samples at five per route and expose identifiers only', async t => {
	const { stateDir, fetcher } = await liveState(t);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	await service.refreshPredictions();
	await service.refreshPositions();
	const identity = parseStatic(capturedIdentity()), raw = decode(encode(liveFeed()));
	const updates = summarizeTripUpdates(identity, raw, now);
	assert.deepEqual(updates.counts, service.health(now).counts.predictionFeed);
	const vehicles = summarizeVehiclePositions(identity, decode(encode(feed([vehicle('Train 1', { trip_id: capturedTrips()[0].tripId, start_time: '05:00:00' }), vehicle('Bus 9', { trip_id: 'bus', route_id: '100' })]))), now);
	assert.deepEqual(vehicles.counts, service.health(now).counts.positionFeed);
	assert.equal(updates.counts.unknownLightRailTrip, 1);
	assert.equal(updates.byRoute.other.unknownTrip, 1);
	assert.equal(updates.byRoute.HBLR.accepted, 7);
	assert.equal(updates.samples.HBLR.length, 5);
	assert.deepEqual(updates.unknownLightRailSamples.map(sample => [sample.tripId, sample.routeId, sample.known]), [['not-in-static', 'HBLR', false]]);
	assert.deepEqual(updates.unknownTripSamples, [{ tripId: '26699268', routeId: '100' }]);
	assert.deepEqual(updates.stopRelationships.other, { SCHEDULED: 1, NO_DATA: 1 });
	assert.deepEqual(updates.stopTimes.other, { arrivalTime: 1, departureTime: 0, delayOnly: 0, none: 1 });
	assert.deepEqual(Object.fromEntries(Object.entries(updates.stations).map(([route, value]) => [route, [value.catalog, value.withPredictions]])),
		{ HBLR: [24, 24], NLR: [17, 17], RvLN: [21, 21] });
	for (const sample of Object.values(updates.samples).flat().concat(updates.unknownLightRailSamples)) {
		assert.ok(Object.keys(sample).every(key => sampleKeys.has(key)), Object.keys(sample).join());
		assert.ok(sample.stops.every(stop => Object.keys(stop).every(key => stopKeys.has(key))));
	}
	for (const sample of Object.values(vehicles.samples).flat()) assert.ok(Object.keys(sample).every(key => vehicleKeys.has(key)), Object.keys(sample).join());
	const text = JSON.stringify({ updates, vehicles });
	assert.doesNotMatch(text, /LIGHT RAIL STATION|VIA PENN|free text label/);
	assert.deepEqual(summarizeIdentity(identity, 'getGTFS', now - 60, now).unmappedCatalogStations, []);
	assert.deepEqual(summarizeIdentity(identity, 'getGTFS', now - 60, now).trips, { HBLR: 3, NLR: 7, RvLN: 7 });
});

test('one-shot capture authenticates once, fetches each feed once, reads the cached identity and writes nothing', async t => {
	const { stateDir, fetcher, calls, responses } = await liveState(t);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	calls.length = 0;
	// Upstream text that echoes the token is never copied into the summary.
	responses.getTripUpdates = encode(feed([{ id: 'echo', trip_update: { trip: { trip_id: 'token-secret', route_id: 'HBLR' }, stop_time_update: [] } }, ...liveFeed().entity]));
	const before = await snapshot(stateDir);
	const result = await runCapture({ credentials, fetcher, stateDir });
	assert.deepEqual(calls, ['authenticateUser', 'getTripUpdates', 'getVehiclePositions']);
	assert.equal(result.ok, true);
	assert.deepEqual(result.summary.requests, [
		{ method: 'authenticateUser', status: 200 }, { method: 'getTripUpdates', status: 200 }, { method: 'getVehiclePositions', status: 200 },
	]);
	assert.equal(result.summary.identity?.source, 'cache');
	assert.equal(result.summary.tripUpdates?.counts?.accepted, capturedTrips().length + 4);
	assert.equal(result.summary.vehiclePositions?.counts?.accepted, 1);
	assert.doesNotMatch(JSON.stringify(result.summary), secrets);
	assert.deepEqual(await snapshot(stateDir), before);
	calls.length = 0;
	const empty = await mkdtemp(path.join(tmpdir(), 'njt-capture-empty-'));
	t.after(() => rm(empty, { recursive: true, force: true }));
	const fresh = await runCapture({ credentials, fetcher, stateDir: empty, fetchStatic: true });
	assert.deepEqual(calls, ['authenticateUser', 'getGTFS', 'getTripUpdates', 'getVehiclePositions']);
	assert.equal(fresh.ok, true);
	assert.equal(fresh.summary.identity?.source, 'getGTFS');
	assert.deepEqual(await readdir(empty), []);
});

test('capture failures stay sanitized and never mint a second token', async t => {
	const { stateDir, fetcher, calls, responses } = await liveState(t);
	const missingCredentials = await runCapture({ fetcher, stateDir });
	assert.equal(missingCredentials.ok, false);
	assert.match(missingCredentials.summary.error!, /credentials/);
	const missingIdentity = await runCapture({ credentials, fetcher, stateDir });
	assert.equal(missingIdentity.ok, false);
	assert.match(missingIdentity.summary.error!, /--static/);
	assert.deepEqual(calls, []);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	calls.length = 0;
	responses.getTripUpdates = 401;
	const unauthorized = await runCapture({ credentials, fetcher, stateDir });
	assert.equal(unauthorized.ok, false);
	assert.deepEqual(calls, ['authenticateUser', 'getTripUpdates']);
	assert.deepEqual(unauthorized.summary.requests, [{ method: 'authenticateUser', status: 200 }, { method: 'getTripUpdates', status: 401 }]);
	assert.match(unauthorized.summary.tripUpdates!.error!, /NJT/);
	assert.match(unauthorized.summary.vehiclePositions!.error!, /NJT/);
	calls.length = 0;
	responses.authenticateUser = { Authenticated: 'False', UserToken: 'token-secret', message: 'password-secret' };
	const rejected = await runCapture({ credentials, fetcher, stateDir });
	assert.equal(rejected.ok, false);
	assert.deepEqual(calls, ['authenticateUser']);
	for (const result of [missingCredentials, missingIdentity, unauthorized, rejected]) assert.doesNotMatch(JSON.stringify(result.summary), secrets);
});

test('capture command prints JSON only, needs no network without credentials and rejects unknown flags', async t => {
	const stateDir = await mkdtemp(path.join(tmpdir(), 'njt-capture-cli-'));
	t.after(() => rm(stateDir, { recursive: true, force: true }));
	const tsx = path.resolve('node_modules/.bin/tsx'), script = path.resolve('scripts/njt-capture.ts');
	const env = { PATH: process.env.PATH ?? '', HOME: stateDir, STATE_DIR: stateDir };
	const missing = spawnSync(tsx, [script], { cwd: stateDir, env, encoding: 'utf8' });
	assert.equal(missing.status, 1);
	const report = JSON.parse(missing.stdout);
	assert.equal(report.kind, 'njt-g2-capture');
	assert.match(report.error, /credentials/);
	assert.deepEqual(report.requests, []);
	const unknown = spawnSync(tsx, [script, '--write'], { cwd: stateDir, env, encoding: 'utf8' });
	assert.equal(unknown.status, 2);
	assert.equal(unknown.stdout, '');
	assert.match(unknown.stderr, /Usage/);
	assert.deepEqual(await readdir(stateDir), []);
});

/** Every string value in a summary, with its JSON path. Keys are fixed schema names or enum labels. */
function strings(value: unknown, at = '$'): [string, string][] {
	if (typeof value === 'string') return [[at, value]];
	if (Array.isArray(value)) return value.flatMap((item, index) => strings(item, `${at}[${index}]`));
	if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => strings(item, `${at}.${key}`));
	return [];
}

test('redaction removes every nonempty credential and the token whatever their length, in string values only', async t => {
	const { stateDir, fetcher, responses } = await liveState(t);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	const echo = (trip_id: string) => ({ id: `echo-${trip_id}`, trip_update: { trip: { trip_id, route_id: 'HBLR' }, stop_time_update: [] } });
	responses.authenticateUser = { Authenticated: 'True', UserToken: 'tk' };
	responses.getTripUpdates = encode(feed([echo('abc'), echo('nj'), echo('tk'), echo('red'), ...liveFeed().entity]));
	const baseline = await runCapture({ credentials, fetcher, stateDir });
	for (const [secrets, tripIds] of [
		[{ username: 'nj', password: 'abc' }, ['[redacted]', '[redacted]', '[redacted]', 'red']],
		// The marker itself would contain this password, so withheld values become null.
		[{ username: 'nj', password: 'red' }, ['abc', null, null, null]],
	] as const) {
		const result = await runCapture({ credentials: secrets, fetcher, stateDir });
		assert.equal(result.ok, true);
		const leaks = strings(result.summary).filter(([, value]) => [secrets.username, secrets.password, 'tk'].some(secret => value.includes(secret)));
		assert.deepEqual(leaks, []);
		// Whole values are withheld; nothing is spliced, and numbers keep their meaning.
		assert.deepEqual(result.summary.tripUpdates?.unknownLightRailSamples?.slice(0, 4).map(sample => sample.tripId), tripIds);
		assert.deepEqual(result.summary.tripUpdates?.counts, baseline.summary.tripUpdates?.counts);
		assert.deepEqual(result.summary.vehiclePositions?.counts, baseline.summary.vehiclePositions?.counts);
		assert.deepEqual(result.summary.requests.map(request => request.status), [200, 200, 200]);
	}
});

test('a capture rejects a trip-update feed for the same reason the service would and fails', async t => {
	const { stateDir, fetcher, responses } = await liveState(t);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	const [first, second] = capturedTrips(), at = (update: any, timestamp: number, id = update.id) => ({ ...update, id, trip_update: { ...update.trip_update, timestamp } });
	for (const [entities, reason] of [
		[[liveUpdate(first, now), at(liveUpdate(second, now), now + 3600)], 'Invalid NJT prediction timestamp'],
		[[at(liveUpdate(first, now), now), at(liveUpdate(first, now), now - 10, 'older')], 'NJT trip prediction timestamp regressed'],
	] as const) {
		responses.getTripUpdates = encode(feed([...entities]));
		await assert.rejects(service.refreshPredictions(), (error: Error) => error.message === reason);
		const result = await runCapture({ credentials, fetcher, stateDir });
		assert.equal(result.ok, false);
		assert.equal(result.summary.tripUpdates?.error, reason);
		assert.equal(result.summary.tripUpdates?.counts?.accepted, reason.startsWith('Invalid') ? 1 : 2);
		assert.equal(result.summary.vehiclePositions?.error, null);
	}
	assert.equal(service.health(now).counts.trains, 0);
});

test('capture counts assess one feed against an empty baseline, unlike health on a repeated vehicle poll', async t => {
	const { stateDir, fetcher, responses } = await liveState(t);
	const service = new NjtLiveService({ cacheDir: stateDir, credentials, fetcher });
	await service.refreshStatic();
	const capture = summarizeVehiclePositions(parseStatic(capturedIdentity()), decode(responses.getVehiclePositions as Uint8Array), now);
	await service.refreshPositions();
	assert.deepEqual(service.health(now).counts.positionFeed, capture.counts);
	await service.refreshPositions();
	assert.deepEqual([service.health(now).counts.positionFeed?.accepted, service.health(now).counts.positionFeed?.notNewer], [0, 1]);
	assert.deepEqual([capture.counts.accepted, capture.counts.notNewer], [1, 0]);
});
