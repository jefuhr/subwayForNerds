import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transfers } from '../server/transfers';
import { buildBoard, normalizeFeed } from '../server/transit';
import { bundledCatalog } from '../server/catalog';
import { decode } from '../server/decode';
import { normalizePath } from '../server/path';
import { enrichSchedule } from '../server/schedules';
import type { Station, Train } from '../shared/types';

const now = 1800000000;
const station: Station = { id: 's', name: 'Transfer', borough: 'M', lat: 0, lon: 0, routes: ['Q', 'N'], parts: [{ id: 'A', stationId: 's', name: 'Transfer', line: 'Broadway', routes: ['Q', 'N'], lat: 0, lon: 0, ada: '', adaNotes: '', north: 'North', south: 'South' }] };
const train = (key: string, time: number | null, route = 'Q'): Train => ({ key, feed: 'gtfs-nqrw', tripId: key, route, destination: 'Terminal', direction: 'NORTH', timestamp: now, alerts: [], stops: [{ id: 'AN', sequence: 3, stationId: 's', name: 'Transfer', arrival: time, departure: time == null ? null : time + 20 }] });
function board(trains: Train[], time = now) { return new Map([['s', buildBoard(station, trains, [{ id: 'gtfs-nqrw', timestamp: time, fetchedAt: time, error: null }], [], [station], time)]]); }
test('transfers use raw departure gaps, include same-line alternatives and exclude the incoming train', () => {
  const origin = train('own', now + 120), other = train('other', now + 180), south = train('south', now + 200, 'N'); south.stops[0].id = 'AS';
  const result = transfers(origin, board([origin, other, south]), 'AN', 3, now);
  assert.equal(result.arrival, now + 120); assert.equal(result.connections.length, 2);
  assert.equal(result.connections[0].gap, 80); assert.equal(result.connections[0].basis, 'departure');
  assert.equal(result.connections[1].direction, 'SOUTH');
});
test('unboardable, unassigned, stale, too early/late and physically duplicated trains are excluded', () => {
  const own = train('own', now + 120);
  own.consist = { cars: [{ number: '1', type: 'R160' }], updatedAt: now, fetchedAt: now, source: 'helium' };
  const duplicate = train('dup', now + 180); duplicate.consist = own.consist;
  const canceled = train('cancel', now + 180); canceled.relationship = 'CANCELED';
  const skipped = train('skip', now + 180); skipped.stops[0].relationship = 'SKIPPED';
  const unassigned = train('unassigned', now + 180); unassigned.assigned = false;
  const stale = train('stale', now + 180); stale.timestamp -= 100;
  assert.equal(transfers(own, board([duplicate, canceled, skipped, unassigned, stale, train('early', now + 80), train('late', now + 3000)]), 'AN', 3, now).connections.length, 0);
});
test('missing, skipped, ambiguous and stale origin predictions explain their limitations', () => {
  const own = train('own', null), b = board([]);
  assert.match(transfers(own, b, 'AN', 3, now).message!, /No arrival/);
  own.timestamp -= 100; assert.match(transfers(own, b, 'AN', 3, now).message!, /stale/);
  own.timestamp = now; own.stops.push({ ...own.stops[0], sequence: 4 });
  assert.match(transfers(own, b, 'AN', undefined, now).message!, /ambiguous/);
  assert.match(transfers(own, b, 'AN', 8, now).message!, /removed/);
  own.stops[0].relationship = 'SKIPPED'; assert.match(transfers(own, b, 'AN', 3, now).message!, /not boarding/);
  assert.match(transfers(undefined, b, 'AN', 3, now).message!, /no longer/);
});
test('fallback time bases are explicit and absolute times survive midnight and DST', () => {
  for (const epoch of [Date.parse('2026-11-01T05:59:30Z') / 1000, Date.parse('2026-09-07T03:59:30Z') / 1000]) {
    const own = train('own', epoch + 90), connection = train('other', epoch + 150);
    own.timestamp = connection.timestamp = epoch;
    own.stops[0].arrival = null; connection.stops[0].departure = null;
    const result = transfers(own, board([connection], epoch), 'AN', 3, epoch);
    assert.equal(result.basis, 'departure'); assert.equal(result.connections[0].basis, 'arrival'); assert.equal(result.connections[0].gap, 40);
  }
});

