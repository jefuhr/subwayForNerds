import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The support page is the App Store support URL. It must stay a standalone public page that
// shares the privacy page styling, points people to public help channels and links the policy.
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const page = read('public/support.html');
const privacy = read('public/privacy.html');
const text = page.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const style = (html: string) => html.match(/<style>([\s\S]*?)<\/style>/)?.[1];

test('the support page names the app and reuses the privacy page styles and color schemes', () => {
	assert.match(page, /^<!doctype html><html lang="en">/);
	assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
	assert.match(page, /<meta name="color-scheme" content="light dark">/);
	assert.match(page, /<title>Support · Subway Nerds<\/title>/);
	assert.equal(page.match(/<h1[ >]/g)?.length, 1);
	assert.match(page, /<h1>Subway Nerds support<\/h1>/);
	assert.ok(style(page)?.startsWith(style(privacy)!), 'support styles extend the privacy styles');
	assert.match(style(page)!, /prefers-color-scheme:dark/);
});

test('help goes to the public GitHub issue link already used in the apps, with no new email address', () => {
	assert.match(page, /href="https:\/\/github\.com\/jefuhr\/subwayForNerds\/issues\/new"/);
	assert.match(read('ios/SubwaysForNerds/Views/SettingsView.swift'), /https:\/\/github\.com\/jefuhr\/subwayForNerds\/issues\/new/);
	assert.doesNotMatch(page, /mailto:|@[a-z0-9-]+\.[a-z]/i);
	assert.match(text, /public/i, 'warns that GitHub issues are public');
});

test('the page links to the privacy policy and back to the transit site', () => {
	assert.match(page, /<a href="privacy\.html">[^<]*privacy policy[^<]*<\/a>/i);
	assert.match(page, /<a href="\.\/">Back to the transit site<\/a>/);
});

test('the FAQ has three to five questions grounded in feed accuracy and app behavior', () => {
	const questions = [...page.matchAll(/<h3>([^<]+)<\/h3>/g)].map(m => m[1]);
	assert.ok(questions.length >= 3 && questions.length <= 5, `${questions.length} FAQ items`);
	assert.ok(questions.every(q => q.endsWith('?')));
	assert.match(text, /MTA/);
	assert.match(text, /late or wrong/);
	assert.match(text, /officially licensed by the Metropolitan Transportation Authority/);
});

test('the page says nothing about accounts while sign-in is off', () => {
	assert.doesNotMatch(text, /account|sign[ -]?in|log ?in/i);
});

test('every link has descriptive text and images are decorative or described', () => {
	for (const [, label] of page.matchAll(/<a [^>]*>([^<]*)<\/a>/g)) assert.doesNotMatch(label.trim(), /^(here|click here|link|)$/i);
	for (const [img] of page.matchAll(/<img [^>]*>/g)) assert.match(img, /alt="[^"]*"/);
	assert.doesNotMatch(page, /\[[^\]\n]+\]/, 'no bracketed placeholders');
});

test('the web settings link to support next to privacy', () => {
	assert.match(read('src/SettingsPanel.tsx'), /BASE_URL\+'support\.html'[^>]*>Support<\/a>/);
});
