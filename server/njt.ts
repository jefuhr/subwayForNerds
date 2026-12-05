import rows from '../data/njt-light-rail-stations.json';
import { NJT_LINES } from '../shared/njt';
import type { Station } from '../shared/types';

// NJ TRANSIT GIS station IDs are kept separate from PATH and MTA complexes.
export const njtCatalog: Station[] = rows.map(row => {
  const id = `njt-lr-${row.code}`, line = NJT_LINES[row.route];
  const name = `${row.name} (${line.label})`, routes = [row.route];
  return { id, name, borough: 'NJ', municipality: row.municipality, routes,
    lat: row.lat, lon: row.lon, departureMode: 'external',
    parts: [{ id, stationId: row.code, name, line: `NJ Transit ${line.name}`, routes,
      lat: row.lat, lon: row.lon, ada: '', adaNotes: '', north: 'Northbound', south: 'Southbound' }] };
});

/** Bus G2 stop IDs that differ from the GIS station codes in the catalog,
 * verified against the 2026-10-11 bus G2 static archive by matching names,
 * coordinates and stop sequences. 30540 is Silver Lake. 31061 is the Newark Penn
 * arrival platform, which via-Penn and Broad Street trips also depart from. */
export const njtG2StopAliases: ReadonlyMap<string, string> = new Map([['30540', '30761'], ['31061', '30771']]);
