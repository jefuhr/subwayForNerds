# Native Android Development

The Android app is an independent Kotlin and Jetpack Compose client alongside the website and SwiftUI app. It uses the existing normalized transit API. The minimum OS is Android 12 (API 31); the project compiles against API 37.0 and targets API 37.

## Build

Use JDK 17, Android SDK platform 37.0, Build Tools 36.0.0, and platform-tools. The checked-in Gradle wrapper pins its distribution and SHA-256. Dependencies are pinned in the module build files.

On this Mac, `scripts/android-env.sh` selects the task's user-local JDK and SDK when no explicit environment override exists:

```sh
source scripts/android-env.sh
npm run test:android
```

On another machine, set `JAVA_HOME` and `ANDROID_HOME` to your installed toolchains. Install the required SDK packages with your SDK manager:

```sh
sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;36.0.0"
```

The debug APK is `android/app/build/outputs/apk/debug/app-debug.apk`, with application ID `nyc.juliet.subwaysfornerds.debug`. The release application ID is `nyc.juliet.subwaysfornerds`; release signing and Google Play distribution are separate owner-controlled steps. Never commit signing keys or local SDK configuration.

For scrolling measurements and everyday phone use, build the optimized variant:

```sh
source scripts/android-env.sh
./android/gradlew -p android :app:assembleOptimized
bash scripts/install-android.sh android/app/build/outputs/apk/optimized/app-optimized.apk
```

The optimized APK is nondebuggable, enables R8 and resource shrinking, and uses release library variants. It retains the debug application ID and the existing local debug signing key so it can update a debug installation in place without clearing saved data. Use the same signing key that signed the installed APK; a different machine's debug key cannot replace it. Production release signing is unchanged.

