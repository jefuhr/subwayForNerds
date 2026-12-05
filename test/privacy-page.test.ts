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

test('disabled accounts and the three log retention windows are disclosed', () => {
	assert.match(section('accounts'), /Sign-in and settings sync are currently turned off/);
	assert.match(section('delete-account'), /no account to delete/);
	const logs = section('usage');
	assert.match(logs, /IP address/);
	assert.match(logs, /user agent/);
	assert.match(logs, /about 14 days/);
	assert.match(logs, /about three months/);
	assert.match(logs, /roughly a month/);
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

test('the policy attributes the data sources and keeps the footer unversioned', () => {
	const sources = section('sources');
	assert.match(sources, /MTA data is obtained from the MTA/);
	assert.match(sources, /PATH and NJ TRANSIT are the sources/);
	assert.match(sources, /not affiliated with or endorsed by/);
	assert.doesNotMatch(text, /\blicen[cs]ed by\b/i);
	assert.doesNotMatch(page, /__APP_VERSION__/);
});

test('publication requires the effective date and every privacy disclosure to be filled', () => {
	assert.match(text, /Effective date: [A-Z][a-z]+ [0-9]{1,2}, [0-9]{4}\b/);
	assert.doesNotMatch(page, /\[[^\]\n]+\]/, 'Replace every bracketed editorial placeholder before publication');
	assert.match(page, /href="mailto:compliance@juliet\.nyc"/);
});