test('NJT transfer estimates expire at 60 seconds while MTA retains its existing threshold', () => {
  const own = train('own', now + 120), connection = train('connection', now + 180);
  own.timestamp = now - 61;
  assert.equal(transfers(own, board([connection]), 'AN', 3, now).connections.length, 1);
  own.staleAfter = 60;
  assert.match(transfers(own, board([connection]), 'AN', 3, now).message!, /stale/);
  own.timestamp = now;
  const b = board([connection]);
  b.get('s')!.departures[0].timestamp = now - 61;
  b.get('s')!.departures[0].staleAfter = 60;
  const result = transfers(own, b, 'AN', 3, now);
  assert.equal(result.connections.length, 0);
  assert.equal(result.originStaleAfter, 60);
});

test('trains that end at the transfer station are not offered as connections', () => {
	const connectionsAt = (feed: string, tripId: string, stopId: string) => {
		const raw = decode(readFileSync(new URL(`fixtures/${feed}.pb`, import.meta.url))), at = Number(raw.header.timestamp);
		const trains = [...normalizeFeed(feed, raw, bundledCatalog).values()], own = trains.find(t => t.tripId === tripId)!;
		const target = bundledCatalog.find(s => s.id === own.stops.find(s => s.id === stopId)!.stationId)!;
		const rows = buildBoard(target, trains, [{ id: feed, timestamp: at, fetchedAt: at, error: null }], [], bundledCatalog, at);
		const ending = new Set(trains.filter(t => t.stops.at(-1)?.id === stopId).map(t => t.key));
		assert.ok(rows.departures.some(d => ending.has(d.tripKey)), 'the station board itself keeps terminal arrivals');
		return { ending, connections: transfers(own, new Map([[target.id, rows]]), stopId, undefined, at).connections };
	};
	// South Ferry arrivals carry no departure; Far Rockaway repeats the arrival as a departure.
	for (const [feed, tripId, stopId] of [['gtfs', '122400_1..S12X001', '142S'], ['gtfs-ace', '118950_A..S58R', 'H11S']]) {
		const { ending, connections } = connectionsAt(feed, tripId, stopId);
		assert.deepEqual(connections.filter(c => ending.has(c.tripKey)).map(c => c.tripKey), [], stopId);
		assert.ok(connections.length > 0, 'trains leaving the terminal are still offered');
	}
});

test('a train reported only as departing, with no onward stops yet, is still offered', () => {
	const own = train('own', now + 120), connection = train('starting', now + 180);
	connection.stops[0].arrival = null; connection.destination = 'Transfer';
	assert.equal(transfers(own, board([connection]), 'AN', 3, now).connections.length, 1);
});

test('a provider that never reports onward stops keeps its connections', () => {
	// PATH lists each station estimate as a single-stop trip headed somewhere else.
	const own = train('own', now + 120), connection = train('path', now + 180);
	connection.stops[0].departure = null; connection.destination = '33rd Street';
	assert.equal(transfers(own, board([connection]), 'AN', 3, now).connections.length, 1);
});

