import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const webAndAndroidVersion = '0.8.0';
const iosBetaVersion = '1.0.1';

function setting(source: string, pattern: RegExp, label: string): string {
	const match = source.match(pattern);
	assert.ok(match, `${label} is missing`);
	return match[1];
}

test('each platform ships its branch release version', () => {
	const web = JSON.parse(read('package.json')).version;
	const lock = JSON.parse(read('package-lock.json'));
	const ios = setting(read('ios/Config/App.xcconfig'), /^MARKETING_VERSION\s*=\s*(\S+)\s*$/m, 'iOS MARKETING_VERSION');
	const android = setting(read('android/app/build.gradle.kts'), /^\s*versionName\s*=\s*"([^"]+)"\s*$/m, 'Android versionName');
	assert.deepEqual({ web, lock: lock.version, lockRoot: lock.packages[''].version, ios, android },
		{ web: webAndAndroidVersion, lock: webAndAndroidVersion, lockRoot: webAndAndroidVersion, ios: iosBetaVersion, android: webAndAndroidVersion });
});

test('store build numbers are positive integers', () => {
	const ios = setting(read('ios/Config/App.xcconfig'), /^CURRENT_PROJECT_VERSION\s*=\s*(\S+)\s*$/m, 'iOS CURRENT_PROJECT_VERSION');
	const android = setting(read('android/app/build.gradle.kts'), /^\s*versionCode\s*=\s*(\S+)\s*$/m, 'Android versionCode');
	for (const [label, value] of [['iOS', ios], ['Android', android]]) assert.match(value, /^[1-9]\d*$/, `${label} build number`);
});