`BuildConfig.DEBUG` is `false` in optimized builds, so debug-only fixture intents, endpoint overrides, and simulated-outage controls are disabled. Ordinary debug builds remain available for development and instrumentation. The default `npm run test:android` validation builds debug, release, and optimized APKs. Measure scrolling on the optimized APK and distinguish build-configuration effects from individual source changes; see the [Android performance guidance](https://developer.android.com/develop/ui/compose/performance).

Open `android/` in Android Studio if desired. Android Studio is optional for command-line builds and was not part of the required setup.

## Architecture and Data

- `transit-core` owns Kotlin HTTP contracts, ETags, transit/display rules, portable settings, and account logic.
- `app` owns Compose navigation, local storage adapters, location, lifecycle, settings, and Glance widgets.

The production API is `https://subwaysfornerds.juliet.nyc/api/v1/`. The known legacy `https://juliet.nyc/subwaysForNerds/api/v1/` alias is normalized to this origin; unrelated development endpoints remain separate. Source timestamps, arrival times, fetch success, and vehicle positions remain distinct. Times display in `America/New_York`. Cached predictions and car reports retain their provenance; offline history never establishes a current assignment.

The native app covers stations and favorite paging, MTA/SIR/PATH/NJT boards, train details and connections, service changes, station context, fleet history, combined stations, line visibility, and all ten themes. On wide windows, list/detail layouts adapt to the available space.

Settings transfer through the same validated `.nerds` v4 format as web and iOS, including v1–v3 migrations. Imports show a replacement preview before changing saved preferences. Location, credentials, cached transit data, and active rides remain device-local.

Offline cache quotas and retention protect manually saved trips and the active ride. The Fleet tab requires a connection to search and load car and consist details. Upgrading removes fleet packs and partial downloads from this device. Automatic board and trip saving, manually saved trips, active rides, widgets, favorites, and settings continue to work.

## Local Track Map Resources

The Map tab is a delayed feature, off by default and left out of the 0.8.0 store
release. Builds show it only with `-Psfn.trackMap=true`, which
`scripts/test-track-map-android.sh` passes; without it the tab is hidden and the
build leaves any prepared `track-map` assets out of the APK.

Prepare the matching PDF and topology before building the native Map tab:

```sh
node scripts/prepare-track-map.mjs --pdf /path/to/NYC_full_trackmap.pdf
```

The command verifies the source PDF hash and writes ignored resources under
`android/app/src/main/assets/track-map/` and the iOS resource directory. Android
renders visible PDF tiles and draws train markers in the same PDF coordinates.
The source artwork is by vanshnookenraggen. Written consent remains required
before distributing builds containing the PDF; local development resources are
not included in Git. Missing or mismatched resources disable the map while the
other app screens remain available.

The versioned snapshot endpoint uses cached subway feeds. Track certainty and
position certainty are separate; missing evidence does not establish a precise
rail position. Stale/offline observations freeze and then expire according to
the original evidence time. Inspect the topology's `coverage` before treating
any corridor or operating move as mapped.

Run the focused recorded-HTTP map suite on an explicitly selected disposable AVD:

```sh
SFN_ANDROID_SERIAL=emulator-5554 SFN_ANDROID_DEDICATED_AVD=your-test-avd \
  bash scripts/test-track-map-android.sh
```

The runner defaults to local port 8194 and selects the `@RequiresTrackMapFixture`
cases in `TrackMapE2ETest`, `TrackMapSlowZoneFlowTest`, and `AppFooterTest`, which
`npm run test:android:e2e` leaves out. It retains instrumentation reports,
screenshots, and logs under `artifacts/android/`.
It uses test-only request counters and outage controls; it never contacts production.

## Widgets and Permissions

Add the subway widget from the launcher's widget picker after opening the app and saving a favorite. Widgets resize, preserve both directions, support themes and filters, and open the displayed station or saved ride.

Widgets show predicted arrival clock times and source timestamps between refreshes. Imported countdown preferences remain preserved for other clients. Manual refresh and foreground changes can request immediate updates; periodic WorkManager updates use at least 15 minutes, and Android may delay them for power management.

Foreground location supports nearby and closest-station selection. Optional background widget location starts disabled and requires a separate user opt-in and permission. Manual search and a usable saved station remain available when permission is denied or location is unavailable. Coordinates stay on the device.

Lock-screen widget availability depends on the phone and manufacturer. Widget links require normal device authentication before opening the app.

## Optional Accounts

Accounts are optional; offline settings and file transfer work without them. The app checks server configuration and reports account unavailability when authentication is disabled.

Android opens Apple or Google authentication in a system browser through Custom Tabs. The callback `nyc.juliet.subwaysfornerds://auth/android` contains a short-lived, one-use handoff protected by app PKCE, never a session or provider token. Web and iOS authentication retain their existing contracts. Sessions use Android Keystore protection. Sync retains revision checks, pending local edits, explicit initial choices, and user-resolved conflicts.

Live provider acceptance requires real server/provider configuration. Mock and fixture results do not establish live login success.

## Repeatable Verification

```sh
npm run test:android -- :app:assembleDebugAndroidTest
SFN_ANDROID_SERIAL=emulator-5554 npm run test:android:e2e
```

The PR command runs the app and transit-core tests, lint, APK builds, packaged constructor checks, and instrumentation compilation. The E2E runner selects only a dedicated test AVD and supplies the local fixture endpoint and clock. Set `SFN_ANDROID_DEDICATED_AVD` to the exact name if it differs from `sfn-android31-native` or `sfn-android36-native`. The regular suite covers retirement and the compatibility worker. Run the track-map fixture tests using the separate command above.

Retain logs, HTML/XML reports, screenshots, and APK hashes for UI test runs. Test launch overrides require an in-process instrumentation gate in debug builds and are always ignored by release and optimized builds. Ordinary external intents cannot reset app data or select a fixture endpoint.

To install the development APK on an authorized phone without uninstalling or clearing data:

```sh
bash scripts/install-android.sh
```

With multiple connected devices, set `SFN_ANDROID_SERIAL` explicitly. The installer checks the package and OS, updates in place, launches the app, and saves a receipt. A receipt establishes installation and launch, not completed acceptance.

Physical acceptance includes location allowance/denial, keyboard/search, background/resume, favorite/theme/filter persistence, airplane-mode relaunch, saved rides, widget placement/resizing/manual refresh, and station/ride links. Record the handset model, Android version, actual results, and unresolved limits in `docs/android-validation.md`.
