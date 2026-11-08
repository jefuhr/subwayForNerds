#!/usr/bin/env bash
# Process-death resume for Android fleet pack downloads, on a dedicated emulator.
#
# 1. An instrumentation stage starts a background download from the fixture's slow background
#    port and returns while the archive is still arriving.
# 2. The app process ends mid-transfer: instrumentation teardown stops it, or SIGKILL if it survives.
# 3. The app is opened normally. WorkManager runs the download again from pending.json, and the
#    fixture log must show the archive requested again with a non-zero Range start and a 206.
# 4. While that resumed transfer runs, the process is killed again with SIGKILL (no force-stop).
# 5. The app is opened again, and the fixture log must show a later Range start with a 206.
# 6. The saved fleet must then be the same pack, with no pending record left.
set -euo pipefail

sfn_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$sfn_repo_root/scripts/android-env.sh"
cd "$sfn_repo_root"
sfn_api_port="${SFN_ANDROID_FIXTURE_PORT:-8093}"
sfn_fleet_port="${SFN_ANDROID_FLEET_FIXTURE_PORT:-8095}"
# Slow enough that the kill always lands mid-transfer.
sfn_fleet_archive_ms="${SFN_ANDROID_FLEET_ARCHIVE_MS:-45000}"
sfn_package="nyc.juliet.subwaysfornerds.debug"
sfn_result_dir="artifacts/android/fleet-resume-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$sfn_result_dir"

if ! command -v adb >/dev/null; then
	printf '%s\n' 'Android platform-tools are required. See docs/android.md.' >&2
	exit 1
fi
sfn_device="${SFN_ANDROID_SERIAL:-}"
if [[ "$sfn_device" != emulator-* ]]; then
	printf '%s\n' 'Use a dedicated emulator via SFN_ANDROID_SERIAL. This script kills and resets the app; it never runs on a phone.' >&2
	exit 1
fi
sfn_avd="$(adb -s "$sfn_device" shell getprop ro.boot.qemu.avd_name | tr -d '\r')"
if [[ -z "$sfn_avd" ]]; then
	sfn_avd="$(adb -s "$sfn_device" shell getprop ro.kernel.qemu.avd_name | tr -d '\r')"
fi
sfn_expected_avd="${SFN_ANDROID_DEDICATED_AVD:-}"
if [[ -z "$sfn_expected_avd" ]]; then
	case "$sfn_avd" in
		sfn-android31-native|sfn-android36-native) sfn_expected_avd="$sfn_avd" ;;
		*) printf '%s\n' 'Select a dedicated test AVD with SFN_ANDROID_DEDICATED_AVD.' >&2; exit 1 ;;
	esac
fi
if [[ "$sfn_avd" != "$sfn_expected_avd" ]]; then
	printf 'Selected AVD %s differs from the dedicated test AVD %s.\n' "$sfn_avd" "$sfn_expected_avd" >&2
	exit 1
fi
python3 - "$sfn_api_port" "$sfn_fleet_port" <<'PY'
import socket, sys
for port in sys.argv[1:]:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', int(port)))
PY

sfn_fixture_pid=""
sfn_reversed=""
sfn_cleanup() {
	if [[ -n "$sfn_reversed" ]]; then
		adb -s "$sfn_device" reverse --remove "tcp:$sfn_fleet_port" > /dev/null 2>&1 || true
	fi
	if [[ -n "$sfn_fixture_pid" ]] && kill -0 "$sfn_fixture_pid" 2>/dev/null; then
		kill "$sfn_fixture_pid"
		wait "$sfn_fixture_pid" 2>/dev/null || true
	fi
	adb -s "$sfn_device" logcat -d -v threadtime > "$sfn_result_dir/logcat.txt" 2>/dev/null || true
	adb -s "$sfn_device" pull "/sdcard/Android/data/$sfn_package/files/screenshots" "$sfn_result_dir/device-evidence" > /dev/null 2>&1 || true
}
trap sfn_cleanup EXIT INT TERM

sfn_step() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$sfn_result_dir/steps.log"; }
sfn_fail() { sfn_step "FAIL: $*"; exit 1; }
sfn_app() { adb -s "$sfn_device" shell run-as "$sfn_package" "$@" 2>/dev/null | tr -d '\r'; }

SFN_AUTH_ENABLED=false FIXTURE_PORT="$sfn_api_port" FIXTURE_NJT=1 \
	FIXTURE_BACKGROUND_PORT="$sfn_fleet_port" FIXTURE_BACKGROUND_ARCHIVE_MS="$sfn_fleet_archive_ms" FIXTURE_LOG_RANGES=1 \
	node --import tsx test/fixture-server.ts > "$sfn_result_dir/fixture-server.log" 2>&1 &
