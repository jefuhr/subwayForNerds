# Store readiness: App Store and Google Play

Audit for the first Subway Nerds submissions (version 0.8.0, build 1). Guideline and policy text
was retrieved on **November 7, 2026** from the sources below. Line references point at this
repository at the time of the audit. Re-check anything marked **Open** before each submission.

Status: **Ready** means the code and documents meet the requirement. **Open** means work remains,
usually in App Store Connect or Play Console. **Risk** means a reviewer could reasonably object.

## Sources (retrieved 2026-11-07)

| Topic | URL |
|---|---|
| App Store Review Guidelines | https://developer.apple.com/app-store/review/guidelines/ |
| Required-reason APIs | https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api |
| Required-reason API categories and reason codes | https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype |
| App privacy details (nutrition label) | https://developer.apple.com/app-store/app-privacy-details/ |
| Encryption export compliance | https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations |
| Screenshot specifications | https://developer.apple.com/help/app-store-connect/reference/screenshot-specifications |
| Play target API level | https://support.google.com/googleplay/android-developer/answer/11926878 |
| Play background location | https://support.google.com/googleplay/android-developer/answer/9799150 |
| Play foreground service types | https://support.google.com/googleplay/android-developer/answer/13392821 |
| Play account deletion | https://support.google.com/googleplay/android-developer/answer/13327111 |
| Play Data safety | https://support.google.com/googleplay/android-developer/answer/10787469 |
| Play testing for new personal accounts | https://support.google.com/googleplay/android-developer/answer/14151465 |
| Play advance notice (third-party IP proof) | https://support.google.com/googleplay/android-developer/answer/6320428 |
| Play government information requirements | https://support.google.com/googleplay/android-developer/answer/9514050 |
| Play sign-in details for review | https://support.google.com/googleplay/android-developer/answer/15748846 |
| Play minimum-scope location and the location button | https://support.google.com/googleplay/android-developer/answer/17033915 |

## App Store Review Guidelines

