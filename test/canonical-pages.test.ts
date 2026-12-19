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

test("privacy policy bytes except the canonical element remain the approved version with the MTA license wording", () => {
	const privacy = read("public/privacy.html").replace('<link rel="canonical" href="https://subwaysfornerds.juliet.nyc/privacy.html">', "");
	assert.equal(createHash("sha256").update(privacy).digest("hex"), "922ace05d1ac3eac180c737eec44546431a805a5ca4c8040a4e10b9b24e65f5a");
});

test("PWA start and identity stay relative to the deployment base", () => {
	const manifest = JSON.parse(read("public/manifest.webmanifest"));
	assert.equal(manifest.start_url, "./");
	assert.equal(manifest.scope, "./");
	assert.equal(manifest.id, "./");
});
