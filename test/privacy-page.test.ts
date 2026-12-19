import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The privacy page is the policy URL for both stores and the Play account-deletion URL, so it has
// to name the store app and describe the same data as the App Store label and Play Data safety form.
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const page = read('public/privacy.html');
const text = page.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const section = (id: string) => page.match(new RegExp(`<h2 id="${id}">[\\s\\S]*?(?=<h2|</main>)`))?.[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') ?? '';

test('the policy covers the App Store release, beta builds, Android, the website and widgets', () => {
	assert.match(page, /<title>Privacy · Subway Nerds<\/title>/);
	assert.doesNotMatch(text, /Subways for Nerds/);
	assert.match(text, /This policy covers the website, the Android app, the iPhone and iPad app \(including App Store releases and TestFlight beta builds\), and the iOS and Android widgets/);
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

test('current iOS sign-in is off and account disclosures are conditional', () => {
	const accounts = section('accounts');
	assert.match(accounts, /Sign-in and settings sync are turned off in the current iPhone and iPad release/);
	assert.match(accounts, /website and Android app also require an enabled account service/);
	assert.match(accounts, /described below apply only if sign-in is offered later/);
	assert.match(accounts, /current iPhone and iPad release and the 0\.8\.0 iOS beta check/);
	assert.match(section('delete-account'), /use the service without an account, there is no account to delete/);
});

test('the three log retention windows are disclosed', () => {
	const logs = section('usage');
	assert.match(logs, /IP address/);
	assert.match(logs, /user agent/);
	assert.match(logs, /about 14 days/);
	assert.match(logs, /about three months/);
	assert.match(logs, /roughly a month/);
});

test('server analytics links browser visits and stores all three identifiers', () => {
	const usage = section('usage');
	assert.match(usage, /server stores the browser ID, session ID and event ID with each event/i);
	assert.match(usage, /browser ID to count returning browsers/);
	assert.match(usage, /resets the local identifiers.*previously linked events on the server/);
});

test('trip keys and fleet search text appear in web access logs, outside the application journal', () => {
	const usage = section('usage');
	assert.match(usage, /web server access log can include trip keys and fleet search text/);
	assert.match(usage, /journal.*trip lookup occurred.*omits the query string containing the trip key/);
	assert.doesNotMatch(usage, /path, which can identify a station, trip or car/);
});

test('the availability check and build configuration limit account features', () => {
	const accounts = section('accounts');
	assert.match(accounts, /fresh install.*check whether accounts are available/);
	assert.match(accounts, /no sign-in buttons/);
	assert.match(accounts, /creates neither an account nor a provider identity/);
	assert.match(accounts, /previously saved session token/);
	assert.match(accounts, /iOS app needs a build configured for that provider/);
	assert.match(accounts, /0\.1\.0 TestFlight build is not configured for either/);
});

test('TestFlight reports identify the device and direct data requests to Juliet', () => {
	const beta = section('testflight');
	assert.match(beta, /This section applies when you use a TestFlight beta build/);
	assert.match(beta, /automatically collects crash and usage reports and shares them with Juliet/);
	assert.match(beta, /device identifier/);
	assert.match(beta, /connection type, app uptime, free disk space and battery level/);
	assert.match(beta, /access or deletion of your TestFlight data.*compliance@juliet\.nyc/);
	assert.match(page.split('id="testflight"')[1].split('<h2')[0], /href="mailto:compliance@juliet\.nyc"/);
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
	assert.ok(sources.includes('Subway Nerds is officially licensed by the Metropolitan Transportation Authority. It is an independent app: the MTA does not operate it, and the license is not an endorsement. Subway Nerds is not affiliated with or endorsed by PATH, the Port Authority of New York and New Jersey, or NJ TRANSIT.'));
	assert.doesNotMatch(sources, /not affiliated with or endorsed by the MTA/);
	assert.doesNotMatch(page, /__APP_VERSION__/);
});

test('publication requires the effective date and every privacy disclosure to be filled', () => {
	assert.match(text, /Effective date: [A-Z][a-z]+ [0-9]{1,2}, [0-9]{4}\b/);
	assert.doesNotMatch(page, /\[[^\]\n]+\]/, 'Replace every bracketed editorial placeholder before publication');
	assert.match(page, /href="mailto:compliance@juliet\.nyc"/);
});

test('fleet retirement preserves automatic saving and discloses retained legacy files', () => {
	const files = section('files');
	assert.match(files, /Fleet downloads are retired/);
	assert.match(files, /Automatic board and trip saving continues/);
	assert.match(files, /previously generated descriptions and archives may remain/);
	assert.match(files, /Before retirement, the server saved equipment, yard and history choices/);
});
