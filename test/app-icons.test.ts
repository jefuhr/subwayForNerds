import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

// Commuter Cat (Pastel) logo on iOS. This beta line ships iOS only; Android and the web keep
// their own icons here, so only the iOS assets are covered.
const assets = "ios/SubwaysForNerds/Assets.xcassets";

const bytes = (name: string) => readFileSync(new URL("../" + name, import.meta.url));
const text = (name: string) => bytes(name).toString("utf8");
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// Pinned bytes, so a blank or wrong image of the right size fails.
const pinned: Record<string, string> = {
	[`${assets}/AppIcon.appiconset/AppIcon.png`]: "b423b1fa020a95a3c57dbb89530429af237eed60ee36272c7e1458759727d7e2",
	[`${assets}/CommuterCat.imageset/commuter-cat.png`]: "9b4f684578a1d9dec458ad92f1c7acd2a819f581993b2c76ce9b910f6771f66d",
};

// Width, height and colour type from the PNG IHDR chunk. Colour type 2 is RGB, 6 is RGBA.
const png = (name: string) => {
	const data = bytes(name);
	assert.equal(data.subarray(1, 4).toString("latin1"), "PNG", name);
	assert.equal(data.subarray(12, 16).toString("latin1"), "IHDR", name);
	return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), colourType: data[25] };
};

test("the iOS app icon and in-app logo have the expected size and no alpha", () => {
	assert.deepEqual(png(`${assets}/AppIcon.appiconset/AppIcon.png`), { width: 1024, height: 1024, colourType: 2 });
	assert.deepEqual(png(`${assets}/CommuterCat.imageset/commuter-cat.png`), { width: 256, height: 256, colourType: 2 });
});

test("every iOS icon and in-app logo has its pinned bytes", () => {
	for (const [name, digest] of Object.entries(pinned)) assert.equal(sha256(bytes(name)), digest, name);
});

test("the iOS app icon is one image used in every appearance", () => {
	const contents = JSON.parse(text(`${assets}/AppIcon.appiconset/Contents.json`));
	assert.deepEqual(contents.images, [{ filename: "AppIcon.png", idiom: "universal", platform: "ios", size: "1024x1024" }]);
	assert.deepEqual(readdirSync(new URL(`../${assets}/AppIcon.appiconset`, import.meta.url)).sort(), ["AppIcon.png", "Contents.json"]);
});

test("the iOS settings brand row shows the Commuter Cat and the previous marks are gone", () => {
	assert.match(text("ios/SubwaysForNerds/Views/SettingsView.swift"), /Image\("CommuterCat"\)/);
	assert.match(text(`${assets}/CommuterCat.imageset/Contents.json`), /"filename": "commuter-cat\.png"/);
	for (const name of [`${assets}/Kitty.imageset`, `${assets}/BrandMark.imageset`]) {
		assert.ok(!existsSync(new URL("../" + name, import.meta.url)), name);
	}
	// No Swift source in the app or its extensions still asks for a removed asset.
	for (const entry of readdirSync(new URL("../ios", import.meta.url), { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".swift")) continue;
		const path = entry.parentPath + "/" + entry.name;
		assert.doesNotMatch(readFileSync(path, "utf8"), /Image\("(?:Kitty|BrandMark)"\)/, path);
	}
});
