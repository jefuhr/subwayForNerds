import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Google Play's prominent disclosure for background location must name location, say it is used
// when the app is closed or not in use, and describe the feature that uses it, before Android's
// permission prompt. https://support.google.com/googleplay/android-developer/answer/9799150
const bridge = readFileSync(new URL('../android/app/src/main/java/nyc/juliet/subwaysfornerds/ui/ActivityBridge.kt', import.meta.url), 'utf8');

test('the background-location disclosure states its widget purpose and on-device use', () => {
	const dialog = bridge.match(/title = \{ Text\("Allow location in the background\?"\) \},\s*text = \{ Text\("([^"]+)"\) \}/);
	assert.ok(dialog, 'background-location dialog not found');
	const text = dialog[1];
	assert.match(text, /location/i);
	assert.match(text, /closed or not in use/i);
	assert.match(text, /widgets? show the (subway )?station nearest to you/i);
	assert.match(text, /stays on this device/i);
	assert.match(text, /Allow all the time/);
});