| Guideline | What it asks (quoted or summarized) | Status | Evidence and action |
|---|---|---|---|
| 1.1–1.4 safety | No objectionable content or physical-harm features. | Ready | Transit information only. Location is used for nearby stations (`ios/Config/Info.plist:45-46`). |
| 1.2 user-generated content | Moderation for content shared between users. | Ready (n/a) | Synced settings are private to each account. Nothing is shared between users. |
| 1.5 developer information | The app and its Support URL must give an easy way to contact you. | **Open** | Settings links to juliet.nyc and the web app (`ios/SubwaysForNerds/Views/SettingsView.swift:103`). Make sure the Support URL page shows a contact method. |
| 1.6 data security | Protect user data. | Ready | HTTPS only. Session tokens are stored on device and hashed on the server, and provider grants are encrypted (`public/privacy.html`, Optional accounts). |
| 2.1 completeness | “include demo account info (and turn on your back-end service!) if your app includes a login.” | **Open (gate)** | Departure boards, train details and settings work signed out, but sync, Apple/Google linking and account deletion need an account, and optional login is no exemption: reviewers must be able to reach every account feature. Provide a working review account in App Store Connect → App Review Information → Sign-in information (see “Review access” below), or a demo arrangement Apple accepts in advance. Don’t add a production authentication bypass for review. **Google sign-in is unconfigured:** `ios/Config/App.xcconfig:15` sets `SFN_GOOGLE_REVERSED_CLIENT_ID = com.googleusercontent.apps.unconfigured`, which `Info.plist:18` uses as the callback URL scheme. The Google button (`AccountSettingsView.swift:57`) fails in review unless `Local.xcconfig` sets the real client ID for the archive build (`docs/accounts.md`). The production backend must be up during review. |
| 2.1 completeness (Map tab) | No placeholder content. | Ready | The track map is held back from 0.8.0 as a delayed feature. Store builds hide the Map tab and leave out any locally prepared artwork (`SFN_TRACK_MAP_ENABLED` in `ios/Config/App.xcconfig`, `sfn.trackMap` in `android/app/build.gradle.kts`). `DeferredTrackMapTest` and `AppFooterUITests/testDefaultBuildsLeaveOutTheMapTab` check that default builds show no Map tab. Shipping it later needs the artwork author’s written consent (`docs/ios.md`, `docs/android.md`). |
| 2.3.1 accurate metadata | “All new features … must be described with specificity in the Notes for Review.” | **Open** | Use the review notes below. |
| 2.3.3 screenshots | Screenshots must show the app in use, not just a splash or login screen. | **Open** | `TARGETED_DEVICE_FAMILY = 1,2` (`ios/Config/App.xcconfig:8`), so iPad screenshots are required: “At least one screenshot for iPad 13-inch display” (2064×2752 or 2048×2732). iPhone needs at least one screenshot for the medium Dynamic Island display (1206×2622 or 1179×2556). |
| 2.3.7 names and keywords | “Choose a unique app name … don’t try to pack any of your metadata with trademarked terms … App names must be limited to 30 characters.” | Ready | “Subway Nerds” is 12 characters. Keep “MTA”, “NYC Ferry” and other marks out of keyword stuffing. The MTA line belongs in the description as a licensing statement. |
| 2.5.4 background services | “Multitasking apps may only use background services for their intended purposes …” | **Open** | The base commit declares no `UIBackgroundModes`. Fleet-pack downloads move to a background `URLSession` (workstream C), which needs no background mode. Re-check `Info.plist` after integration. Any `fetch` or `processing` mode added there must be justified in the notes. |
| 4.8 login services | Apps offering Google Sign-In must also offer an equivalent privacy-focused login. | Ready | Sign in with Apple is offered next to Google (`AccountSettingsView.swift:55-57`, `AccountModel.swift:241`). |
| 5.1.1(i) privacy policy | Policy linked in App Store Connect and in the app. | Ready | In-app link `AccountSettingsView.swift:65`. Policy: `public/privacy.html`, served at https://juliet.nyc/subwaysForNerds/privacy.html. |
| 5.1.1(v) account deletion | “If your app supports account creation, you must also offer account deletion within the app.” | Ready | Delete account is in `AccountSettingsView.swift:53`. The server revokes Apple and Google grants and retries revocation (`server/auth-providers.ts:30-35`). |
| 5.1.2 data use and sharing | “you may not use, transmit, or share someone’s personal data without first obtaining their permission.” | Ready | No sharing, no ads, no tracking. See the privacy label draft below. |
| 5.1.5 location | Use location only when it is directly relevant to the app. | Ready | Location finds nearby stations and stays on the device (`Info.plist:45-46`, privacy page “Settings and location”). |
| 5.2.1 intellectual property | “Don’t use protected third-party material such as trademarks … without permission … Apps should be submitted by the person or legal entity that owns or has licensed the intellectual property.” | **Open** | The Hello Kitty icon and art are replaced with original art (`design/icon/build.mjs`), and the Sanrio, Microsoft and Burger King theme names are renamed (`src/themes.ts`, `ios/WidgetShared/AppTheme.swift`, `.../ui/theme/AppTheme.kt`). **Attach the MTA license** in App Review Information. Confirm that it covers the MTA name, the route bullets (`ios/WidgetShared/RouteBullet.swift`) and the Helium feed (`docs/api-access.md:8-23`). The “NYC Ferry” theme name stays by owner decision; NYC Ferry is an NYCEDC brand outside the MTA license, so it is a small residual risk. The track-map artwork isn’t in 0.8.0 store builds (see 2.1). |
| 5.2.2 third-party services | “ensure that you are specifically permitted to do so under the service’s terms of use. Authorization must be provided upon request.” | **Open** | MTA feeds are covered by the license. Keep the NJ TRANSIT developer agreement and the PATH data terms on file (`docs/api-access.md`, `docs/njt.md`). |
| 5.2.5 Apple products | Don’t look confusingly similar to Apple products. | Ready | Original icon and UI. |

### Privacy manifests

Apple: “For each executable or dynamic library in an app that uses a required reason API, the bundle
that includes the executable or dynamic library needs to include a privacy manifest file that
reports the API.” The app and the widget extension are separate executables.

