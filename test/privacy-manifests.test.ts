import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Apple rejects uploads whose executables call required-reason APIs without a declared reason in
// that bundle's PrivacyInfo.xcprivacy. Categories and reasons follow
// https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api
// Static Swift packages are linked whole into each executable, so their APIs count for every
// target that links them. App-only API uses therefore live in the app target, not in TransitCore.
const root = new URL('../', import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const categories: Record<string, RegExp> = {
	NSPrivacyAccessedAPICategoryFileTimestamp: /\.(creationDate|modificationDate|fileModificationDate|contentModificationDateKey|creationDateKey)\b|(?<![\w.])(getattrlist|getattrlistbulk|fgetattrlist|getattrlistat|stat|fstat|fstatat|lstat)\s*\(/,
	NSPrivacyAccessedAPICategorySystemBootTime: /\bsystemUptime\b|\bmach_absolute_time\s*\(/,
	NSPrivacyAccessedAPICategoryDiskSpace: /\.(volumeAvailableCapacityKey|volumeAvailableCapacityForImportantUsageKey|volumeAvailableCapacityForOpportunisticUsageKey|volumeTotalCapacityKey|systemFreeSize|systemSize)\b|(?<![\w.])(statfs|statvfs|fstatfs|fstatvfs)\s*\(/,
	NSPrivacyAccessedAPICategoryActiveKeyboards: /\bactiveInputModes\b/,
	NSPrivacyAccessedAPICategoryUserDefaults: /\bUserDefaults\b|@AppStorage\b/,
};

const targets = {
	app: { manifest: 'ios/SubwaysForNerds/PrivacyInfo.xcprivacy', sources: ['ios/SubwaysForNerds', 'ios/WidgetShared', 'ios/TransitCore/Sources', 'ios/FleetOffline/Sources'] },
	widget: { manifest: 'ios/SubwayWidgets/PrivacyInfo.xcprivacy', sources: ['ios/SubwayWidgets', 'ios/WidgetShared', 'ios/TransitCore/Sources'] },
};

// Each reason is checked by hand against the call sites, so a new API use needs a person to pick its reason.
const expected = {
	app: {
		NSPrivacyAccessedAPICategoryDiskSpace: ['E174.1', '85F4.1'], // fleet download space check; storage shown in System status
		NSPrivacyAccessedAPICategoryFileTimestamp: ['C617.1'], // offline cache files in the app and App Group containers
		NSPrivacyAccessedAPICategorySystemBootTime: ['35F9.1'], // track map throttles accessibility updates by elapsed time
	},
	widget: {
		NSPrivacyAccessedAPICategoryFileTimestamp: ['C617.1'], // shared offline cache in the App Group container
	},
};

function swiftFiles(dir: string): string[] {
	const path = join(root, dir);
	if (!existsSync(path)) return [];
	return readdirSync(path).flatMap(name => {
		const child = join(dir, name);
		return statSync(join(root, child)).isDirectory() ? swiftFiles(child) : name.endsWith('.swift') ? [child] : [];
	});
}
const code = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

function used(sources: string[]): Record<string, string[]> {
	const found: Record<string, string[]> = {};
	for (const file of sources.flatMap(swiftFiles)) {
		const text = code(file);
		for (const [category, pattern] of Object.entries(categories)) if (pattern.test(text)) (found[category] ??= []).push(file);
	}
	return found;
}

function declared(path: string) {
	const text = read(path);
	const apis: Record<string, string[]> = {};
	for (const [, category, reasons] of text.matchAll(/<key>NSPrivacyAccessedAPIType<\/key>\s*<string>([^<]+)<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>([\s\S]*?)<\/array>/g)) {
		apis[category] = [...reasons.matchAll(/<string>([^<]+)<\/string>/g)].map(m => m[1]);
	}
	return { apis, tracking: /<key>NSPrivacyTracking<\/key>\s*<false\/>/.test(text) };
}

for (const [name, target] of Object.entries(targets)) {
	test(`${name} privacy manifest declares exactly the required-reason APIs its code uses`, () => {
		assert.ok(existsSync(join(root, target.manifest)), `${target.manifest} is missing`);
		const manifest = declared(target.manifest);
		const apis = used(target.sources);
		assert.deepEqual(Object.keys(manifest.apis).sort(), Object.keys(apis).sort(), `used by: ${JSON.stringify(apis, null, 1)}`);
		assert.deepEqual(manifest.apis, expected[name as keyof typeof expected]);
		assert.ok(manifest.tracking, 'NSPrivacyTracking is false');
	});
}

test('the widget manifest sits in the widget-only folder so the app bundle keeps one manifest', () => {
	assert.ok(!existsSync(join(root, 'ios/WidgetShared/PrivacyInfo.xcprivacy')), 'WidgetShared is compiled into both targets');
});
