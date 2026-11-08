import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { themes } from '../src/themes';
import { decodeNerds } from '../shared/settings';

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

type Theme = { id: string; name: string; note: string };
const ios: Theme[] = [...read('ios/WidgetShared/AppTheme.swift').matchAll(/\.init\(id: "([^"]+)", name: "([^"]+)", note: "([^"]+)"/g)].map(([, id, name, note]) => ({ id, name, note }));
const android: Theme[] = [...read('android/app/src/main/java/nyc/juliet/subwaysfornerds/ui/theme/AppTheme.kt').matchAll(/AppTheme\("([^"]+)", "([^"]+)", "([^"]+)"/g)].map(([, id, name, note]) => ({ id, name, note }));
const web: Theme[] = themes.map(({ id, name, note }) => ({ id, name, note }));

// Persisted in settings, synced accounts and .nerds exports. Renaming a theme must never change these.
const persistedIds = ['subway', 'nyc-ferry', 'night', 'hello-kitty', 'cinnamoroll', 'pompompurin', 'kuromi', 'windows-xp', 'hacker', 'burger-king'];

test('theme ids stay stable so saved settings and exports keep their theme', () => {
	for (const [platform, list] of Object.entries({ web, ios, android })) assert.deepEqual(list.map(t => t.id), persistedIds, platform);
});

test('every platform shows the same theme names and notes', () => {
	assert.deepEqual(ios, web);
	assert.deepEqual(android, web);
});

test('theme names and notes avoid third-party brands, characters and slogans', () => {
	// NYC Ferry keeps its name by the owner's decision; the rest were renamed for store review.
	const marks = /kitty|sanrio|cinnamoroll|pompompurin|kuromi|windows|microsoft|\bxp\b|burger|have it your way|beret/i;
	for (const theme of [...web, ...ios, ...android]) {
		assert.doesNotMatch(theme.name, marks, `${theme.id} name`);
		assert.doesNotMatch(theme.note, marks, `${theme.id} note`);
	}
	assert.deepEqual(web.map(t => t.name), ['Subway console', 'NYC Ferry', 'Night', 'Strawberry Milk', 'Cloud Nine', 'Custard', 'Plum Punk', 'Millennium', 'Hacker', 'Diner']);
});

test('an export saved under an old theme name opens with the renamed theme', () => {
	for (const fixture of ['test/fixtures/settings.nerds', 'test/fixtures/favorites.nerds']) {
		const { settings } = decodeNerds(read(fixture));
		assert.equal(settings.theme, 'hello-kitty', fixture);
		assert.equal(themes.find(t => t.id === settings.theme)?.name, 'Strawberry Milk', fixture);
	}
});