| Bundle | Category | Reason | Call sites |
|---|---|---|---|
| App `ios/SubwaysForNerds/PrivacyInfo.xcprivacy` | Disk space | `E174.1` checks for enough space before writing files | `ios/FleetOffline/Sources/FleetOffline/SnapshotFiles.swift:73-75` (`systemFreeSize` before a fleet download) |
| | Disk space | `85F4.1` displays disk space to the user | `ios/SubwaysForNerds/App/StorageVolume.swift` (app target only) reads the volume; shown as “Available on device” in `SystemStatusView.swift:52` |
| | File timestamp | `C617.1` metadata of files in the app or App Group container | `ios/TransitCore/Sources/TransitCore/OfflineTransitStore.swift:298,310,488,563` |
| | System boot time | `35F9.1` elapsed time between in-app events | `ios/SubwaysForNerds/Views/TrackMapCanvas.swift:300` (`systemUptime` throttles accessibility updates) |
| Widget `ios/SubwayWidgets/PrivacyInfo.xcprivacy` (new) | File timestamp | `C617.1` | Shared offline cache in the App Group container (TransitCore) |

The widget declares no disk-space reason because it has no disk-space code. The volume lookup used
to live in TransitCore (`StorageMeasure.volume(containing:)`), and since the widget links TransitCore
statically, its executable carried `NSURLVolumeAvailableCapacityKey` and related symbols it never
called. The lookup now lives in the app target (`ios/SubwaysForNerds/App/StorageVolume.swift`);
TransitCore keeps only the pure choice between important-usage and plain free space
(`SystemStatus.swift`, tested in `SystemStatusTests`). A release build’s `nm -u` scan shows the
disk-space symbols in the app executable only
(`artifacts/store-compliance-ip/review-fixes/required-reason-symbols.txt`).

- `0A2A.1` is for third-party SDK wrappers only (“This reason may only be declared by third-party SDKs”), so the app doesn’t declare it.
- Neither executable uses `UserDefaults` in first-party code. The app binary references `NSUserDefaults` through Google Sign-In, GTMSessionFetcher and GoogleUtilities, which ship their own manifests (`CA92.1`, `1C8F.1`, `C56D.1`). If App Store Connect still emails ITMS-91053 for user defaults, add `CA92.1` to the app manifest.
- Local Swift packages (TransitCore, FleetOffline) are first-party code linked into each executable, so the target manifests cover them. They need no manifest of their own.
- Third-party SDK manifests found in the resolved packages: GoogleSignIn 10.0.0, AppAuth 3.0.0, GTMAppAuth 6.0.0, GTMSessionFetcher 5.3.1, GoogleUtilities 8.1.4, Promises 2.4.1. AppCheckCore 11.3.2 ships none, and it is not on Apple’s list of SDKs that require one.
- `test/privacy-manifests.test.ts` fails when Swift code starts using a required-reason API that its target’s manifest doesn’t declare.

### Export compliance

Apple: “Set the value to `NO` if your app—including any third-party libraries it links against—doesn’t
use encryption, or if it only uses forms of encryption that are exempt … Typically, the use of
encryption that’s built into the operating system—for example, when your app makes HTTPS
connections …—is exempt.”

The app uses HTTPS through the OS, the Keychain, and SHA-256 hashing (`CryptoKit` in
`SnapshotFiles.swift:104`, `OfflineTransitStore.swift:421`, `Widgets.swift:428`). It has no
proprietary encryption, so `ITSAppUsesNonExemptEncryption = NO` is appropriate. The coordinator adds
that key to `ios/Config/Info.plist`. The Android app encrypts its session token with the
platform AndroidKeyStore (AES-GCM, `AndroidSessionStore.kt:19`), which is also OS-provided.
Apple notes that exempt apps may still owe a year-end self-classification report; confirm with
counsel whether it applies.

### App Store privacy label (draft)

Apple: “Collect” means “transmitting data off the device in a way that allows you and/or your
third-party partners to access it for a period longer than what is necessary to service the
transmitted request in real time,” and third-party partners include “third-party SDKs.”

Tracking: **No.** Data used to track you: none.

**Our own collection** (the app manifest’s `NSPrivacyCollectedDataTypes`, all optional, only when someone signs in). This is not the whole label; the draft below adds the SDK’s collection.

| Category | Type | Purpose | Source |
|---|---|---|---|
| Contact Info | Email Address | App Functionality | Apple or Google sign-in (`NSPrivacyCollectedDataTypeEmailAddress`) |
| Identifiers | User ID | App Functionality | Provider identifier and account ID (`NSPrivacyCollectedDataTypeUserID`) |
| User Content | Other User Content | App Functionality | Synced settings (`NSPrivacyCollectedDataTypeOtherUserContent`) |

