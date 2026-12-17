/**
 * Official MTA subway line colors, from the MTA Colors dataset on data.ny.gov
 * (https://data.ny.gov/d/3uhz-sej2, updated December 11, 2026).
 * The iOS (TrackMapRoutes.color) and Android (routeColor) tables must match;
 * test/route-colors.test.ts checks all three.
 */
const RED = '#D82233', GREEN = '#009952', PURPLE = '#9A38A1', BLUE = '#0062CF', ORANGE = '#EB6800';
const LIME = '#799534', BROWN = '#8E5C33', GRAY = '#7C858C', YELLOW = '#F6BC26', SIR = '#08179C';

export const MTA_LINE_COLORS: Readonly<Record<string, string>> = {
	'1': RED, '2': RED, '3': RED,
	'4': GREEN, '4X': GREEN, '5': GREEN, '5X': GREEN, '6': GREEN, '6X': GREEN,
	'7': PURPLE, '7X': PURPLE,
	A: BLUE, C: BLUE, E: BLUE,
	B: ORANGE, D: ORANGE, F: ORANGE, FX: ORANGE, M: ORANGE,
	G: LIME,
	J: BROWN, Z: BROWN,
	L: GRAY,
	N: YELLOW, Q: YELLOW, R: YELLOW, W: YELLOW,
	S: GRAY, GS: GRAY, FS: GRAY, H: GRAY,
	SI: SIR, SIR,
};

/** A subway route's official color; anything unrecognized gets the shuttle gray. */
export const routeColor = (route: string): string => MTA_LINE_COLORS[route] ?? GRAY;

/** How an MTA route symbol is drawn: a circle, or a diamond for express service, with black letters only on the yellow lines. */
export interface RouteSymbol { label: string; express: boolean; darkInk: boolean; color: string; accessibilityName: string }

const DISPLAY: Record<string, string> = { GS: 'S', FS: 'S', H: 'S', SI: 'SIR' };

/** The MTA route symbol for a subway route, or undefined for PATH and NJ Transit, which use name badges. */
export function routeSymbol(route: string): RouteSymbol | undefined {
	if (route.startsWith('PATH') || route.startsWith('NJT-')) return undefined;
	const express = /^[0-9A-Z]X$/.test(route);
	const label = express ? route[0] : DISPLAY[route] ?? route;
	return { label, express, darkInk: /^[NQRW]$/.test(label), color: routeColor(route), accessibilityName: `Line ${label}${express ? ' express' : ''}` };
}
