/** Read-only, one-shot bus G2 capture diagnostics for empty light rail boards.
 * Every count comes from the logic NjtLiveService uses (acceptTripUpdates and
 * assessPosition), applied to one feed against an empty baseline: what a freshly
 * started server would make of it. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { VehiclePosition } from '../shared/types';
import { decode } from './decode';
import { njtCatalog } from './njt';
import {
	NjtClient, acceptTripUpdates, applyPosition, assessVehicleEntity, countTripUpdate, identityFromCache, njtG2Routes, parseFeed, parseStatic,
	positionCounts, safeError, tripUpdateCounts, type NjtPositionAssessment, type NjtStaticIdentity, type NjtTripUpdateAssessment,
} from './njt-live';

const LIGHT_RAIL = ['HBLR', 'NLR', 'RvLN'] as const;
type LightRail = typeof LIGHT_RAIL[number];
type Bucket = LightRail | 'other';
const SAMPLES = 5, SAMPLE_STOPS = 40, TRIP_ID_SAMPLES = 3;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const byRoute = <T>(make: () => T) => Object.fromEntries(LIGHT_RAIL.map(route => [route, make()])) as Record<LightRail, T>;
const byBucket = <T>(make: () => T) => ({ ...byRoute(make), other: make() }) as Record<Bucket, T>;
const bucketOf = (routeId: string | undefined): Bucket => (LIGHT_RAIL as readonly string[]).includes(routeId ?? '') ? routeId as LightRail : 'other';
/** Identifiers only. Anything else upstream sends is withheld rather than echoed. */
const id = (value: unknown) => typeof value === 'string' && value ? (/^[\w .:/-]{1,64}$/.test(value) ? value : '[withheld]') : undefined;
const integer = (value: unknown) => Number.isSafeInteger(value) ? value as number : undefined;
const label = (value: unknown) => value == null ? '(unset)' : /^[A-Z0-9_]{1,32}$/.test(String(value)) ? String(value) : '(other)';
const bump = (histogram: Record<string, number>, key: string) => { histogram[key] = (histogram[key] ?? 0) + 1; };
const compact = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
const descriptorFields = () => ({ trip_id: 0, route_id: 0, start_date: 0, start_time: 0, direction_id: 0 });
const countFields = (fields: ReturnType<typeof descriptorFields>, trip: any) => {
	for (const key of Object.keys(fields) as (keyof typeof fields)[]) if (trip?.[key] != null && trip[key] !== '') fields[key]++;
};
const header = (raw: any, fetchedAt: number) => compact({
	timestamp: integer(raw?.header?.timestamp), incrementality: raw?.header?.incrementality == null ? undefined : label(raw.header.incrementality),
	version: id(raw?.header?.gtfs_realtime_version), ageSeconds: integer(raw?.header?.timestamp) == null ? undefined : fetchedAt - raw.header.timestamp,
});

export function summarizeIdentity(identity: NjtStaticIdentity, source: 'cache' | 'getGTFS', staticTimestamp: number | null, now: number) {
	const trips = [...identity.trips.values()], stops = [...identity.stops.values()];
	const routeOf = (product: string) => LIGHT_RAIL.find(route => njtG2Routes[route] === product);
	const mapped = new Set(stops.map(stop => stop.stationId));
	return {
		source, staticTimestamp, ageSeconds: staticTimestamp == null ? null : now - staticTimestamp, routes: [...identity.routes].sort(),
		trips: Object.fromEntries(LIGHT_RAIL.map(route => [route, trips.filter(trip => trip.routeId === route).length])) as Record<LightRail, number>,
		stops: Object.fromEntries(LIGHT_RAIL.map(route => [route, stops.filter(stop => routeOf(stop.route) === route).length])) as Record<LightRail, number>,
		sampleTripIds: Object.fromEntries(LIGHT_RAIL.map(route => [route, trips.filter(trip => trip.routeId === route)
			.map(trip => trip.id).sort().slice(0, TRIP_ID_SAMPLES).map(value => id(value)!)])) as Record<LightRail, string[]>,
		unmappedCatalogStations: njtCatalog.filter(station => !mapped.has(station.id)).map(station => station.id),
	};
}