**Required: reconcile the Google Sign-In SDK’s collection.** Apple’s label covers “the practices of
third-party partners whose code you integrate,” and every collected type must be declared unless it
meets all of the optional-disclosure criteria, which these don’t (they include Analytics purposes).
The iOS app links GoogleSignIn 10.0.0 (exact version in `project.pbxproj:495`), whose
`PrivacyInfo.xcprivacy` declares, all linked to the user and none used for tracking:

| SDK-declared type | Purposes |
|---|---|
| Name | App Functionality |
| Email Address | App Functionality |
| Phone Number | App Functionality |
| Coarse Location | App Functionality |
| User ID | App Functionality, Analytics |
| Other Data Types | App Functionality, Analytics |
| Device ID | Analytics |
| Other Usage Data | Analytics |

How to produce the evidence before filling the label:

1. In Xcode, choose Product → Archive with the store configuration (Google client ID set).
2. In the Organizer, select the archive, Control-click it, and choose Generate Privacy Report.
3. Save the PDF with the submission records. It merges the app, widget and every SDK manifest; each
   type in it must appear in the label below unless it is shown not to apply to the shipped build.
4. If Google sign-in is hidden in store builds, the SDK still ships linked. Keep its types declared
   unless the SDK is removed from the archive, and note the reasoning.

**Label draft including the SDK** (all linked to the user, none used for tracking):

| Category | Type | Purposes | Collected by |
|---|---|---|---|
| Contact Info | Name | App Functionality | Google Sign-In SDK |
| Contact Info | Email Address | App Functionality | Subway Nerds (account) and Google Sign-In SDK |
| Contact Info | Phone Number | App Functionality | Google Sign-In SDK |
| Location | Coarse Location | App Functionality | Google Sign-In SDK |
| Identifiers | User ID | App Functionality, Analytics | Subway Nerds (account; App Functionality) and Google Sign-In SDK |
| Identifiers | Device ID | Analytics | Google Sign-In SDK |
| Usage Data | Other Usage Data | Analytics | Google Sign-In SDK |
| User Content | Other User Content | App Functionality | Subway Nerds (synced settings) |
| Other Data | Other Data Types | App Functionality, Analytics | Google Sign-In SDK |

Don’t assume an optional SDK feature collects every type it lists, and don’t drop a type without
evidence either. If Google documents that a type doesn’t apply to this
configuration, record that evidence before removing the row. `public/privacy.html` names the SDK’s
collection in “Optional accounts” and limits the no-analytics statement to our own code.

Not collected by our own code: precise or coarse location (coordinates stay on the device; boards are
requested by station ID), usage data (only the website sends usage events), diagnostics, contacts,
health, purchases.

### Review access

Both stores need working sign-in details for the account features. Use dedicated review accounts,
never a real user’s, and keep them valid for the whole review.

- **Google:** a dedicated Google account with a password, added as a test user while the OAuth consent
  screen is in testing (or after publishing it). Google Play asks for “reusable login credentials” that
  work without one-time codes, so turn off 2-step verification for that account or explain the method
  Google accepts in “Any other instructions.” Enter it in App Store Connect (Sign-in information) and in
  Play Console (App content → App access).
- **Apple:** Sign in with Apple needs an Apple Account with two-factor authentication on a trusted
  device, so a shared password won’t work. Tell App Review to use their own Apple ID
  with “Continue with Apple,” which creates a fresh account, and give the Google account above as the
  credentialed path.
- **Steps to include:** sign in from Settings → Account and sync; change a favorite and press Sync
  now; sign in to https://juliet.nyc/subwaysForNerds/?account with the same login to see it synced;
  link the other provider; delete the account from Settings → Account and sync → Delete account.

## Google Play policies

