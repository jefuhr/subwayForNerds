#!/usr/bin/env bash
# Checks the Play upload signing rules in android/app/build.gradle.kts without building:
# Gradle's dry run configures the project and plans tasks, which is where the rules apply.
#   - Debug builds never need the upload key.
#   - bundleRelease (the Play upload) fails with a clear message when the key is missing,
#     incomplete, or kept inside the repository.
#   - With a complete key outside the repository, bundleRelease is planned normally.
# Pass --build to also build and verify a signed bundle with a throwaway key (slow).
#
# The script only writes inside two directories it creates for itself with mktemp, one
# outside the repository and one under android/ for the in-repository keystore case, and
# removes only those. It never writes to, or deletes, a path that existed before it ran.
set -euo pipefail

sfn_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$sfn_repo_root/scripts/android-env.sh"
cd "$sfn_repo_root"

build=false
case "${1:-}" in
	'') ;;
	--build) build=true ;;
	*) printf 'usage: %s [--build]\n' "$0" >&2; exit 2 ;;
esac
bundle=android/app/build/outputs/bundle/release/app-release.aab
if $build && [[ -e $bundle ]]; then
	printf 'Refusing --build: %s already exists and could be a real upload. Move it away first.\n' "$bundle" >&2
	exit 2
fi

work=''
inside=''
cleanup() {
	if [[ -n $work ]]; then
		./android/gradlew -p android --gradle-user-home "$work/gradle-home" --stop > /dev/null 2>&1 || true
		# The stopped daemon can still be closing files in its Gradle home for a moment.
		for _ in 1 2 3 4 5; do rm -rf "$work" 2>/dev/null && break; sleep 1; done
	fi
	if [[ -n $inside ]]; then rm -rf "$inside"; fi
	if $build && [[ -n ${built:-} ]]; then rm -f "$bundle"; fi
}
work="$(mktemp -d "${TMPDIR:-/tmp}/sfn-release-signing.XXXXXX")"
trap cleanup EXIT
# The in-repository case needs a keystore under the repository root; this directory is new.
inside="$(mktemp -d "$sfn_repo_root/android/.release-signing-test.XXXXXX")"
failures=0

unset SFN_UPLOAD_STORE_FILE SFN_UPLOAD_STORE_PASSWORD SFN_UPLOAD_KEY_ALIAS SFN_UPLOAD_KEY_PASSWORD
# An empty Gradle user home keeps the developer's own ~/.gradle/gradle.properties out of the
# cases. The wrapper's Gradle download and cached dependencies are shared with the real home.
real_gradle_home="${GRADLE_USER_HOME:-$HOME/.gradle}"
mkdir "$work/gradle-home"
[[ -d $real_gradle_home/wrapper ]] && ln -s "$real_gradle_home/wrapper" "$work/gradle-home/wrapper"

# Only these isolated runs read the real cache read-only, so no daemon in the real Gradle home
# ever opens it in two lock modes.
isolated=(env "GRADLE_RO_DEP_CACHE=$real_gradle_home/caches" ./android/gradlew -p android --console=plain --gradle-user-home "$work/gradle-home")
gradle() { "${isolated[@]}" "$@"; }

expect() {
	local name=$1 want=$2 pattern=$3; shift 3
	local status=0
	"$@" > "$work/out.log" 2>&1 || status=$?
	if [[ $want == pass && $status -ne 0 ]] || [[ $want == fail && $status -eq 0 ]] || ! grep -Eq "$pattern" "$work/out.log"; then
		printf 'FAIL %s (exit %s)\n' "$name" "$status"
		grep -E -A3 'signing|SFN_UPLOAD|keystore|What went wrong|BUILD' "$work/out.log" | head -30 | sed 's/^/    /'
		failures=$((failures + 1))
	else
		printf 'ok   %s\n' "$name"
	fi
}

# keytool writes PKCS12 keystores, where the key password is always the store password.
keytool -genkeypair -keystore "$work/upload.jks" -storepass test-store-pass \
	-alias upload -keyalg RSA -keysize 2048 -validity 2 -dname 'CN=Signing Test' > /dev/null 2>&1
cp "$work/upload.jks" "$inside/upload.jks"

expect 'debug builds need no upload key' pass 'BUILD SUCCESSFUL' gradle :app:assembleDebug --dry-run
expect 'bundleRelease without a key names the settings to set' fail 'SFN_UPLOAD_STORE_FILE.*SFN_UPLOAD_STORE_PASSWORD.*SFN_UPLOAD_KEY_ALIAS.*SFN_UPLOAD_KEY_PASSWORD' gradle :app:bundleRelease --dry-run
expect 'an incomplete key names what is missing' fail 'missing SFN_UPLOAD_KEY_ALIAS, SFN_UPLOAD_KEY_PASSWORD' \
	env SFN_UPLOAD_STORE_FILE="$work/upload.jks" SFN_UPLOAD_STORE_PASSWORD=test-store-pass "${isolated[@]}" :app:bundleRelease --dry-run
export SFN_UPLOAD_STORE_PASSWORD=test-store-pass SFN_UPLOAD_KEY_ALIAS=upload SFN_UPLOAD_KEY_PASSWORD=test-store-pass
expect 'a missing keystore file is reported' fail 'upload keystore .*does not exist' \
	env SFN_UPLOAD_STORE_FILE="$work/missing.jks" "${isolated[@]}" :app:bundleRelease --dry-run
expect 'a keystore inside the repository is refused' fail 'outside the repository' \
	env SFN_UPLOAD_STORE_FILE="$inside/upload.jks" "${isolated[@]}" :app:bundleRelease --dry-run
printf 'SFN_UPLOAD_STORE_FILE=%s\n' "$work/upload.jks" > "$work/gradle-home/gradle.properties"
expect 'gradle.properties in the Gradle user home supplies the key' pass ':app:signReleaseBundle SKIPPED' gradle :app:bundleRelease --dry-run
rm "$work/gradle-home/gradle.properties"
export SFN_UPLOAD_STORE_FILE="$work/upload.jks"
expect 'environment variables supply the key' pass ':app:signReleaseBundle SKIPPED' gradle :app:bundleRelease --dry-run

if $build; then
	# The real Gradle home keeps dependency transforms warm; the environment still wins over it.
	# A one-off daemon keeps this build's environment out of daemons other builds reuse.
	built=yes
	expect 'bundleRelease builds a bundle signed by the upload key' pass 'BUILD SUCCESSFUL' ./android/gradlew -p android --console=plain --no-daemon :app:bundleRelease
	if keytool -printcert -jarfile "$bundle" 2>/dev/null | grep -q 'CN=Signing Test'; then
		printf 'ok   %s is signed by the test upload key (removed afterwards)\n' "$bundle"
	else
		printf 'FAIL %s is not signed by the test upload key\n' "$bundle"; failures=$((failures + 1))
	fi
fi

if [[ $failures -ne 0 ]]; then printf '%s release signing check(s) failed\n' "$failures"; exit 1; fi
printf 'release signing checks passed\n'