function tripSample(entity: any, assessment: NjtTripUpdateAssessment) {
	const update = entity.trip_update, trip = update.trip ?? {};
	return compact({
		tripId: id(trip.trip_id), routeId: id(trip.route_id), startDate: id(trip.start_date), startTime: id(trip.start_time),
		directionId: integer(trip.direction_id), tripRelationship: trip.schedule_relationship == null ? undefined : label(trip.schedule_relationship),
		timestamp: integer(update.timestamp), known: assessment.known, drop: assessment.drop,
		stops: ((update.stop_time_update ?? []) as any[]).slice(0, SAMPLE_STOPS).map((stop, index) => compact({
			stopId: id(stop?.stop_id), sequence: integer(stop?.stop_sequence),
			relationship: stop?.schedule_relationship == null ? undefined : label(stop.schedule_relationship),
			arrivalTime: integer(stop?.arrival?.time), arrivalDelay: integer(stop?.arrival?.delay),
			departureTime: integer(stop?.departure?.time), departureDelay: integer(stop?.departure?.delay),
			drop: assessment.stops[index]?.drop, stationId: assessment.stops[index]?.stationId,
		})),
	});
}
export type TripSample = ReturnType<typeof tripSample>;

/** Summarizes one decoded trip-update feed with the service's acceptance logic,
 * against an empty baseline: as a freshly started server's first poll would see
 * it. `rejection` is the reason that server would refuse the whole feed. */
export function summarizeTripUpdates(identity: NjtStaticIdentity, raw: any, fetchedAt: number) {
	const routes = byBucket(tripUpdateCounts);
	const groups = <T>(make: () => T) => ({ lightRail: make(), other: make() });
	const tripRelationships = groups((): Record<string, number> => ({})), stopRelationships = groups((): Record<string, number> => ({}));
	const stopTimes = groups(() => ({ arrivalTime: 0, departureTime: 0, delayOnly: 0, none: 0 })), descriptor = groups(descriptorFields);
	const samples = byRoute((): TripSample[] => []), unknownLightRailSamples: TripSample[] = [], unknownTripSamples: { tripId?: string; routeId?: string }[] = [];
	const predicted = byRoute(() => new Set<string>());
	const { counts, rejection } = acceptTripUpdates(identity, raw, fetchedAt, new Map(), (entity, assessment) => {
		if (!assessment) return;
		const bucket = bucketOf(assessment.routeId), group = bucket === 'other' ? 'other' : 'lightRail';
		const update = entity.trip_update, trip = update.trip ?? {};
		countTripUpdate(routes[bucket], assessment);
		bump(tripRelationships[group], label(trip.schedule_relationship));
		countFields(descriptor[group], trip);
		for (const stop of update.stop_time_update ?? []) {
			bump(stopRelationships[group], label(stop?.schedule_relationship));
			const times = stopTimes[group], arrival = stop?.arrival?.time != null, departure = stop?.departure?.time != null;
			if (arrival) times.arrivalTime++;
			if (departure) times.departureTime++;
			if (!arrival && !departure) times[stop?.arrival?.delay != null || stop?.departure?.delay != null ? 'delayOnly' : 'none']++;
		}
		if (bucket !== 'other') for (const stop of assessment.train?.stops ?? []) if (stop.stationId) predicted[bucket].add(stop.stationId);
		if (assessment.known && bucket !== 'other') { if (samples[bucket].length < SAMPLES) samples[bucket].push(tripSample(entity, assessment)); }
		else if (bucket !== 'other') { if (unknownLightRailSamples.length < SAMPLES) unknownLightRailSamples.push(tripSample(entity, assessment)); }
		else if (unknownTripSamples.length < SAMPLES) unknownTripSamples.push(compact({ tripId: id(trip.trip_id), routeId: id(trip.route_id) }));
	});
	return {
		header: header(raw, fetchedAt), rejection, entities: counts.entities, counts, byRoute: routes, tripRelationships, stopRelationships, stopTimes, descriptor,
		stations: Object.fromEntries(LIGHT_RAIL.map(route => [route, {
			catalog: njtCatalog.filter(station => station.routes.includes(njtG2Routes[route])).length, withPredictions: predicted[route].size,
		}])) as Record<LightRail, { catalog: number; withPredictions: number }>,
		samples, unknownLightRailSamples, unknownTripSamples,
	};
}