| Policy | Requirement | Status | Evidence and action |
|---|---|---|---|
| Target API level | “New apps and app updates must target Android 16 (API level 36) or higher” (deadline August 31, 2026). | Ready | `targetSdk = 37` (`android/app/build.gradle.kts:43`). |
| App signing | Upload an app bundle signed with your upload key. | Ready (code) / **Open** (key) | `android/app/build.gradle.kts` reads `SFN_UPLOAD_STORE_FILE`, `SFN_UPLOAD_STORE_PASSWORD`, `SFN_UPLOAD_KEY_ALIAS` and `SFN_UPLOAD_KEY_PASSWORD` from environment variables or `~/.gradle/gradle.properties`. `bundleRelease` stops with a message naming the missing values, and refuses a keystore inside the repository or values in `android/gradle.properties`. Debug and optimized builds are unaffected. `assembleRelease` still builds an unsigned APK so `npm run test:android` works without the key. Checks: `bash scripts/test-android-release-signing.sh` (add `--build` to build and verify a signed bundle with a throwaway key). The script writes only inside two `mktemp` directories it creates (one under `android/` for the in-repository case) and removes only those. `--build` refuses to run if `app-release.aab` already exists, so it can’t replace a real upload. Create the upload key and enroll in Play App Signing. |
| R8 for release | Not a policy requirement. | Left off | Release keeps `isMinifyEnabled = false` (`build.gradle.kts:60`). The optimized variant is the R8 build. Its only automated checks are `assembleOptimized` and `scripts/check-android-apk.sh`, which guards two reflective constructors. Instrumentation runs against debug, and R8 has stripped reflective entry points before (`docs/android-validation.md:101-103`). Enable R8 for release only after the instrumentation suite passes on an R8 build, including the new fleet download worker. |
| Data safety | Declare data collected (“transmitting data from your app off a user’s device”) and shared. | **Open** | Draft below. |
| App access (sign-in details) | If parts of the app need a login, reviewers need reusable credentials that work without one-time codes. | **Open (gate)** | Sync, provider linking and deletion need an account. Enter the dedicated Google review account and steps in Play Console → App content → App access (see “Review access”). |
| Precise location (minimum scope) | Declaration opens November 2026; compliance is mandatory **January 27, 2027** (30-day self-extensions in Play Console). Apps targeting Android 17 (API 37) and higher must use the location button as “the required minimum scope method for obtaining precise location” for one-time uses such as nearby search, and must explain why `ACCESS_COARSE_LOCATION` or the button isn’t enough for ongoing `ACCESS_FINE_LOCATION`. | **Open (gate)** | `targetSdk = 37`, so the rule applies. The app requests coarse and fine together (`ui/ActivityBridge.kt:98`) for three purposes (`ui/AppModel.kt:1381-1420`). (1) “Stations near me” (`board/StationPickerScreen.kt:117`) is a one-time nearby search, so it should move to the location button by January 27, 2027. (2) Opening the closest favorite on each visit and the station-selection radius modes run on every launch; precise location is needed because neighboring stations are a few hundred meters apart and approximate location (an area of roughly 3 km² or more) can’t tell them apart. Declare this as ongoing precise use for a major feature. (3) The nearest-station widget uses background location, which the button doesn’t cover; it keeps the separate background-location declaration. Approximate-only grants already work (`location/LocationController.kt:21`). |
| Background location | Permissions declaration, a video, an in-app prominent disclosure, and a privacy policy. “Background location may only be used when it provides a significant benefit to users.” | **Open** / **Risk** | Permission at `AndroidManifest.xml:7`. The disclosure dialog (`ui/ActivityBridge.kt:113-114`) now names location, says it is used “even when the app is closed or not in use,” states the nearest-station widget purpose and that location stays on the device, and appears before the runtime prompt (`test/play-disclosures.test.ts`). The flow starts from Settings (`ui/settings/SettingsScreen.kt:147`); Play says the disclosure “Must be displayed in the normal usage of the app and not require the user to navigate into a menu or settings.” It is shown in-flow before the prompt, but the Settings-only entry point remains a review risk. Consider also offering the step from the widget’s “saved station” message. |
| Foreground service types | For each type: description, impact if interrupted, video, and a use case from a list. | **Open** | Fleet downloads run in a `dataSync` foreground service (workstream B). Use case “Network transfer: Upload or download.” Google notes it recommends user-initiated data transfer jobs for explicit user transfers. Draft below. |
| Account deletion | In-app deletion plus “a web link resource where users can request app account deletion.” | Ready | In-app: `ui/settings/AccountAndImport.kt:252`. Web: https://juliet.nyc/subwaysForNerds/privacy.html#delete-account, which links to the website’s Settings (`./?account`), where a signed-in user can delete the account (`src/SettingsPanel.tsx:55`). Retention is disclosed in the privacy page. |
| Families and ads | Target audience and ads declarations. | **Open** | No ads, no ad SDKs. Choose a 13+ target audience. The app is not designed for children (privacy page “Children”). Answer “Contains ads: No.” |
| Content rating | IARC questionnaire. | **Open** | No violence, gambling or user interaction. Expect an Everyone or 3+ rating. |
| Third-party IP | Written proof of permission to use third-party IP goes to the App Review team through the advance notice form. | **Open** | Send the MTA license (and track-map consent, if bundled) through the advance notice form before the first production release. The listing’s “Officially licensed by the Metropolitan Transportation Authority.” is a claim of authorization from a public agency, and Play checks government-affiliation claims (answer/9514050). Have the license ready for any review query. |
| Testing for new personal accounts | “Developers with personal accounts created after November 13, 2023, must run a closed test” with “a minimum of 12 testers who have been opted in continuously for at least 14 days.” | **Open** | Applies only to a personal account created after that date. Plan two weeks of closed testing before production access. |

