import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Commuter Cat launcher art, Pastel scheme.
const lavender = "#D0C2FF";
const plum = "#33243F";
const cream = "#FFF9EF";

const bytes = (name: string) => readFileSync(new URL("../" + name, import.meta.url));
const text = (name: string) => bytes(name).toString("utf8");

// Width, height and colour type from the PNG IHDR chunk. Colour type 2 is RGB, 6 is RGBA.
const png = (name: string) => {
	const data = bytes(name);
	assert.equal(data.subarray(1, 4).toString("latin1"), "PNG", name);
	assert.equal(data.subarray(12, 16).toString("latin1"), "IHDR", name);
	return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), colourType: data[25] };
};

test("web, iOS and Android launcher icons have the expected size and alpha", () => {
	const expected: [string, number, boolean][] = [
		["public/icon-180.png", 180, false],
		["public/icon-192.png", 192, false],
		["public/icon-512.png", 512, false],
		["public/icon-maskable-512.png", 512, false],
		["ios/SubwaysForNerds/Assets.xcassets/AppIcon.appiconset/AppIcon.png", 1024, false],
		["android/app/src/main/res/drawable-xxxhdpi/ic_logo_art.png", 288, true],
		["android/app/src/main/res/drawable-xxxhdpi/ic_logo_monochrome_art.png", 288, true],
	];
	for (const [name, size, alpha] of expected) {
		assert.deepEqual(png(name), { width: size, height: size, colourType: alpha ? 6 : 2 }, name);
	}
});

test("the SVG icon is the full-bleed Commuter Cat in the Pastel colours", () => {
	const svg = text("public/icon.svg");
	assert.match(svg, /viewBox="0 0 512 512"/);
	assert.match(svg, new RegExp(`<rect width="512" height="512" fill="${lavender}"/>`));
	assert.deepEqual([...new Set(svg.match(/#[0-9A-F]{6}/gi))].sort(), [lavender, plum, cream].sort());
	assert.doesNotMatch(svg, /<image|data:image/);
});

test("the Android adaptive icon background matches the launcher art", () => {
	assert.match(text("android/app/src/main/res/values/colors.xml"), new RegExp(`<color name="logo_background">${lavender}</color>`));
	const adaptive = text("android/app/src/main/res/drawable/ic_subway_logo.xml");
	assert.match(adaptive, /<inset android:drawable="@drawable\/ic_logo_art" android:inset="18dp" \/>/);
	assert.match(adaptive, /<inset android:drawable="@drawable\/ic_logo_monochrome_art" android:inset="18dp" \/>/);
});

test("the manifest and service worker list every web icon", () => {
	const manifest = JSON.parse(text("public/manifest.webmanifest"));
	const icons = manifest.icons.map((icon: { src: string; sizes: string; purpose: string }) => [icon.src, icon.sizes, icon.purpose]);
	assert.deepEqual(icons, [
		["icon-192.png", "192x192", "any"],
		["icon-512.png", "512x512", "any"],
		["icon-maskable-512.png", "512x512", "maskable"],
		["icon.svg", "any", "any"],
	]);
	const worker = text("public/sw.js");
	for (const name of ["icon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) assert.ok(worker.includes(`'${name}'`), name);
	assert.match(worker, /const CACHE = 'sfn-shell-icons2-__BUILD_VERSION__';/);
});
