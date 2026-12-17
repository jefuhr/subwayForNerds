import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

// Commuter Cat launcher art, Pastel scheme.
const lavender = "#D0C2FF";
const plum = "#33243F";
const cream = "#FFF9EF";

const bytes = (name: string) => readFileSync(new URL("../" + name, import.meta.url));
const text = (name: string) => bytes(name).toString("utf8");
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// The in-app logo is the same full-bleed Commuter Cat PNG on every platform.
const inAppLogo = "9b4f684578a1d9dec458ad92f1c7acd2a819f581993b2c76ce9b910f6771f66d";
// Pinned bytes, so a blank or wrong image of the right size fails.
const pinned: Record<string, string> = {
	"public/icon.svg": "fd1db15278ecd565f68f8d53932b17ff8023d1264395d43e10fcf93e3c95c7eb",
	"public/icon-180.png": "534adbb10ef890e12551fc0dc9c177037abed0fd875d0e2e62b064827d89623e",
	"public/icon-192.png": "3dc10131d62b20dca06df76d79f9bdb53b1a1bd16d638f34a4f9ced2382741f8",
	"public/icon-512.png": "3e61a447dc741e570afcf9898ee5c8ad75fc2fe51435b0afdf04f4afb7da6f40",
	"public/icon-maskable-512.png": "97e75817d2acda482671d6a2cc19dd08c4ddcb253a3da76e3a19b4f8fb04bcde",
	"public/commuter-cat.png": inAppLogo,
	"ios/SubwaysForNerds/Assets.xcassets/AppIcon.appiconset/AppIcon.png": "b423b1fa020a95a3c57dbb89530429af237eed60ee36272c7e1458759727d7e2",
	"ios/SubwaysForNerds/Assets.xcassets/CommuterCat.imageset/commuter-cat.png": inAppLogo,
	"android/app/src/main/res/drawable-xxxhdpi/ic_logo_art.png": "1cf6b340e81dc581124757153089153198cba355a3bee3891725ad35d2449a5b",
	"android/app/src/main/res/drawable-xxxhdpi/ic_logo_monochrome_art.png": "17e8675a6916f6b76d97892081ceea9d22a22caebcb683c90235c7c096dfe2bf",
	"android/app/src/main/res/drawable-nodpi/commuter_cat.png": inAppLogo,
};

// Width, height and colour type from the PNG IHDR chunk. Colour type 2 is RGB, 6 is RGBA.
const png = (name: string) => {
	const data = bytes(name);
	assert.equal(data.subarray(1, 4).toString("latin1"), "PNG", name);
	assert.equal(data.subarray(12, 16).toString("latin1"), "IHDR", name);
	return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), colourType: data[25] };
};

test("launcher icons and in-app logos have the expected size and alpha", () => {
	const expected: [string, number, boolean][] = [
		["public/icon-180.png", 180, false],
		["public/icon-192.png", 192, false],
		["public/icon-512.png", 512, false],
		["public/icon-maskable-512.png", 512, false],
		["ios/SubwaysForNerds/Assets.xcassets/AppIcon.appiconset/AppIcon.png", 1024, false],
		["android/app/src/main/res/drawable-xxxhdpi/ic_logo_art.png", 288, true],
		["android/app/src/main/res/drawable-xxxhdpi/ic_logo_monochrome_art.png", 288, true],
		["public/commuter-cat.png", 256, false],
		["ios/SubwaysForNerds/Assets.xcassets/CommuterCat.imageset/commuter-cat.png", 256, false],
		["android/app/src/main/res/drawable-nodpi/commuter_cat.png", 256, false],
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
	for (const name of ["icon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "commuter-cat.png"]) assert.ok(worker.includes(`'${name}'`), name);
	assert.match(worker, /const CACHE = 'sfn-shell-icons3-__BUILD_VERSION__';/);
});

test("the sidebar logo fills its tile with no theme fill behind it", () => {
	const css = text("src/styles.css");
	const rule = (selector: string) => css.match(new RegExp(`(?:^|\\})${selector.replace(/[.[\]"]/g, "\\$&")}\\{([^}]*)\\}`))?.[1];
	// The tile keeps its 43x49 footprint and corner radius; the theme accent no longer shows behind the icon.
	assert.equal(rule(".logo-mark"), "width:43px;height:49px;display:grid;place-items:center;border-radius:12px;overflow:hidden");
	// The square icon covers the taller tile without stretching: only lavender margin is cropped at the sides.
	assert.equal(rule(".logo-mark img"), "display:block;width:100%;height:100%;object-fit:cover");
	assert.doesNotMatch(css, /\.logo-mark\{[^}]*background/);
});

test("every launcher icon and in-app logo has its pinned bytes", () => {
	for (const [name, digest] of Object.entries(pinned)) assert.equal(sha256(bytes(name)), digest, name);
});

test("the app UI shows the Commuter Cat logo and the old cat art is gone", () => {
	const app = text("src/App.tsx");
	assert.equal(app.match(/BASE_URL \+ 'commuter-cat\.png'/g)?.length, 2);
	assert.match(text("ios/SubwaysForNerds/Views/SettingsView.swift"), /Image\("CommuterCat"\)/);
	assert.match(text("ios/SubwaysForNerds/Assets.xcassets/CommuterCat.imageset/Contents.json"), /"filename": "commuter-cat\.png"/);
	assert.match(text("android/app/src/main/java/nyc/juliet/subwaysfornerds/ui/settings/SettingsScreen.kt"), /R\.drawable\.commuter_cat/);
	assert.match(text("android/app/src/main/java/nyc/juliet/subwaysfornerds/widgets/ui/TransitWidget.kt"), /R\.drawable\.commuter_cat/);
	assert.match(text("android/app/src/main/res/layout/widget_loading.xml"), /android:src="@drawable\/commuter_cat"/);
	for (const name of ["public/kitty.png", "ios/SubwaysForNerds/Assets.xcassets/Kitty.imageset", "android/app/src/main/res/drawable-nodpi/kitty.png"]) {
		assert.ok(!existsSync(new URL("../" + name, import.meta.url)), name);
	}
	// No image anywhere in the app sources carries the old art's bytes.
	const oldArt = "7a648e2438403e84f0ef647b3df4dac142efbf34a54b659f27fff292c8d36a22";
	for (const root of ["public", "src", "ios", "android/app/src"]) {
		for (const entry of readdirSync(new URL("../" + root, import.meta.url), { recursive: true, withFileTypes: true })) {
			if (!entry.isFile() || !/\.(png|webp|jpe?g)$/i.test(entry.name)) continue;
			const path = entry.parentPath + "/" + entry.name;
			assert.notEqual(sha256(readFileSync(path)), oldArt, path);
		}
	}
});