### Play Data safety form (draft)

Collected data is optional (accounts are optional) and encrypted in transit. Users can request
deletion in the app and on the web.

| Data type | Collected | Shared | Purpose | Optional |
|---|---|---|---|---|
| Personal info → Email address | Yes, when signed in | No | Account management, App functionality | Yes |
| Personal info → User IDs | Yes, when signed in | No | Account management, App functionality | Yes |
| App activity → Other user-generated content (synced settings) | Yes, when signed in | No | App functionality | Yes |
| Location (approximate or precise) | **No.** Used only on the device, including background location for widgets | No | — | — |
| App activity → App interactions | No. The Android app sends no analytics; only the website does. | No | — | — |

The Android app signs in with Google and Apple through the browser and the juliet.nyc server, with
no Google SDK (`android/app/build.gradle.kts` dependencies), so no SDK disclosure applies on Android.
Sign-in providers act for the user at the user’s request.

### Background location declaration (draft)

**Feature:** Nearest-station departure widget.

**Description:** Subway Nerds home-screen widgets show live subway departures for the station
nearest to you. Widgets refresh on a schedule while the app is closed, so finding the nearest
station needs location in the background. The location is used on the device only to choose the
station; it is not sent to our server or anyone else. Background location is optional. It is turned
on from Settings → “Allow background location,” after an in-app explanation and Android’s permission
screen. Without it, widgets show the rider’s saved or favorite station.

**In-app disclosure text** (`ActivityBridge.kt:114`): “Subway Nerds widgets show the station nearest
to you, even when the app is closed or not in use. To find it, the app uses your location in the
background. Your location stays on this device and is never sent to our server. Choose “Allow all the
time” on the next screen. You can change this anytime; without it, widgets keep a saved station and say
so.”

**Video script (under 30 seconds):**
1. Home screen with a Subway Nerds widget showing “Background location permission is off · saved station.”
2. Open the app → Settings → tap “Allow background location.”
3. Show the in-app disclosure dialog and tap Continue.
4. On Android’s permission page, choose “Allow all the time.”
5. Return to the home screen, walk or simulate a move to another station, and show the widget switching to the nearest station without opening the app.

### Foreground service declaration (draft, confirm against workstream B)

**Type:** `dataSync`. **Use case:** Network transfer: Upload or download.

**Description:** The rider taps Download in Fleet to save the subway fleet database for offline use
(tens of megabytes). The download runs as a foreground service with a progress notification, so it
continues when the rider leaves the app or locks the screen.

**Impact if deferred or interrupted:** The fleet download stops partway. The rider can’t look up
cars offline until the app is reopened and the download resumes.

**Video script:** Open Fleet, tap Download, show the progress notification, press Home and lock the
screen, unlock to show the notification still advancing, then open Fleet to show the completed pack.

## Review notes (drafts)

**App Store, App Review Information → Notes:**

> Subway Nerds shows live New York City subway departures, train details and service changes.
> Departure boards, train details and settings work without signing in. Accounts sync settings between
> devices. To review them, sign in with the Google review account in Sign-in information, or use
> your own Apple ID with “Continue with Apple,” which creates a new account. In Settings → Account
> and sync, change a favorite and tap Sync now; the same login at
> https://juliet.nyc/subwaysForNerds/?account shows the synced change. Account deletion is in
> Settings → Account and sync → Delete account.
>
> Subway Nerds is officially licensed by the Metropolitan Transportation Authority; the license is
> attached. Location is used on the device to find nearby stations and is never sent to our server.
> Widgets can show the nearest station. Fleet downloads continue in the background through a
> background URLSession so a large offline download can finish after the rider leaves the app.