sfn_fixture_pid=$!
for sfn_attempt in {1..60}; do
	if curl --silent --fail "http://127.0.0.1:$sfn_fleet_port/subwaysForNerds/api/v1/stations" > /dev/null; then break; fi
	if ! kill -0 "$sfn_fixture_pid" 2>/dev/null; then cat "$sfn_result_dir/fixture-server.log" >&2; exit 1; fi
	sleep 1
done
sfn_fixture_now="$(node --import tsx --input-type=module -e "import { fixtureNow } from './test/fixture-service.ts'; process.stdout.write(String(fixtureNow));")"
adb -s "$sfn_device" reverse "tcp:$sfn_fleet_port" "tcp:$sfn_fleet_port" > /dev/null
sfn_reversed=1
sfn_step "fixture on :$sfn_api_port, fleet background port :$sfn_fleet_port (archive over ${sfn_fleet_archive_ms}ms), device $sfn_device ($sfn_avd)"

ANDROID_SERIAL="$sfn_device" ./android/gradlew -p android --console=plain :app:installDebug :app:installDebugAndroidTest > "$sfn_result_dir/install.log" 2>&1 \
	|| { tail -40 "$sfn_result_dir/install.log" >&2; sfn_fail "install"; }

sfn_step "stage 1: start a background download through instrumentation"
adb -s "$sfn_device" shell am instrument -w -r \
	-e class nyc.juliet.subwaysfornerds.FleetResumeStageTest \
	-e SFN_FLEET_RESUME_STAGE start \
	-e SFN_DEDICATED_AVD "$sfn_expected_avd" \
	-e SFN_API_BASE_URL "http://10.0.2.2:$sfn_api_port/subwaysForNerds/api/v1/" \
	-e SFN_FLEET_API_BASE_URL "http://127.0.0.1:$sfn_fleet_port/subwaysForNerds/api/v1/" \
	-e SFN_TEST_NOW "$sfn_fixture_now" \
	-e SFN_DISABLE_LOCATION true \
	"$sfn_package.test/androidx.test.runner.AndroidJUnitRunner" > "$sfn_result_dir/stage1-instrument.txt" 2>&1 || true
grep -q 'INSTRUMENTATION_CODE: -1' "$sfn_result_dir/stage1-instrument.txt" && grep -q 'OK (1 test)' "$sfn_result_dir/stage1-instrument.txt" \
	&& ! grep -q 'AssumptionViolatedException' "$sfn_result_dir/stage1-instrument.txt" \
	|| { cat "$sfn_result_dir/stage1-instrument.txt" >&2; sfn_fail "stage 1 did not start a download"; }

sfn_pending="$(sfn_app cat no_backup/fleet-v1/pending.json)"
printf '%s\n' "$sfn_pending" > "$sfn_result_dir/pending-before-kill.json"
sfn_pack="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["pack"]["id"])' "$sfn_pending")" || sfn_fail "no pending record after stage 1"
sfn_archive_bytes="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["pack"]["archiveByteLength"])' "$sfn_pending")"

sfn_pid="$(adb -s "$sfn_device" shell pidof "$sfn_package" | tr -d '\r' || true)"
sfn_partial_before="$(sfn_app stat -c %s "no_backup/fleet-v1/$sfn_pack.archive" || echo 0)"
if [[ -n "$sfn_pid" ]]; then
	sfn_step "stage 2: SIGKILL pid $sfn_pid with $sfn_partial_before of $sfn_archive_bytes archive bytes saved"
	adb -s "$sfn_device" shell run-as "$sfn_package" kill -9 "$sfn_pid" || true
	sleep 2
	[[ -z "$(adb -s "$sfn_device" shell pidof "$sfn_package" | tr -d '\r' || true)" ]] || sfn_fail "the app process survived SIGKILL"
else
	sfn_step "stage 2: instrumentation already ended the process with $sfn_partial_before of $sfn_archive_bytes archive bytes saved"
fi
[[ "$sfn_partial_before" -gt 0 && "$sfn_partial_before" -lt "$sfn_archive_bytes" ]] || sfn_fail "the kill did not land mid-transfer ($sfn_partial_before of $sfn_archive_bytes)"
grep -c "artifacts/$sfn_pack" "$sfn_result_dir/fixture-server.log" > /dev/null || sfn_fail "the first archive request is missing from the fixture log"

