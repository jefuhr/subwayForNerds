/**
 * Issue #56: some gtfs-si trips are reported with route "SS". The app shows them as the SIR because
 * that feed carries nothing else, but no MTA source found so far says what "SS" means. Everything
 * about that guess is in this file and in ROUTE_ALIASES (server/transit.ts), so it can be dropped
 * by deleting both. All feeds, trips and alerts here are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBoard, normalizeAlerts, normalizeFeed } from '../server/transit';
import { ChangeDetector } from '../server/changes';
import { enrichConsist, normalizeConsists } from '../server/consists';
import { bundledCatalog } from '../server/catalog';
import { routeSymbol } from '../shared/route-colors';
import { lineVisible, routeFilterKey } from '../shared/transfer-filters';
import type { Train } from '../shared/types';

const now = 1_800_000_000;
const TRIP = '126000_SI.S28R';
const stGeorge = bundledCatalog.find(s => s.parts.some(p => p.id === 'S31'))!;

function train(route: string, feed = 'gtfs-si'): Train {
	const [value] = normalizeFeed(feed, { header: { timestamp: now }, entity: [{ id: 'one', trip_update: { trip: { trip_id: TRIP, start_date: '20270115', route_id: route,
		'.transit_realtime.nyct_trip_descriptor': { train_id: '1SS 2100 STG/GTK', is_assigned: true } }, stop_time_update: [
		{ stop_id: 'S31S', departure: { time: now + 120 } }, { stop_id: 'S19S', arrival: { time: now + 900 } },
	] } }] }, bundledCatalog).values();
	return value;
}
/** Alerts that differ only in the route they name, with or without the exact trip. */
const alerts = (withTrip: boolean) => normalizeAlerts({ entity: ['SS', 'SI', 'Z'].map(route => ({ id: route, alert: {
	header_text: { translation: [{ language: 'en', text: `Notice for ${route}` }] },
	informed_entity: [{ route_id: route, stop_id: 'S31', ...(withTrip ? { trip: { trip_id: TRIP, route_id: route } } : {}) }],
} })) });
const boardAlerts = (value: Train, withTrip: boolean) => buildBoard(stGeorge, [value], [], alerts(withTrip), bundledCatalog, now).alerts.map(a => a.id).sort();
const tripAlerts = (value: Train, withTrip: boolean) => {
	new ChangeDetector().enrich(value, alerts(withTrip), { id: 'subway-alerts', timestamp: now } as any, undefined, now);
	return [...new Set((value.changes || []).flatMap(c => c.alertIds))].sort();
};

test('Staten Island trips reported as SS are shown as the SIR, in that feed only', () => {
	const { reportedRoute, ...shown } = train('SS');
	assert.equal(reportedRoute, 'SS', 'what the feed said is kept');
	assert.deepEqual(shown, train('SI'), 'only the route id differs in the feed, so nothing else may change');
	const board = buildBoard(stGeorge, [train('SS')], [], [], bundledCatalog, now);
	assert.deepEqual(board.departures.map(d => d.route), ['SI']);
	assert.equal(routeSymbol(board.departures[0].route)!.label, 'SIR');
	assert.equal(routeFilterKey(board.departures[0].route), 'SIR');
	assert.equal(lineVisible(board.departures[0].route, ['SIR']), false, 'hiding the SIR hides these trips too');
	// No other feed uses the name, and an unknown route there must stay as reported.
	for (const [feed, route] of [['gtfs', 'SS'], ['gtfs-si', 'ZZ']]) {
		assert.equal(train(route, feed).route, route);
		assert.equal(train(route, feed).reportedRoute, undefined);
	}
});

for (const withTrip of [true, false]) {
	const kind = withTrip ? 'naming the trip' : 'naming only the route and stop';
	test(`alerts ${kind} match an SS trip under either route id`, () => {
		assert.deepEqual(boardAlerts(train('SS'), withTrip), ['SI', 'SS'], 'on the board');
		assert.deepEqual(tripAlerts(train('SS'), withTrip), ['SI', 'SS'], 'on the train');
	});
	test(`alerts ${kind} do not spread SS to other trips or feeds`, () => {
		assert.deepEqual(boardAlerts(train('SI'), withTrip), ['SI'], 'a trip reported as SI, on the board');
		assert.deepEqual(tripAlerts(train('SI'), withTrip), ['SI'], 'a trip reported as SI, on the train');
		assert.deepEqual(boardAlerts(train('SS', 'gtfs'), withTrip), ['SS'], 'another feed, on the board');
		assert.deepEqual(tripAlerts(train('SS', 'gtfs'), withTrip), ['SS'], 'another feed, on the train');
	});
}

test('a Staten Island consist matches whichever route id each source uses', () => {
	for (const reported of ['SS', 'SI']) for (const route of ['SS', 'SI']) {
		const value = train(reported);
		const trips = normalizeConsists({ trips: [{ tripId: value.trainId, routeId: route, isAssigned: true, updatedAt: now, consistCars: [{ number: '100', type: 'R211S' }] }] }, now);
		enrichConsist(value, trips, now);
		assert.equal(value.consist?.cars[0].number, '100', `${reported} trip, ${route} consist`);
	}
});