function vehicleSample(entity: any, assessment: NjtPositionAssessment, fetchedAt: number) {
	const vehicle = entity.vehicle, trip = vehicle.trip ?? {}, timestamp = integer(vehicle.timestamp);
	return compact({
		vehicleId: id(vehicle.vehicle?.id), tripId: id(trip.trip_id), routeId: id(trip.route_id), startDate: id(trip.start_date), startTime: id(trip.start_time),
		timestamp, ageSeconds: timestamp == null ? undefined : fetchedAt - timestamp, stopId: id(vehicle.stop_id),
		status: vehicle.current_status == null ? undefined : label(vehicle.current_status), known: assessment.known, drop: assessment.drop,
	});
}
export type VehicleSample = ReturnType<typeof vehicleSample>;

/** Summarizes one decoded vehicle-position feed with the service's position join,
 * against an empty baseline. A running server that already retains a vehicle's
 * observation counts a repeat as `notNewer`; this summary counts it `accepted`. */
export function summarizeVehiclePositions(identity: NjtStaticIdentity, raw: any, fetchedAt: number) {
	const counts = positionCounts(), routes = byBucket(positionCounts), retained = new Map<string, VehiclePosition>(), retainedByRoute = new Map<string, VehiclePosition>();
	const descriptor = { lightRail: descriptorFields(), other: descriptorFields() };
	const ages = byRoute(() => ({ live: 0, recent: 0, old: 0 })), status = byRoute((): Record<string, number> => ({}));
	const samples = byRoute((): VehicleSample[] => []);
	for (const entity of raw?.entity ?? []) {
		const assessment = assessVehicleEntity(identity, entity, fetchedAt);
		applyPosition(counts, assessment, retained);
		if (!assessment) continue;
		const bucket = bucketOf(assessment.routeId);
		applyPosition(routes[bucket], assessment, retainedByRoute);
		countFields(descriptor[bucket === 'other' ? 'other' : 'lightRail'], entity.vehicle.trip);
		if (bucket === 'other') continue;
		bump(status[bucket], label(entity.vehicle.current_status));
		if (assessment.position) {
			const age = fetchedAt - assessment.position.timestamp;
			ages[bucket][age <= 60 ? 'live' : age <= 300 ? 'recent' : 'old']++;
		}
		if (samples[bucket].length < SAMPLES) samples[bucket].push(vehicleSample(entity, assessment, fetchedAt));
	}
	return { header: header(raw, fetchedAt), entities: counts.entities, counts, byRoute: routes, descriptor, ages, status, samples };
}

type FeedResult<T> = { error: string | null; fetchedAt?: number; bytes?: number } & Partial<T>;
export type CaptureSummary = {
	kind: 'njt-g2-capture'; version: 1; capturedAt: string; error?: string;
	/** Every upstream request in order, with its HTTP status (null when no response arrived). */
	requests: { method: string; status: number | null }[];
	identity?: ReturnType<typeof summarizeIdentity>;
	tripUpdates?: FeedResult<ReturnType<typeof summarizeTripUpdates>>;
	vehiclePositions?: FeedResult<ReturnType<typeof summarizeVehiclePositions>>;
};
export type CaptureOptions = {
	credentials?: { username: string; password: string };
	fetcher?: typeof fetch;
	/** Directory holding the server's njt-live-static.json. It is only read. */
	stateDir: string;
	/** Also call getGTFS once instead of reading the cached identity. */
	fetchStatic?: boolean;
};

/** Withholds every string value that contains a credential or token, however
 * short. Whole values are replaced (never spliced), so numbers, structure and the
 * remaining values keep their meaning; object keys are fixed schema names or enum
 * labels. Upstream feeds should never echo a secret; this keeps a capture safe to
 * paste even if one does. The marker becomes null if it would contain a secret. */
