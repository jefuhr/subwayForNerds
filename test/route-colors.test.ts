import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MTA_LINE_COLORS, routeColor } from '../shared/route-colors';

// Official values from the MTA Colors dataset on data.ny.gov (3uhz-sej2), as updated December 11, 2026.
// Kept here as a literal so a change to the shared table is a deliberate, reviewed change.
const OFFICIAL: Record<string, string> = {
	'1': '#D82233', '2': '#D82233', '3': '#D82233',
	'4': '#009952', '4X': '#009952', '5': '#009952', '5X': '#009952', '6': '#009952', '6X': '#009952',
	'7': '#9A38A1', '7X': '#9A38A1',
	A: '#0062CF', C: '#0062CF', E: '#0062CF',
	B: '#EB6800', D: '#EB6800', F: '#EB6800', FX: '#EB6800', M: '#EB6800',
	G: '#799534',
	J: '#8E5C33', Z: '#8E5C33',
	L: '#7C858C',
	N: '#F6BC26', Q: '#F6BC26', R: '#F6BC26', W: '#F6BC26',
	S: '#7C858C', GS: '#7C858C', FS: '#7C858C', H: '#7C858C',
	SI: '#08179C', SIR: '#08179C',
};

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

/** Reads `case "1", "2": 0xRRGGBB` (Swift) or `"1", "2" -> Color(0xFFRRGGBB)` (Kotlin) arms from one color function. */
function nativeTable(source: string, start: string): Record<string, string> {
	const from = source.indexOf(start);
	assert.ok(from >= 0, `missing ${start}`);
	const body = source.slice(from, source.indexOf('\n}', from));
	const table: Record<string, string> = {};
	for (const line of body.split('\n')) {
		const hex = line.match(/0x(?:FF)?([0-9A-F]{6})\b/i)?.[1];
		const routes = [...line.split(/->|:\s*(?:Color\()?0x/)[0].matchAll(/"([^"]+)"/g)].map(m => m[1]);
		if (hex && routes.length) for (const route of routes) table[route] = '#' + hex.toUpperCase();
		if (hex && /\b(default|else)\b/.test(line)) table['*'] = '#' + hex.toUpperCase();
	}
	return table;
}

test('the shared web table uses the official MTA line colors for every subway route', () => {
	assert.deepEqual(MTA_LINE_COLORS, OFFICIAL);
	for (const [route, color] of Object.entries(OFFICIAL)) assert.equal(routeColor(route), color, route);
	assert.equal(routeColor('unknown'), '#7C858C');
});

test('iOS bullets, the iOS track map and Android all use the same official colors', () => {
	const tables = {
		ios: nativeTable(read('ios/TransitCore/Sources/TransitCore/TrackMapPresentation.swift'), 'public static func color('),
		android: nativeTable(read('android/app/src/main/java/nyc/juliet/subwaysfornerds/ui/components/Transit.kt'), 'fun routeColor('),
	};
	for (const [client, table] of Object.entries(tables)) {
		assert.deepEqual(table, { ...OFFICIAL, '*': '#7C858C' }, client);
	}
	// The iOS bullet must not keep its own copy of the table.
	const bullet = read('ios/WidgetShared/RouteBullet.swift');
	assert.match(bullet, /TrackMapRoutes\.color\(route\)/);
	assert.doesNotMatch(bullet, /0x[0-9A-F]{6}\)\s*$/im);
});

test('the web stylesheet no longer hard-codes per-line fills', () => {
	const css = read('src/styles.css');
	assert.doesNotMatch(css, /\.route-bullet\.(red|green|purple|blue|orange|yellow|lime|brown)\{[^}]*--route-bg/);
	assert.match(read('src/BoardFilters.tsx'), /routeSymbol\(route\)/);
});
