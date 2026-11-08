import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The privacy page is the policy URL for both stores and the Play account-deletion URL, so it has
// to name the store app and describe the same data as the App Store label and Play Data safety form.
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const page = read('public/privacy.html');
const text = page.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const section = (id: string) => page.match(new RegExp(`<h2 id="${id}">[\\s\\S]*?(?=<h2|</main>)`))?.[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') ?? '';

test('the policy names the store app', () => {
	assert.match(page, /<title>Privacy · Subway Nerds<\/title>/);
	assert.doesNotMatch(text, /Subways for Nerds/);
});

test('background location is disclosed for Android widgets and never leaves the device', () => {
	const background = section('background-location');
	assert.match(background, /Android/);
	assert.match(background, /widget/i);
	assert.match(background, /nearest station|closest station/i);
	assert.match(background, /not sent/i);
	assert.match(background, /turn (it )?off|revoke|Settings/i);
});

test('every data type the iOS privacy manifest declares is described', () => {
	const manifest = read('ios/SubwaysForNerds/PrivacyInfo.xcprivacy');
	const described: Record<string, RegExp> = {
		NSPrivacyCollectedDataTypeEmailAddress: /email address/i,
		NSPrivacyCollectedDataTypeUserID: /provider identifier/i,
		NSPrivacyCollectedDataTypeOtherUserContent: /synced settings/i,
	};
	const declared = [...manifest.matchAll(/<key>NSPrivacyCollectedDataType<\/key>\s*<string>(\w+)<\/string>/g)].map(m => m[1]);
	assert.deepEqual(declared.sort(), Object.keys(described).sort());
	for (const type of declared) assert.match(section('accounts'), described[type], type);
});

test('account deletion has a stable anchor with steps that work without the app', () => {
	const deletion = section('delete-account');
	assert.match(deletion, /Delete account/);
	assert.match(deletion, /website|web app/i);
	assert.match(page, /href="\.\/\?account"/);
});

test('the policy says there is no advertising and limits the no-analytics claim to our own code', () => {
	assert.match(text, /no advertising|not used for advertising|don’t show ads|do not show ads/i);
	const usage = section('usage');
	assert.match(usage, /our own code in the iPhone, iPad, and Android apps doesn’t send usage analytics/i);
	assert.match(usage, /Google’s sign-in software/);
	assert.match(usage, /Sign in with Google/);
});

test('Google sign-in SDK collection is named with the types and purposes its manifest declares', () => {
	const accounts = section('accounts');
	for (const type of [/name/, /email address/, /phone number/, /user ID/, /device ID/, /usage data/, /approximate location/]) assert.match(accounts, type);
	assert.match(accounts, /analytics/i);
	assert.match(accounts, /built into the (iPhone and iPad )?app/i);
});

test('the page ends with the app footer, stamped with the package version at build', async () => {
	const { stampAppVersion, APP_VERSION_PLACEHOLDER } = await import('../shared/app-footer');
	const footer = page.match(/<\/main>\s*(<footer[\s\S]*?<\/footer>)\s*<\/html>\s*$/)?.[1];
	assert.ok(footer, 'a <footer> follows </main> at the end of the page');
	assert.match(footer, /Officially licensed by the Metropolitan Transportation Authority\./);
	assert.ok(footer.includes(`Subway Nerds ${APP_VERSION_PLACEHOLDER}`), 'the version is a build-time placeholder, never hard-coded');
	const { version } = JSON.parse(read('package.json')) as { version: string };
	const stamped = stampAppVersion(page, version);
	assert.ok(stamped.includes(`Subway Nerds ${version}`));
	assert.ok(!stamped.includes(APP_VERSION_PLACEHOLDER));
});
