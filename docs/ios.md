# Native iPhone and iPad development

The iOS app is an independent SwiftUI client alongside the React web app. Both use
the existing normalized transit API; the feed pollers and operational fleet database
continue to run on the server. The minimum deployment target is iOS 26.0 (iPadOS 26.0).

## Build and install

Use full Xcode with the iOS SDK and simulator installed. This project uses Swift 6,
automatic signing, Apple frameworks, and the pinned Google Sign-In Swift package.
Xcode resolves its dependencies from the shared Package.resolved file.

1. Open `ios/SubwaysForNerds.xcodeproj` and select the `SubwaysForNerds` scheme.
2. In Xcode Settings > Accounts, sign in with your Apple Account.
3. Select your Personal Team under the app target's Signing & Capabilities.
   For a local override, copy `ios/Config/Local.xcconfig.example` to
   `ios/Config/Local.xcconfig` and enter the team ID. This file is ignored by Git.
4. Connect and trust your iPhone or iPad, enable Developer Mode when prompted, and
   select it as the run destination. Run the app from Xcode.

The default identifier is `nyc.juliet.subwaysfornerds`. If another team already owns
it, use a unique identifier in the local configuration. Do not commit credentials,
provisioning profiles, certificates, or personal team overrides.

Personal Team provisioning expires after seven days; rebuild and reinstall through
Xcode when needed. This is a development installation, without TestFlight or App Store
distribution. See [Apple's account guidance](https://developer.apple.com/help/account/basics/about-your-developer-account).

For a simulator build without signing:

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  xcodebuild -project ios/SubwaysForNerds.xcodeproj -scheme SubwaysForNerds \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/DerivedData \
  CODE_SIGNING_ALLOWED=NO build
```

The default API is `https://juliet.nyc/subwaysForNerds/api/v1/`. A Debug-only setting
can select a development API; the phone must be able to reach its address. A phone's
`localhost` is the phone, while simulator localhost reaches the Mac. Prefer HTTPS.
The project permits local networking and does not disable App Transport Security globally.

## Structure and shared contracts

`ios/SubwaysForNerds` owns SwiftUI navigation, screen state, Core Location, themes,
preferences, and board persistence. `ios/TransitCore` owns public Codable contracts,
HTTP/ETag handling, display rules, and testable persistence utilities.
`ios/FleetOffline` owns download integrity, atomic activation, and SQLite queries.

The web and native clients remain separately buildable. Existing HTTP routes and
web base paths retain their contracts. Preferences work locally and transfer between clients through `.nerds` files.
Optional Apple/Google accounts synchronize settings when the server is configured.
See [portable settings and account setup](accounts.md).

| Capability | Web | iPhone and iPad |
| --- | --- | --- |
| Stations, search, favorites, nearby, closest favorite | Supported | Native search and Core Location |
| Grouped boards, route/direction filters, headways | Supported | Native lists and controls |
| Trip stops, operations fields, cars, static pattern, raw data | Supported | Native detail screens |
| Connections and service-change evidence | Supported | Native detail screens |
| Alerts, accessibility, entrances, equipment, outages | Supported | Native screens and external map/source links |
| Fleet filters, grouping, provenance, car/consist history | Supported | Native screens |
| Ten themes | Existing typography and CSS | Equivalent palettes with system typography |
| Saved station boards | Browser storage and service worker | Local files; bundled application shell |
| Download full fleet and retained movement history | Online fleet browsing | Optional download with local search and history |

Times are always displayed in America/New_York. A successful HTTP response does
not renew source timestamps. Saved predictions use the configurable offline estimate
window, then last-known clock times. Cached car assignments are never presented as
current. Offline fleet reports are always historical.
Location permission denial leaves manual station search available.

The compact board keeps station actions and other favorite stations in one row and leaves
the countdown prominent. Direction arrows, line bullets and the board views (Track,
Direction, Families, Corridors, Service) are direct buttons rather than menus. Each station
remembers its view alongside direction and line filters; resetting filters preserves the
selected view. Departures remain chronological within each group, and combined-platform
views show each train's boarding location. Rows show service changes and alerts as icons;
train details list them in full. Smaller visual controls retain 44-point touch targets and
support Dynamic Type.

On iPad, and in any window wide enough for a regular size class, the board and the fleet
list stay on the left while train details, connections, station info or a car's history
fill the right column. Station info shows until a train is chosen. Narrow windows (Split
View, Slide Over, and every iPhone) push the same screens instead. All four orientations are
supported. Command-F opens station search and Command-R refreshes departures.

## Local Track Map Resources

The Map tab renders the original track-map PDF with a separate train overlay.
The delayed feature is off by default in Debug and unconditionally excluded from
0.8.0 Release builds, including prepared PDF and traced topology resources.
Local Debug builds show it only with `SFN_TRACK_MAP_ENABLED = YES` (in
`Local.xcconfig`, or on the `xcodebuild` command line as
`scripts/test-track-map-ios.sh` does). Prepare the version-matched PDF and
topology only for a local Debug native build:

```sh
node scripts/prepare-track-map.mjs --pdf /path/to/NYC_full_trackmap.pdf
```

The preparation command verifies the PDF SHA-256 against
`data/track-map/nyc-2.6.8-v1.json` and copies resources to both native projects.
Generated resource directories are ignored by Git. The source artwork is by
vanshnookenraggen; written consent is still required before distributing an app
that includes it. Without local resources, the Debug Map tab reports that the map
is unavailable and departure boards remain usable.

Before any distribution, check the actual archived app and exported IPA (including
embedded extensions) for forbidden map paths and known artwork fingerprints:

```sh
python3 scripts/check-ios-map-free.py /path/to/SubwaysForNerds.xcarchive/Products/Applications/SubwaysForNerds.app
python3 scripts/check-ios-map-free.py /path/to/exported.ipa
```

The focused source/packaging-policy regression checks run without Xcode:
`python3 test/ios-map-free.test.py`. After a coordinated simulator slot, run
`MapFreeReleaseUITests` using `xcodebuild test -configuration Release` on a dedicated
iOS simulator, selecting only that test class and retaining the result bundle.
This exercises the actual Release navigation; Debug fixture overrides are not
available in Release. Keep the existing map acceptance suite on Debug.

The API path is `track-map/{mapVersion}/snapshot`. Track evidence and estimated
position are separate. Unknown or unreviewed track assignments stay near a
known station, or appear without a map position. Motion stops when evidence is
stale or a request fails; the original evidence timestamp controls expiry.
The topology's `coverage` records identify mapped and unresolved stop IDs.

Run the focused recorded-HTTP map suite on a dedicated simulator:

```sh
SFN_SIMULATOR_ID=your-dedicated-simulator-uuid bash scripts/test-track-map-ios.sh
```

The runner defaults to local port 8192, selects only `TrackMapUITests`, and retains
the result bundle, screenshots, and logs under `artifacts/track-map/`, including
attachments from failed runs. Its request counters and outage controls are installed
only in the local fixture server when `FIXTURE_TRACK_MAP=1`.

## Widgets

Add **Closest favorite trains** from the iOS widget gallery after opening the app
once and saving at least one favorite. Home Screen widgets support small, medium,
and large sizes, plus extra-large on iPad. Lock Screen widgets support inline,
circular, and rectangular formats. Every size reserves space for both directions.
Regional stations use their appropriate direction labels; stations with external
departure boards link back to the station in the app.

**Settings > Widgets > Match app filters** chooses the filter source. It starts off.
Independent line filters and Track, Direction, Families, Corridors, or Service
grouping are saved separately for each favorite and shared across widget sizes.
Enabling the toggle uses that station's app line filters and grouping, while
preserving both directions. Switching back restores the independent settings.
Home Screen counts adapt to size; Lock Screen widgets start with up to two
matching trains per direction and have their own density settings. Tapping opens the displayed
station, without automatic closest-favorite startup redirecting the app.

Allow location **While Using the App or Widgets** when iOS asks to extend the app's
location authorization. The widget requests a short location fix when eligible
and selects the closest favorite. Without a current fix, it retains a saved
favorite and displays a location-unavailable label. Without any favorites, it
asks you to add one in the app. Coordinates stay on the device.

**Refresh interval** in **Home Screen display** and **Lock Screen display** sets
each widget type's preferred data reload independently: 1, 2, 5, 10, 15, 30, or
60 minutes. Both default to five minutes, including after upgrading from older
settings. Choices survive relaunch, work with either filter mode, and reset only
with their own display settings. iOS controls the actual schedule and commonly
refreshes widgets every 15–60 minutes; a shorter selection does not guarantee
that frequency. Countdown timers and source-expiry transitions continue between
data reloads. Home Screen widgets have a
refresh button. Feed timestamps retain their existing 90-second freshness limit;
saved predictions use labeled offline estimates within the configured estimate window,
then last-known clock times. See Apple's
[refresh guidance](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date)
and [widget location guidance](https://developer.apple.com/documentation/widgetkit/accessing-location-information-in-widgets).

The app embeds the `SubwayWidgets` extension and shares an App Group with it.
Automatic signing provisions both targets. Defaults are
`nyc.juliet.subwaysfornerds.widgets` and `group.nyc.juliet.subwaysfornerds`;
override `SFN_WIDGET_BUNDLE_IDENTIFIER` and `SFN_APP_GROUP_IDENTIFIER` in the
ignored local configuration if needed. Both targets must use the same team and
group. Existing app preferences and fleet downloads retain their original storage.

**Settings > Widgets > Home Screen display** controls compact rows, a
per-direction train limit, and minutes/seconds, minutes, or arrival clock times.
Direction arrows sit beside their columns rather than on a row of their own. Eleven
switches control station names, destinations, tracks, service patterns, car types, car
counts, car numbers, train locations, report times, refresh controls, and grouping labels. Display settings
apply to Home Screen widgets and remain separate from the app-filter matching toggle.
Car reports follow the existing 90-second last-reported and 300-second expiry
rules; offline boards do not show car reports as current. Home Screen widgets
show the selected details, shortened to fit.

**Fit automatically** uses the same ViewThatFits measurement as the Lock Screen to
show as many trains per direction as each widget holds, so large widgets fill their
height; a fixed count is an upper limit. Arrivals keep to a right-aligned column, with
"min" set smaller than the value; clock times omit AM/PM, which the report time
carries, to leave room for destinations. Medium and larger widgets put the report
time beside the refresh button; small widgets put it below the trains. Its dot uses the
theme accent for live predictions and orange for last estimates. When location is
unavailable, small and medium widgets mark the station name with a location-off icon,
and large widgets also spell out the notice. Long station names stay on one line in
small and medium widgets. In medium and larger sizes, text follows Dynamic Type up to
135 percent and fewer trains fit; small widgets keep their size. Extra-large widgets
keep train details on the arrival line. Tinted and clear Home Screens cut route letters
out of their bullets so they remain legible in one color. Where a PATH or light rail
name does not fit beside an arrival, its badge keeps only the line color.

**Settings > Widgets > Lock Screen display** has independent compact spacing,
train count, arrival format, direction order, and information switches. **Show
service icons** is on by default and keeps a small circular B/Q-style line badge
beside each arrival, including compact mode. It can be switched off to leave more
room for times. **Service details (local / express)** separately controls service
pattern text; inferred patterns retain their estimate label. Downtown
is on the left and uptown on the right by default; the order can be reversed.
PATH defaults to New Jersey left and New York right. Circular and rectangular
widgets use two columns; inline widgets list the directions in the selected order.
Circular widgets use the system's circular background and keep their rows inside the
circle; long car details shorten before a train is dropped. Inline PATH and light rail
names are separated from their arrivals by a space.
Choose **Fit as many as possible** to measure the available space and show up to
six trains per direction. The layout uses SwiftUI's
[ViewThatFits](https://developer.apple.com/documentation/swiftui/viewthatfits)
to choose the largest candidate that fits. Fixed counts are upper limits too: the view reduces
them when details or larger text need more room. Hiding information leaves more
room for departures. The rectangular widget can show the station heading;
circular and rectangular widgets can show destinations, tracks, service patterns,
car types/counts/numbers, train locations, and report time. Inline widgets show
arrivals and optional service icons; inline and circular countdowns use rounded minutes.
Compact rectangular widgets put short car and track details beside arrivals.
Compact Lock Screen clocks omit AM/PM to leave room for train information.
Very large text falls back to one arrival per direction without optional details
when needed to retain both directions and the last-estimate label.
Settings migrate from the previously visible Lock Screen fields and are persisted
independently of Home Screen display. Stale predictions always retain their
last-estimate label, even when report-time display is switched off.

Debug builds include **Settings > Widget previews**, which renders the extension's
actual view in every family with live, saved, empty, regional, long-name, and
location-unavailable examples, plus track grouping. Home Screen previews use the
selected app theme and WidgetKit's default 16-point content margins; circular previews
are drawn as circles.
This layout harness complements testing actual widgets in SpringBoard; it does not
simulate WidgetKit's refresh budget, timer layout, or tinted rendering.

## Offline stations and saved rides

The iPhone and iPad app saves the viewed station, favorite stations, and stations
within the configured distance of the viewed station. Nearby caching is centered
on that station, even when the phone's location is unavailable underground.
Opening a train saves its details by default. **Save trip offline** keeps a trip
until you remove it; **I'm on this train** separately pins one active ride. The
active ride and saved trips remain available after changing stations or restarting
the app. Ending a ride releases its automatic protection but keeps a manual save.

**Settings > Offline** controls:

| Setting | Default | Choices |
| --- | --- | --- |
| Departures per line and direction | 5 | 1–20 |
| Full trips per line and direction | 2 | 0–departure limit |
| Save opened trips | On | On/off |
| Nearby station distance | 0.5 mile | Off–5 miles, displayed in selected units |
| Preload trips at other stations | Off | On/off |
| Offline estimate window | 30 minutes | 5, 15, 30, 60, 120 minutes |
| Automatic retention | 6 hours | 1, 6, 12, 24 hours |
| Storage limit | 50 MiB | 25, 50, 100, 250 MiB |
| Widgets follow active ride | Off | On/off |

Quotas apply independently to each line and direction. Full trip preloading is
bounded by the departure limit. Background work pauses when the app is backgrounded
or disconnected; foreground requests are deduplicated and limited to three at a time.
Background downloads use at most two slots, leaving room for a selected station,
open train, active ride, or explicit refresh.
Automatic entries are evicted by age and least recent use. Manual saves and the
active ride are protected; the app reports storage pressure rather than silently
deleting them. Clearing automatic data also preserves those protected trips.

Offline countdowns extrapolate the last source prediction. The source age stays
visible, and a passed prediction is marked as passed rather than as an observed
arrival. Beyond the estimate window, the original clock time remains available.
Cached positions and car assignments are historical. If only the station board's
onward stops were available, the trip is explicitly marked partial. A network
response with older data cannot replace a newer saved prediction; a failed feed
does not erase another feed's saved departures.

PATH's feed uses positional row identifiers rather than stable train identities.
PATH trips can be saved as historical snapshots, but cannot be pinned as active
rides. Reusing the same row identifier never replaces a manually saved PATH train.

When **Widgets follow active ride** is enabled, widgets show the ride's estimated
next stop and open that saved trip. Otherwise they retain their station-board
behavior. Local timeline entries age the saved predictions between refreshes;
WidgetKit still controls actual reload scheduling. Debug widget previews include
saved, expired, partial, and finished-estimate ride scenarios.

The cache and active ride stay on this device. Only preferences synchronize through
accounts or `.nerds` v3 files; v1/v2 imports receive the defaults above. Deploy the
server's new settings validation and old-client downgrade guard before distributing
the new syncing client. Existing legacy production board files are imported without deleting
their originals. The known old and new production API addresses share one cache
identity; custom development endpoints remain separate.

## Offline fleet

Settings > Offline fleet shows compressed download size, saved size, and publication time before downloading.
Downloads and updates are explicit. After you choose Download, you can leave the app or lock the
screen and the download continues.
A canceled, corrupt, unsupported, or failed update
preserves the previous snapshot. Saved data lives in Application Support, excluded
from device backup, until replaced or deleted.

### Leaving the app during a fleet download

Preparing a pack stays in the foreground. The server builds the pack either way, so when the
app leaves the screen it stops polling without showing an error. On return it asks about the same
job, or sends the same selection again if the server no longer has the job; the server reuses a
pack it already built for that selection.

After you tap Download, the archive moves through a background `URLSession`
(`<bundle id>.fleet-archive`). That session is not discretionary, waits for a network, allows
24 hours per transfer, and asks the system to relaunch the app when it finishes. The system carries
the transfer outside the app's process, so it keeps going after the app is suspended or terminated
by the system. A session-level delegate (`FleetArchiveTransfer`) handles every event. Background
sessions never call redirect callbacks, so the delegate checks the finished response itself. The
final URL must have the archive's origin, the status must be 200 or 206, and the size must be
exact. It moves the file beside the store before the callback returns.

`Application Support/SubwaysForNerds/FleetDownload/pending.json` (schema v1) records the pack,
the endpoint, the task, and the phase: downloading, downloaded, or paused. The record keeps its own
`startedAt`, so no file timestamp is read back. File names derive from the pack's SHA-256 id. At
launch, `FleetDownloadReconciler` compares the record with the session's live tasks:

- It reattaches to a running transfer, or installs an archive that arrived while the app was away.
- If the transfer is gone, the download pauses with a **Resume** button.
- Tasks with no record are canceled, which also clears stale UI-test transfers after `SFN_RESET_STATE`.
- A record from another endpoint is discarded.

Closing the app from the app switcher cancels its background transfers, and the download waits
for **Resume**. When the system reports the force quit, Settings says the app was closed from the
app switcher; otherwise it says the download paused before it finished. If the system supplied
resume data, Resume continues with a `Range`/`If-Range` request. Without it, the archive starts
over. Neither the reason nor the resume data is guaranteed for every force quit.

Verifying and importing need the app to run. Tapping Download or Resume submits a
`BGContinuedProcessingTask` (`<bundle id>.fleet-download.<uuid>`, permitted by the
`BGTaskSchedulerPermittedIdentifiers` wildcard) with the `fail` strategy. When the system accepts
it, it shows progress with the current stage. If the system expires that task, only the install
pauses: the candidate database is removed, the archive stays, and the transfer keeps going. The
system may decline the task, which the simulator always does. In that case, an install in progress
runs under `beginBackgroundTask`. An install that runs out of time resumes when the app returns to
the foreground, including a return that arrives while the paused install is still cleaning up. If
an archive still waits, Settings says so and offers **Resume**. The app declares no
`UIBackgroundModes`.

A launch the user does not see can come before the first unlock, when `pending.json`,
`active.json` and `outcome.json` exist but cannot be read. Unreadable is never treated as missing.
Nothing is deleted or discarded, and no transfer is canceled, until each file has been read; the
store and coordinator retry on their next use. Session events that arrive meanwhile wait in memory,
and an archive that cannot be moved into place leaves the download paused rather than failed. The
system's background-session completion handler is called exactly once (`SessionEventsCompletion`),
including when the fleet folder cannot be opened. That failure is shown on the next foreground.

A download's outcome (saved, expired, or failed) is kept in `outcome.json` until the app has acted
on it in the foreground, so a 404 delivered by a background relaunch still leads to a fresh
preparation of the same selection.

Free space is checked when the download starts and again before installing. Before the first
unlock after a restart the app cannot write its files, so the install waits until the app is opened.
The saved fleet never moves into the App Group container, so a suspended app holds no shared
SQLite lock. Changing the API endpoint cancels the download. A pack that expires before its
archive arrives is prepared again through the existing path.

The snapshot contains every imported car identity, source assertions, last reports,
consist membership, and all retained movement events for the published 30-day window.
Historical records keep their original timestamps. A downloaded window does not silently
advance with the device clock. Local history pagination can read beyond the online
detail endpoint's 200-event limit.

The server streams gzip archives. The app checks transfer size and SHA-256, then
expands in bounded chunks with an exact output limit. Downloads need free space for
the archive plus the expanded database and a 256 MiB reserve; an existing snapshot
stays available throughout an update. Interrupted installation files are removed on
the next launch. The app's privacy manifest declares disk-space checking with Apple's
[E174.1 reason](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype).
Disk-space information stays on the device.

SQLite is opened read-only. Expanded files are checked against manifest size, SHA-256,
schema version, metadata, table counts, and SQLite integrity before activation.
The activation pointer is replaced atomically after validation. Live data remains
preferred unless saved browsing is explicitly selected or a live request fails.

The server release must contain the new offline endpoints before production downloads
work. Older servers continue to provide live boards and fleet browsing; the app displays
an unavailable download message until the server is updated. See [fleet operations](fleet.md).

## Verification

```sh
npm ci
npm run check
npm run test:native
RUN_WEBKIT=1 npm run test:browser
npm run test:ios
```

Install the pinned Playwright browsers if needed with `npx playwright install chromium webkit`.
The native test script handles Swift Testing macro discovery for command-line tools
and saves logs under `artifacts/`. The UI test script selects an available iOS 26+
iPhone simulator, starts an isolated recorded-fixture API on port 8092, and saves
screenshots and results in a timestamped `.xcresult` bundle. The same API also listens on
port 8093, where every response body takes about three seconds, and on port 8094, where a
fleet archive takes about 15 seconds so `FleetPackBackgroundUITests` can leave the app
mid-download. The fixture log records each request's `Range` and `If-Range` headers. Two DEBUG
launch overrides serve those tests. `SFN_TEST_FLEET_DOWNLOAD=interrupt` pauses each new download
right after it starts, so the paused row and Resume can be checked. `SFN_TEST_FLEET_DOWNLOAD=expire`
requests an archive id the server never issued, which checks that an expired pack is prepared again.
`SFN_TEST_FLEET_SESSION=foreground` uses an in-process session instead of the system's download
daemon. Set
`SFN_SIMULATOR_ID` to use a particular simulator, such as an iPad, to check the side-by-side
layout; the same tests run on both. Ports 8092 to 8094 must be free before starting the script.

Regenerate normalized contract fixtures with `npm run fixtures:native`; the fixture
tests check that the backend and Swift package copies agree. Inputs are recorded
protobuf bytes and synthetic car/context/edge records, without live upstream requests.

For an actual HTTP download/import check, start
`FIXTURE_SLOW_PORT=8093 node --import tsx test/fixture-server.ts` in a separate terminal, then run
`SFN_FIXTURE_API=http://127.0.0.1:8092/subwaysForNerds/api/v1/ SFN_FIXTURE_SLOW_API=http://127.0.0.1:8093/subwaysForNerds/api/v1/ npm run test:native`.
The slow port also covers the resume-data round trip: a transfer interrupted mid-body
resumes from its offset after a simulated relaunch.
Stop the fixture server afterward. Restricted environments can instead point
`SFN_FIXTURE_SNAPSHOT_DIRECTORY` at a backend-generated directory containing
`manifest.json` and its `.sqlite.gz` file to check the same import/query/reopen path.

On launch and after returning from the background, the app opens the closest favorite
using device location. A saved catalog works without waiting for a network refresh.
A manual station choice remains selected for that foreground visit; permission prompts
and other temporary inactive transitions do not reset it. If location is unavailable,
the last station remains selected and location is retried on the next foreground visit.

The Board toolbar's location button opens the whole station catalog and requests
your location. All station complexes, including nonfavorites, appear closest first
with straight-line distances. Search can narrow this list, and choosing a station
opens its board. If location is unavailable, the complete searchable catalog and
the location error remain visible.
The location sheet is titled “Stations near you”; ordinary search opens “Find a
station” with favorites first. Each presentation starts with an empty query and
its own sorting mode, so switching between the buttons does not carry either over.

Run `bash scripts/test-native-startup.sh` on a Mac with Xcode to check the actual
startup model against a stalled API and deterministic location, without a simulator.
The UI regression `testClosestFavoriteOnOfflineLaunchAndForegroundReturn` checks the
same foreground behavior through the station controls and Home button.

Debug UI tests use launch environment keys `SFN_API_BASE_URL`, `SFN_RESET_STATE`,
`SFN_DISABLE_LOCATION`, `SFN_TEST_LOCATION` (latitude,longitude), and `SFN_TEST_NOW`.
The injected location is Debug-only. Reset affects only this app's local
application-support folder. Preserve state for offline relaunch scenarios.

Two additional UI tests exercise actual simulator Core Location. After installing
the simulator app, set `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`
and use your simulator ID for these commands:

```sh
xcrun simctl location "$SFN_SIMULATOR_ID" set 40.730953,-73.981628
xcrun simctl privacy "$SFN_SIMULATOR_ID" grant location nyc.juliet.subwaysfornerds
TEST_RUNNER_SFN_SYSTEM_LOCATION_QA=granted xcodebuild test \
  -project ios/SubwaysForNerds.xcodeproj -scheme SubwaysForNerds \
  -destination "platform=iOS Simulator,id=$SFN_SIMULATOR_ID" \
  -only-testing:SubwaysForNerdsUITests/SubwaysForNerdsUITests/testNearbyUsesSimulatorLocationService \
  CODE_SIGNING_ALLOWED=NO
```

Keep the fixture server on port 8092 running during these tests. For denial,
revoke location with `simctl privacy`, set `TEST_RUNNER_SFN_SYSTEM_LOCATION_QA=denied`,
and select `testNearbySystemLocationDeniedKeepsSearchAvailable`. Both tests skip
without their explicit setup. Afterward, run `simctl privacy` with `reset location`
for this bundle and `simctl location` with `clear` to remove the QA overrides.

To check foreground movement with actual Core Location, install a Debug simulator
build using `CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-` so its App Group is
available, then run:

```sh
SFN_ALLOW_SIMULATOR_STATE_RESET=1 SFN_SIMULATOR_ID=<disposable-simulator-id> \
  python3 scripts/test-ios-location-movement.py
```

This opt-in check replaces only that test app's saved settings. It seeds two
favorites, launches offline near Times Square, moves to Union Square without
relaunching, and checks that the shared widget location updates while the open
board and favorite membership remain unchanged. JSON snapshots, measured delay,
and screenshots are saved under `artifacts/bug-pass/system-location/`. It measures
foreground publication to the App Group; WidgetKit's background delivery timing
still requires physical-device observation. Do not run it concurrently with UI
tests on the same simulator. Clear the simulator's location and permission
overrides afterward using the commands above.

Physical-device acceptance still requires a paired phone: location allowance and
denial, keyboard/search, background/resume, themes and filters after relaunch,
fleet download, airplane-mode relaunch, and deletion/re-download. Keep device
results separate from simulator and package results in `docs/validation.md`.

### Repeatable widget QA

Run `bash scripts/test-widgets.sh` for filter persistence, widget deep links,
independent refresh choices through relaunch and reset, Home Screen margins,
column separation and height use, and screenshots of all seven
families and fallback states. Set `SFN_FIXTURE_PORT` to choose an isolated fixture port. Set `SFN_SIMULATOR_ID` to
an iOS 26+ simulator to choose a device. Logs, screenshots, and result bundles are
saved under `artifacts/widgets/`. Do not run another fixture-server test suite on
port 8092 at the same time.

`WidgetHomeScreenTests` is opt-in (`TEST_RUNNER_SFN_WIDGET_HOME_QA=1` when running
`xcodebuild test -only-testing:SubwaysForNerdsUITests/WidgetHomeScreenTests`). Use local simulator signing (`CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-`)
so App Group entitlements are present. It
places a widget on the simulator Home Screen and verifies shared favorites and
navigation. Run it on the iPhone 17 simulator; the iOS 27 widget gallery fallback
uses its screen dimensions because the remote gallery omits accessible controls.

For spacing reviews, the opt-in `WidgetUXPassTests` (`TEST_RUNNER_SFN_WIDGET_UX_PASS=1`)
save screenshots in the result bundle. `testCapturePreviewGallery` captures the preview
canvas for each family, state, and theme; `SFN_WIDGET_UX_THEMES`, `SFN_WIDGET_UX_FAMILIES`,
and `SFN_WIDGET_UX_SCENARIOS` take comma-separated lists, and `SFN_WIDGET_UX_MODES=0`
skips the tinted and large-text captures. `testRealHomeScreenWidgets` adds each Home
Screen size from the widget gallery with live production departures, captures it, and
removes it unless `SFN_WIDGET_UX_KEEP=1`. With widgets kept,
`testPlacedWidgetsInEachAppearance` captures them under Tinted, Clear, and then
Default, which restores the simulator. `testRealLockScreenWidgets` adds the circular and
rectangular widgets in the Lock Screen editor, captures them, and cancels; the editor
can show a render from an earlier build. Like `WidgetHomeScreenTests`, these need local
simulator signing and the iPhone 17 simulator, and `xcrun simctl install` the new build
first, because `test-without-building` does not always replace an installed app.
Countdown timers can keep SpringBoard from becoming idle, so allow several minutes per
widget size.
