#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -d /Applications/Xcode.app/Contents/Developer && -z ${DEVELOPER_DIR:-} ]]; then
	export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
xcodebuild -version
mkdir -p artifacts
upgrade_run=${SFN_IOS_FLEET_UPGRADE_XCTESTRUN:-}
if [[ -n "$upgrade_run" ]]; then
	[[ -n ${SFN_SIMULATOR_ID:-} && -f "$upgrade_run" ]] || {
		echo 'Set SFN_SIMULATOR_ID to a disposable simulator and provide its prebuilt XCTestrun file.' >&2
		exit 1
	}
	upgrade_app="$(dirname "$upgrade_run")/Debug-iphonesimulator/SubwaysForNerds.app"
	upgrade_bundle=$(plutil -extract CFBundleIdentifier raw -o - "$upgrade_app/Info.plist")
	[[ "$upgrade_bundle" == nyc.juliet.subwaysfornerds ]] || {
		echo 'The upgrade fixture requires the standard SubwaysForNerds app identity.' >&2
		exit 1
	}
fi
simulator_id=${SFN_SIMULATOR_ID:-$(xcrun simctl list devices available --json | node --input-type=module -e '
let text = "";
for await (const chunk of process.stdin) text += chunk;
const choices = Object.entries(JSON.parse(text).devices)
	.filter(([runtime]) => /iOS-(?:2[6-9]|[3-9][0-9])/.test(runtime))
	.flatMap(([, devices]) => devices).filter(d => d.isAvailable && d.name.includes("iPhone"));
const device = choices.find(d => d.state === "Booted") || choices[0];
if (!device) { console.error("Install an iOS 26+ iPhone simulator in Xcode Settings > Components."); process.exit(1); }
process.stdout.write(device.udid);
')}
xcrun simctl bootstatus "$simulator_id" -b
for port in 8092 8093; do
	if curl -fsS --max-time 1 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
		echo "Port $port is already in use. Stop the existing fixture server before running native UI tests." >&2
		exit 1
	fi
done
FIXTURE_SLOW_PORT=8093 node_modules/.bin/tsx test/fixture-server.ts > artifacts/native-fixture-server.log 2>&1 &
fixture_pid=$!
trap 'kill "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true' EXIT
ready=false
for ((attempt=0; attempt<60; attempt++)); do
	kill -0 "$fixture_pid" 2>/dev/null || { cat artifacts/native-fixture-server.log; exit 1; }
	if curl -fsS --max-time 1 http://127.0.0.1:8092/healthz >/dev/null; then ready=true; break; fi
	sleep 1
done
[[ "$ready" == true ]] || { echo 'Fixture server did not start.' >&2; exit 1; }
result="artifacts/native-ui-$(date +%Y%m%d-%H%M%S).xcresult"
if [[ -n "$upgrade_run" ]]; then
	xcrun simctl install "$simulator_id" "$upgrade_app"
	xcrun simctl terminate "$simulator_id" "$upgrade_bundle" 2>/dev/null || true
	container=$(xcrun simctl get_app_container "$simulator_id" "$upgrade_bundle" data)
	python3 scripts/seed-ios-fleet-upgrade.py "$container"
	TEST_RUNNER_SFN_IOS_FLEET_UPGRADE_FIXTURE=1 \
		xcodebuild test-without-building -xctestrun "$upgrade_run" \
		-destination "platform=iOS Simulator,id=$simulator_id" -destination-timeout 120 \
		-resultBundlePath "$result" -collect-test-diagnostics never \
		-jobs "${SFN_BUILD_JOBS:-2}" -parallel-testing-enabled NO \
		-only-testing:SubwaysForNerdsUITests/SubwaysForNerdsUITests/testInstalledFleetUpgradeKeepsLiveFleetOnly "$@" \
		2>&1 | tee artifacts/native-ui-tests.log
	xcrun xcresulttool get test-results summary --path "$result" | node --input-type=module -e '
		import { readFileSync } from "node:fs";
		const result = JSON.parse(readFileSync(0, "utf8"));
		if (result.passedTests !== 1 || result.failedTests !== 0 || result.skippedTests !== 0) {
			console.error("The seeded upgrade UI test did not run and pass.");
			process.exitCode = 1;
		}
	'
	container=$(xcrun simctl get_app_container "$simulator_id" "$upgrade_bundle" data)
	[[ ! -e "$container/Library/Application Support/SubwaysForNerds/FleetDownload" ]] || {
		echo 'The upgraded app left the seeded fleet snapshot on disk.' >&2
		exit 1
	}
	exit 0
fi
# The map is off by default. TrackMapUITests and the map footer test need it and the track-map
# fixture, so they run through scripts/test-track-map-ios.sh.
xcodebuild test -project ios/SubwaysForNerds.xcodeproj -scheme SubwaysForNerds \
	-destination "platform=iOS Simulator,id=$simulator_id" -destination-timeout 120 \
	-resultBundlePath "$result" -collect-test-diagnostics never \
	-derivedDataPath ios/DerivedData/Simulator -jobs "${SFN_BUILD_JOBS:-2}" -parallel-testing-enabled NO \
	-skip-testing:SubwaysForNerdsUITests/TrackMapUITests \
	-skip-testing:SubwaysForNerdsUITests/AppFooterUITests/testTrackMapShowsTheFooter \
	CODE_SIGNING_ALLOWED=NO "$@" 2>&1 | tee artifacts/native-ui-tests.log