Attach the MTA license. The track map isn’t in 0.8.0, so no artwork consent is needed yet.

**Google Play, advance notice and review notes:**

> Subway Nerds is officially licensed by the Metropolitan Transportation Authority (license
> attached). All features work without an account; optional Apple or Google sign-in syncs settings.
> Background location is used only by the nearest-station widget and stays on the device.
> Fleet downloads use a dataSync foreground service started by the user.

**Store listing line (both stores):** “Officially licensed by the Metropolitan Transportation Authority.”

## Theme and art changes for IP

| Persisted ID (unchanged) | Old name | New name |
|---|---|---|
| `hello-kitty` | Hello Kitty | Strawberry Milk |
| `cinnamoroll` | Cinnamoroll | Cloud Nine |
| `pompompurin` | Pompompurin | Custard (note “Butter yellow, caramel brown”) |
| `kuromi` | Kuromi | Plum Punk |
| `windows-xp` | Windows XP | Millennium |
| `burger-king` | Burger King (“Have it your way”) | Diner (“Order up”) |
| `nyc-ferry` | NYC Ferry | NYC Ferry (kept by owner decision) |

Palettes are unchanged. IDs stay the same, so saved settings, synced accounts and `.nerds` exports
keep their theme without a migration (`test/themes.test.ts`, TransitCore `SettingsTests`, Android
`SettingsTest` and `AppThemeTest`). The IDs still appear in exported JSON and CSS selectors, but not
in the interface.

The app icon, Android adaptive and themed icon, web icons and the in-app brand tile are original art
generated by `node design/icon/build.mjs --install`. The kitty image is removed from all three
platforms.

The website’s Diner theme used to load a bundled brand display font (`public/fonts/bk-flame-latin.woff2`)
with no license on file. It is removed, and Diner now uses rounded system faces (`ui-rounded`,
SF Pro Rounded, Arial Rounded MT Bold) installed on the reader’s device. `test/ip-assets.test.ts`
fails if any font or image outside its allowlist (each entry records its source) is added to the
source tree, or if the old font is referenced again. The remaining fonts are Lato (SIL Open Font
License).

## You must do

1. Attach the MTA license in App Store Connect (App Review Information) and send it to Google through the advance notice form. Confirm that it covers the MTA name, route bullets and the Helium feed.
2. Done for 0.8.0: store builds hide the Map tab. Before the map ships, get written consent for the track-map artwork.
3. Set the real `SFN_GOOGLE_REVERSED_CLIENT_ID` in `ios/Config/Local.xcconfig` for the archive build and publish the Google OAuth consent screen (`docs/accounts.md`), or hide Google sign-in in store builds.
4. Create the Play upload keystore outside the repository, set the four `SFN_UPLOAD_*` values, run `./android/gradlew -p android :app:bundleRelease`, and enroll in Play App Signing. `keytool` creates PKCS12 keystores, whose key password is the store password, so `SFN_UPLOAD_KEY_PASSWORD` equals `SFN_UPLOAD_STORE_PASSWORD` for them.
5. Make sure the Support URL page shows a way to contact you (guideline 1.5) and that the privacy policy URL is entered in both consoles.
6. Generate Xcode’s privacy report from the store archive, reconcile it with the SDK table above, and fill the App Store label with the applicable SDK-collected types included. Fill the Play Data safety form from its draft.
7. Record the background-location and foreground-service videos and submit both Play declarations. The in-app disclosure text is updated.
8. Set up review access: a dedicated Google review account (test user on the OAuth consent screen, reusable password, no one-time codes) entered in App Store Connect Sign-in information and Play Console App access, with the steps from “Review access.” Don’t add an authentication bypass.
9. Before January 27, 2027: move “Stations near me” to the Android location button and complete Play’s precise-location declaration for the closest-favorite modes and widgets.
10. Capture iPhone and 13-inch iPad screenshots, the Play phone screenshots and the 1024×500 feature graphic.
11. Complete the Play target audience (13+), ads (none) and content rating questionnaires.
12. If the Play developer account is a personal account created after November 13, 2023, run a 14-day closed test with at least 12 testers first.
13. Confirm whether the year-end encryption self-classification report applies.
14. After all workstreams merge, re-check `UIBackgroundModes` in `Info.plist` (guideline 2.5.4) and regenerate Xcode’s privacy report from an archive.
