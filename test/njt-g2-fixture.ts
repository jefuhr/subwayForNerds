import { readFileSync } from 'node:fs';
import protobuf from 'protobufjs';
import { unzipSync, strFromU8 } from 'fflate';
import { parse } from 'csv-parse/sync';

const root = new protobuf.Root().loadSync(new URL('../server/proto/gtfs-realtime.proto', import.meta.url).pathname, { keepCase: true });
const feedType = root.lookupType('transit_realtime.FeedMessage');
export const encode = (raw: any) => feedType.encode(feedType.fromObject(raw)).finish();
export const captured = (name: string) => readFileSync(new URL(`fixtures/njt-g2-light-rail-${name}`, import.meta.url));

/** Light rail subset of the 2026-10-11 bus G2 static archive: the three light
 * rail routes, every stop that light rail stop_times reference, and a set of
 * trips covering all of those stops. Its stop_times keep only trip, stop and
 * sequence; scheduled times are omitted. */
export const capturedIdentity = () => captured('identity.zip');

export function capturedTrips(): { tripId: string; routeId: string; stops: string[] }[] {
	const files = unzipSync(capturedIdentity());
	const rows = (name: string): Record<string, string>[] => parse(strFromU8(files[name]), { columns: true, skip_empty_lines: true });
	const times = rows('stop_times.txt');
	return rows('trips.txt').map(trip => ({ tripId: trip.trip_id, routeId: trip.route_id, stops: times
		.filter(row => row.trip_id === trip.trip_id).sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence)).map(row => row.stop_id) }));
}

/** A trip update with explicit future realtime times at every stop. */
export const liveUpdate = (trip: { tripId: string; stops: string[] }, now: number) => ({ id: `live-${trip.tripId}`, trip_update: {
	trip: { trip_id: trip.tripId, schedule_relationship: 'SCHEDULED' },
	stop_time_update: trip.stops.map((stop_id, index) => ({ stop_sequence: index + 1, stop_id, schedule_relationship: 'SCHEDULED',
		arrival: { time: now + 60 * (index + 1) }, departure: { time: now + 60 * (index + 1) + 20 } })),
} });