// A recorded northbound 1 to 137 St, offered to a rider arriving at Franklin St on a southbound 1.
const recorded = decode(readFileSync(new URL('fixtures/gtfs.pb', import.meta.url))), recordedAt = 1788656334;
const northbound = recorded.entity.find((e: any) => e.trip_update?.trip.trip_id === '125500_1..N10R').trip_update;
const allStops: any[] = northbound.stop_time_update, cutShort = allStops.slice(0, 2);
const franklin = bundledCatalog.find(s => s.parts.some(p => p.id === '136'))!;
function franklinConnections(stops: any[], { scheduled = allStops.map(s => s.stop_id) as string[] | null, more = [] as any[] } = {}) {
	const own = [...normalizeFeed('gtfs', recorded, bundledCatalog).values()].find(t => t.tripId === '122400_1..S12X001')!;
	const trains = [...normalizeFeed('gtfs', { header: recorded.header, entity: [{ trip_update: { ...northbound, stop_time_update: stops } }, ...more] }, bundledCatalog).values()];
	if (scheduled) {
		enrichSchedule(trains[0], { timestamp: recordedAt, feeds: [{ name: 'control', stops: [], patterns: [{ route: '1', shape: '1..N10R', headsign: '', source: 'control', stops: scheduled }] }] });
		assert.ok(trains[0].scheduledPattern);
	}
	const rows = buildBoard(franklin, trains, [], [], bundledCatalog, recordedAt);
	return transfers(own, new Map([[franklin.id, rows]]), '136S', undefined, recordedAt).connections.map(c => c.tripKey.split('|')[2]);
}
const pickup = (type: string) => [cutShort[0], { ...cutShort[1], stop_time_properties: { pickup_type: type } }];

test('a through train is offered while its remaining predictions are present', () => {
	assert.equal(cutShort[1].stop_id, '136N'); assert.equal(cutShort[1].arrival.time, cutShort[1].departure.time);
	assert.deepEqual(franklinConnections(allStops), ['125500_1..N10R']);
	assert.deepEqual(franklinConnections([...cutShort, { stop_id: 'ZZZN', arrival: { time: recordedAt + 480 } }], { scheduled: null }), ['125500_1..N10R'], 'an unknown later stop is still a later stop');
});
test('a cut-short prediction list does not hide a train whose matched schedule continues', () => {
	assert.deepEqual(franklinConnections(cutShort), ['125500_1..N10R']);
	assert.deepEqual(franklinConnections(cutShort, { scheduled: ['137N', '136N'] }), [], 'a schedule that ends here agrees with the predictions');
});
test('explicitly allowed pickup keeps a train even without later predictions or a schedule', () => {
	for (const type of ['REGULAR', 'PHONE_AGENCY', 'COORDINATE_WITH_DRIVER']) assert.deepEqual(franklinConnections(pickup(type), { scheduled: null }), ['125500_1..N10R'], type);
	assert.deepEqual(franklinConnections(pickup('NONE'), { scheduled: null }), []);
	assert.deepEqual(franklinConnections(cutShort, { scheduled: null }), [], 'nothing says this train goes on');
});
test('loop visits keep only the departure that continues', () => {
	const again = { ...cutShort[1], arrival: { time: recordedAt + 800 }, departure: { time: recordedAt + 800 } };
	assert.deepEqual(franklinConnections([...cutShort, allStops[2], again], { scheduled: null }), ['125500_1..N10R']);
});
test('a train that continues under a new trip ID is offered once, as the departing leg', () => {
	// The first leg's own schedule ends here. A longer matched schedule would keep it too, as above.
	const departing = { trip_update: { ...northbound, trip: { ...northbound.trip, trip_id: 'continuation' }, stop_time_update: allStops.slice(1) } };
	assert.deepEqual(franklinConnections(cutShort, { scheduled: ['137N', '136N'], more: [departing] }), ['continuation']);
});
test('a PATH estimate survives the real single-stop parser', () => {
	const message = { target: '33S', lineColor: 'FF9900', lastUpdated: new Date(recordedAt * 1000).toISOString() };
	const trains = [...normalizePath({ results: [{ consideredStation: '09S', destinations: [{ label: 'ToNY', messages: [120, 240].map(secondsToArrival => ({ ...message, secondsToArrival })) }] }] }).values()];
	const target = bundledCatalog.find(s => s.id === 'path-09s')!;
	assert.equal(transfers(trains[0], new Map([[target.id, buildBoard(target, trains, [], [], bundledCatalog, recordedAt)]]), target.id, undefined, recordedAt).connections.length, 1);
});
test('a train that skips every remaining stop is not a connection', { todo: 'known gap: its destination is still the skipped terminal, so it is offered' }, () => {
	assert.deepEqual(franklinConnections([...cutShort, ...allStops.slice(2).map(s => ({ stop_id: s.stop_id, schedule_relationship: 'SKIPPED' }))]), []);
});
