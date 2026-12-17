import assert from 'node:assert/strict';
import test from 'node:test';
import { routeSymbol } from '../shared/route-colors';

// The drawn bullets must match the MTA's route symbols (issue #38).
test('express routes are diamonds labeled without the X', () => {
	for (const [route, label] of [['6X', '6'], ['7X', '7'], ['FX', 'F']]) {
		assert.deepEqual(routeSymbol(route), { label, express: true, darkInk: false, color: routeSymbol(label)!.color, accessibilityName: `Line ${label} express` });
	}
});

test('local routes are circles with their display name', () => {
	assert.deepEqual(routeSymbol('6'), { label: '6', express: false, darkInk: false, color: '#009952', accessibilityName: 'Line 6' });
	assert.equal(routeSymbol('GS')!.label, 'S');
	assert.equal(routeSymbol('SI')!.label, 'SIR');
});

test('only the Broadway lines use black letters', () => {
	const routes = ['1', '2', '3', '4', '5', '6', '6X', '7', '7X', 'A', 'C', 'E', 'B', 'D', 'F', 'FX', 'M', 'G', 'J', 'Z', 'L', 'N', 'Q', 'R', 'W', 'GS', 'FS', 'H', 'SI'];
	assert.deepEqual(routes.filter(route => routeSymbol(route)!.darkInk), ['N', 'Q', 'R', 'W']);
});

test('regional routes are not subway symbols', () => {
	assert.equal(routeSymbol('PATH-HOB-33'), undefined);
	assert.equal(routeSymbol('NJT-HBLR'), undefined);
});