function redact<T>(value: T, secrets: string[]): T {
	const marker = secrets.some(secret => '[redacted]'.includes(secret)) ? null : '[redacted]';
	const visit = (item: any): any => typeof item === 'string' ? (secrets.some(secret => item.includes(secret)) ? marker : item)
		: Array.isArray(item) ? item.map(visit) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, visit(v)])) : item;
	return visit(value);
}

/** One authenticateUser call, then getTripUpdates and getVehiclePositions once
 * each (getGTFS first, once, only with fetchStatic). Nothing is written. Any
 * repeated or unlisted request is refused before it reaches the network, so the
 * client's single 401/403 re-authentication can never mint a second token. */
export async function runCapture({ credentials, fetcher = fetch, stateDir, fetchStatic = false }: CaptureOptions): Promise<{ ok: boolean; summary: CaptureSummary }> {
	const summary: CaptureSummary = { kind: 'njt-g2-capture', version: 1, capturedAt: new Date().toISOString(), requests: [] };
	if (!credentials?.username || !credentials.password) return { ok: false, summary: { ...summary, error: 'NJT credentials missing (NJT_USERNAME, NJT_PASSWORD)' } };
	const secrets = new Set([credentials.username, credentials.password]);
	const finish = (ok: boolean) => ({ ok, summary: redact(summary, [...secrets]) });
	let identity: NjtStaticIdentity | undefined, staticTimestamp: number | null = null;
	if (!fetchStatic) {
		try {
			const cached = JSON.parse(await readFile(path.join(stateDir, 'njt-live-static.json'), 'utf8'));
			identity = identityFromCache(cached);
			staticTimestamp = integer(cached.state?.timestamp) ?? null;
		} catch {
			summary.error = 'NJT static identity cache missing or invalid; pass --state-dir, or --static to call getGTFS once';
			return finish(false);
		}
	}
	const allowed: Record<string, number> = { authenticateUser: 1, getTripUpdates: 1, getVehiclePositions: 1, getGTFS: fetchStatic ? 1 : 0 };
	const guarded: typeof fetch = async (url, init) => {
		const method = String(url).split('/').at(-1) ?? '';
		if (!Object.hasOwn(allowed, method) || allowed[method] < 1) throw new Error('Capture request refused');
		allowed[method]--;
		const token = init?.body instanceof FormData ? init.body.get('token') : null;
		if (typeof token === 'string' && token) secrets.add(token);
		const request = { method, status: null as number | null };
		summary.requests.push(request);
		const response = await fetcher(url, init);
		request.status = response.status;
		return response;
	};
	const client = new NjtClient(credentials, guarded);
	if (fetchStatic) {
		try {
			identity = parseStatic(await client.request('getGTFS'));
			staticTimestamp = nowSeconds();
		} catch (error) {
			summary.error = safeError(error);
			return finish(false);
		}
	}
	summary.identity = summarizeIdentity(identity!, fetchStatic ? 'getGTFS' : 'cache', staticTimestamp, nowSeconds());
	async function capture<T>(method: string, summarize: (raw: any, fetchedAt: number) => T): Promise<FeedResult<T>> {
		let bytes: Uint8Array;
		try { bytes = await client.request(method); } catch (error) { return { error: safeError(error) } as FeedResult<T>; }
		const fetchedAt = nowSeconds();
		let raw: any, error: string | null = null;
		try { raw = parseFeed(bytes, fetchedAt); } catch (failure) {
			// The server would reject this feed; still describe it when it decodes.
			error = safeError(failure);
			try { raw = decode(bytes); } catch { return { error, fetchedAt, bytes: bytes.length } as FeedResult<T>; }
		}
		return { error, fetchedAt, bytes: bytes.length, ...summarize(raw, fetchedAt) };
	}
	summary.tripUpdates = await capture('getTripUpdates', (raw, fetchedAt) => summarizeTripUpdates(identity!, raw, fetchedAt));
	// A feed the server would refuse to commit fails the capture with the server's reason.
	summary.tripUpdates.error ??= summary.tripUpdates.rejection ?? null;
	summary.vehiclePositions = await capture('getVehiclePositions', (raw, fetchedAt) => summarizeVehiclePositions(identity!, raw, fetchedAt));
	return finish(!summary.tripUpdates.error && !summary.vehiclePositions.error);
}
