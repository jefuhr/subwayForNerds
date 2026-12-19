import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const site = "https://subwaysfornerds.juliet.nyc/";
const read = (name: string) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const canonical = (html: string, target: string) => {
	const links = [...html.matchAll(/<link rel="canonical" href="([^"]+)"\s*\/?>/g)];
	assert.deepEqual(links.map(link => link[1]), [target]);
	assert.ok(links[0].index! < html.indexOf("</head>"));
};

test("public app, privacy and support sources declare one absolute canonical each", () => {
	canonical(read("index.html"), site);
	canonical(read("public/privacy.html"), site + "privacy.html");
	canonical(read("public/support.html"), site + "support.html");
});

test("the service worker precaches support and serves it as a standalone document", () => {
	const worker = read("public/sw.js");
	assert.match(worker, /'support\.html'/);
	assert.match(worker, /standalone = \['privacy\.html', 'support\.html'\]/);
});

test("privacy policy bytes except the canonical element match the 1.0 revision with the MTA license wording", () => {
	const privacy = read("public/privacy.html").replace('<link rel="canonical" href="https://subwaysfornerds.juliet.nyc/privacy.html">', "");
	assert.equal(createHash("sha256").update(privacy).digest("hex"), "b713db2b605f7ed38ad68322b7be5275e39ebe6719c093b0f818c2ddb1a19b2a");
});

test("PWA start and identity stay relative to the deployment base", () => {
	const manifest = JSON.parse(read("public/manifest.webmanifest"));
	assert.equal(manifest.start_url, "./");
	assert.equal(manifest.scope, "./");
	assert.equal(manifest.id, "./");
});