sfn_resumed_start() {
	# The largest Range start the fixture logged for this pack with a 206, or nothing.
	grep -E "GET [^ ]*/artifacts/$sfn_pack\.jsonl\.gz range=bytes=[1-9][0-9]*- if-range=\"$sfn_pack\" status=206" "$sfn_result_dir/fixture-server.log" \
		| sed -E 's/.*range=bytes=([0-9]+)-.*/\1/' | sort -n | tail -1 || true
}
sfn_open_app() { adb -s "$sfn_device" shell am start -W -n "$sfn_package/nyc.juliet.subwaysfornerds.MainActivity" >> "$sfn_result_dir/relaunch.txt" 2>&1 || true; }

sfn_step "stage 3: open the app normally"
sfn_open_app
sfn_first=""
for sfn_attempt in $(seq 1 120); do
	sfn_first="$(sfn_resumed_start)"
	[[ -n "$sfn_first" ]] && break
	sleep 1
done
[[ -n "$sfn_first" ]] || { grep "artifacts/" "$sfn_result_dir/fixture-server.log" >&2 || true; sfn_fail "no resumed Range request within 120s"; }
sfn_step "resumed after the first death with Range start $sfn_first"

# A second death: SIGKILL while the resumed transfer runs, as the low-memory killer would, without a force-stop.
for sfn_attempt in $(seq 1 60); do
	sfn_partial_mid="$(sfn_app stat -c %s "no_backup/fleet-v1/$sfn_pack.archive" || echo 0)"
	[[ "${sfn_partial_mid:-0}" -gt "$sfn_first" ]] && break
	sleep 1
done
sfn_pid="$(adb -s "$sfn_device" shell pidof "$sfn_package" | tr -d '\r' || true)"
[[ -n "$sfn_pid" ]] || sfn_fail "the app was not running during the resumed transfer"
[[ "${sfn_partial_mid:-0}" -gt "$sfn_first" && "$sfn_partial_mid" -lt "$sfn_archive_bytes" ]] || sfn_fail "no progress to interrupt ($sfn_partial_mid of $sfn_archive_bytes)"
sfn_step "stage 4: SIGKILL pid $sfn_pid with $sfn_partial_mid of $sfn_archive_bytes archive bytes saved"
adb -s "$sfn_device" shell run-as "$sfn_package" kill -9 "$sfn_pid" || true
sleep 2
# The system may start a fresh process for the rescheduled work at once; only the killed pid must be gone.
sfn_after="$(adb -s "$sfn_device" shell pidof "$sfn_package" | tr -d '\r' || true)"
[[ " $sfn_after " != *" $sfn_pid "* ]] || sfn_fail "the app process survived SIGKILL"
sfn_step "pid $sfn_pid is gone (running now: ${sfn_after:-none})"

sfn_step "stage 5: open the app again"
sfn_open_app
sfn_second=""
for sfn_attempt in $(seq 1 180); do
	sfn_second="$(sfn_resumed_start)"
	[[ -n "$sfn_second" && "$sfn_second" -gt "$sfn_first" ]] && break
	sleep 1
done
[[ -n "$sfn_second" && "$sfn_second" -gt "$sfn_first" ]] || { grep "artifacts/" "$sfn_result_dir/fixture-server.log" >&2 || true; sfn_fail "no second resumed Range request after SIGKILL within 180s"; }
sfn_step "resumed after SIGKILL with Range start $sfn_second"

sfn_saved=""
for sfn_attempt in $(seq 1 $(( sfn_fleet_archive_ms / 1000 + 120 ))); do
	sfn_saved="$(sfn_app cat no_backup/fleet-v1/active.json || true)"
	[[ "$sfn_saved" == *"\"id\":\"$sfn_pack\""* ]] && break
	sleep 1
done
printf '%s\n' "$sfn_saved" > "$sfn_result_dir/active-after-resume.json"
[[ "$sfn_saved" == *"\"id\":\"$sfn_pack\""* ]] || sfn_fail "the resumed pack was not saved"
[[ -z "$(sfn_app ls no_backup/fleet-v1/pending.json || true)" ]] || sfn_fail "pending.json is still present after the save"
sfn_step "stage 6: saved fleet is $sfn_pack and pending.json is gone"

grep "artifacts/" "$sfn_result_dir/fixture-server.log" > "$sfn_result_dir/archive-requests.log" || true
sfn_step "PASS: two process deaths mid-download each resumed with a later non-zero Range start ($sfn_first, then $sfn_second)"
printf 'Android fleet resume artifacts: %s\n' "$sfn_result_dir"
