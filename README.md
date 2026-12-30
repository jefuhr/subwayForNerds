# Subways for Nerds

A station-first NYC subway console for people who already know the map. Live
departures, stop-relative train positions, reported tracks, stopping patterns,
operations IDs, physical car numbers when reported, future-stop connections, and a persistent fleet browser.
The React website, SwiftUI iPhone and iPad app, and native Kotlin/Compose Android
app share the same transit API. Native clients support iOS 26+ and Android 12+
and add automatic board and trip saving, saved rides, and widgets. Fleet downloads are retired on the server; older app builds may still show the controls.

## Run locally

Requires Node.js 22.15 or newer. No API key is needed for the currently configured
public endpoints.

```sh
npm ci
npm run dev
```

Open `http://localhost:5173/subwaysForNerds/`. The API runs on port 8091.
For the iPhone and iPad app, open `ios/SubwaysForNerds.xcodeproj` in Xcode and follow
[native development and device setup](docs/ios.md). The web app remains independently buildable.
For Android builds, emulator verification, and in-place phone installation, see
[native Android development](docs/android.md).
For the production build, including offline installation:

```sh
npm run build
npm start
```

Open `http://localhost:8091/subwaysForNerds/`. Initial station boards are available
immediately; upstream feeds populate them independently. Use HTTPS when exposing
the app beyond localhost so geolocation and service workers work.

## How the board works

- A fresh visit with saved favorites requests one location fix and opens the
  closest favorite by default. Settings can instead choose the closest station,
  or favor a saved station only within a chosen radius (1–26,400 feet).
  If location is unavailable, the last station is restored
  (Union Square is the initial fallback). The station title opens search; stars
  save favorites. A nearby button can request location again and sorts stations
  on-device by straight-line distance.
- Swipe horizontally between favorite station boards, or use the page dots,
  arrows, or keyboard arrows while the pager is focused. Favorites are ordered
  by distance for the visit; without location they retain saved order. Browsing
  freezes the order so a late location fix cannot interrupt navigation. Shared
  station links keep their selected station, and nonfavorites get a temporary
  first page. Each page retains its station's filters and cached departures.
- The View menu beside Departures offers track, direction across all platforms,
  direction by route family, direction by station corridor, and service views.
  Each station remembers its view. Track is the default; service sections contain
  separate direction lists. Combined views retain each train’s boarding area.
  Direction grouping uses feed northbound/southbound assignments, including
  crosstown services; each train retains its local direction label.
  A complex includes its constituent stations. Direction, constituent station and
  reported/scheduled track define the default groups. A group is a feed-based boarding
  area, not a guarantee of shared platform access. Unknown tracks stay unknown.
- Settings → Departure rows controls track-source qualifiers, position layout,
  car numbers, and gaps after the previous train. By default, positions combine
  location, stops away, and age on one line, and track-source qualifiers are hidden.
- Trains from different routes are interleaved by predicted time. Five rows per
  group are shown initially; each group can expand. Route and direction filters
  persist across visits. Tap a train for its full remaining stop sequence and raw
  decoded NYCT fields.
- Tap a future stop inside train details to compare connecting departures against
  that train's predicted arrival. Raw gaps include no walking buffer or guaranteed
  platform access. Stale, skipped, canceled and unassigned predictions are excluded.
- Compact service-change labels compare each trip with weekday daytime service,
  distinguishing routine overnight/weekend patterns, planned work, disruptions,
  and reported track changes. Open train details for evidence and affected stops.
  See [service-change detection](docs/service-changes.md) for comparison limits.
- A snail tag with the typical extra time (such as `+42s`) marks a train that is between
  two stops of an estimated slow zone right now. Train details place every slow zone left
  on the route between its two stops. Zones come from Transit Lab's nightly run-time
  analysis, not an official MTA list. Native maps highlight mapped segments and expose
  their typical delays; see [estimated slow zones](docs/slow-zones.md).
- Open Fleet for grouped consists or individual cars, last reports, sourced home-yard
  estimates and 30 days of collected movement history. See [fleet data and operations](docs/fleet.md)
  for coverage, identity rules, backup/restore and API details.
- Star cars or whole consists from train and fleet details. Fresh matching trains
  are highlighted on the normal board. Settings can match complete consists or
  any member car, and manage saved trains that are not currently reporting.
  Train favorites and station policies transfer through `.nerds` exports and
  account sync. Widgets follow the app's station policy unless overridden.
- Settings can show distances in miles, feet, meters, or kilometers and use
  12-hour or 24-hour clocks. Automatic distance formatting preserves the existing
  nearby meters/kilometers and radius feet display. Unit choices transfer with
  settings and apply to native widgets. Clock times remain in Eastern time.
- Station info includes constituent station accessibility, entrance coordinates,
  equipment status, upcoming/current outages and published travel alternatives.
- Ten themes: the original Subway Console plus NYC Ferry, Night, Hello Kitty,
  Cinnamoroll, Pompompurin, Kuromi, Windows XP, Hacker and Burger King.

## Data boundaries

The server polls all eight subway/SIR groups every 15 seconds and alerts and
equipment feeds every 60 seconds. It refreshes station/entrance metadata daily,
regular/supplemented GTFS hourly, and Transit Lab's slow-zone dataset every six hours. Pollers use independent timeouts and backoff;
changed feeds are decoded once, indexed, and published as station snapshots.
Requests for station boards never trigger an upstream fetch. ZIP parsing runs in
a worker thread. The `state/` directory retains last successful responses.

Preserved feed fields distinguish absent assignment/status from explicit false or
zero. Vehicle joins use feed, service date, trip ID and start time. Entity numbers
are not train identities. Exact signal blocks are not available from these sources.

A separate server poller requests `https://helium-prod.mylirr.org/v1/subway/trips`
every 10 seconds, with independent timeout/backoff. Helium's `tripId` matches the
NYCT extension's `train_id`, not the GTFS `trip_id`. Matching routes and reports
within five minutes of each other can attach `consistCars` numbers and equipment
types to departures and train details. Stale routes, ambiguous IDs, unassigned
  trains, and invalid car lists are omitted. Car data expires five minutes after
its report or fetch time; failed requests do not interrupt departure predictions.
The fleet database retains last observations across restarts, but only new reports
can establish current assignments. Cached offline boards hide live car lists.
Reported order does not establish which end of the train is leading.
See [API access research](docs/api-access.md) for the published MTA terms and
the current NJ TRANSIT light rail investigation.

Scheduled and reported actual track fields are separate. Some feed groups populate
`actual_track` at future stops; this is not evidence of the train's current
physical track. Missing vehicle status is shown as “reported near”, and predictions
alone as “next reported stop”. Old position reports carry their age rather than an
invented movement status.

Corridor names come from MTA station metadata. Local/express is inferred only for
the explicitly supported Brighton, Lexington Avenue and Broadway–7 Avenue
corridors, using remaining stops and curated GTFS-verified stop sequences. Other corridors
show their official line name without guessing a local/express designation.
Matching static GTFS shapes are available as a separately labeled comparison in
train detail. Static schedules never add arrivals or override realtime predictions.
No date/timetable browser is included.

A source becomes stale after 90 seconds and expired after five minutes. The UI
conservatively replaces countdowns with last-known clock times at the stale
threshold, and always does so for offline cached boards. Individual source ages
remain visible. An empty board is not a claim that service is suspended. Explicit
skips/cancellations are marked; disappearance alone is not labeled canceled.

Station alerts are filtered by active periods and affected stops/routes. The raw
Mercury alert is accessible for additional details. Equipment is joined by official
complex/GTFS identifiers and outages by equipment number. A missing feed never
means “all elevators working”.

## HTTP interface

All app endpoints live under `/subwaysForNerds/api/v1/`:

| Endpoint | Result |
| --- | --- |
| `stations` | Station complexes and constituent stations |
| `stations/:id/board` | Indexed departures, onward predictions, relevant alerts and source ages |
| `stations/:id/context` | Entrances, equipment, outages and source states |
| `trips?key=…` | Normalized train and original decoded trip/position entities |
| `health` | Arrival health, alert polling health and snapshot freshness, per-feed ages, and catalog count |

JSON responses support ETags and conditional requests. `/healthz` checks process
liveness; inspect `api/v1/health` for upstream health. Times are Unix seconds;
the UI formats them in `America/New_York`. Shared contracts are in `shared/types.ts`.

The health response reports `arrivals.status` and `alerts.status` separately. Arrival
feeds require a published timestamp no older than 90 seconds and no fetch error.
PATH allows 180 seconds because its upstream advances only every 45 to 90 seconds.
Within that limit, PATH also stays `"ok"` when its newest train appears to have dropped
out (see [PATH](#path)); its feed entry still reports the `Feed timestamp regressed` error.
Alerts require a valid snapshot, no fetch error, and a successful fetch within 120
seconds (two 60-second polling intervals). An unchanged alerts snapshot older than
90 seconds reports `alerts.freshness: "uncertain"`; a recent snapshot with healthy
polling reports `"live"`. Missing data or unhealthy polling also makes freshness
uncertain. Overall `status` is `"ok"` only when both component statuses are `"ok"`;
uncertain alert freshness alone does not make it degraded. `slowZones` reports the
slow-zone dataset's own status and never changes the overall status. Each feed retains
`timestamp`, `fetchedAt`, `error`, and `age`, and adds `fetchAge` (seconds since the
last successful fetch). Ages are `null` when the corresponding timestamp is absent.

## Deployment

The juliet.nyc host already runs `subways-for-nerds.service` from
`/opt/subways-for-nerds`, behind its existing nginx prefix. The local
`~/deploy-sfn.sh` helper builds the frontend locally, backs up the deployed app,
ships committed `main` source plus `dist/`, restarts only the subway service, and
checks the public endpoints. Commit the intended release before using that helper;
it archives committed source, while building the frontend from the checkout.

For a new container-based host instead:

```sh
docker compose up --build -d
```

The container runs as an unprivileged user, listens on loopback port 8091 through
Compose, and persists feed data in a named volume. Add the locations in
`deploy/nginx.conf` to juliet.nyc's existing HTTPS server block. The proxy preserves
the entire prefix. No root-level `/api`, `/assets`, `/sw.js`, or ferry routes change.

`APP_BASE` defaults to `/subwaysForNerds/` and must match at build time and runtime.
The service worker, manifest, navigation and API remain scoped to it. `HOST`,
`PORT` and `STATE_DIR` configure the server. `FIXTURE_DIR` is a development-only
option for replaying the original investigation's decoded JSON tree; replay dates
are preserved so old captures remain visibly stale.

The systemd and container approaches are alternatives. Do not start a second
server on port 8091 alongside the existing systemd deployment.

## Verification

```sh
npm run check
npx playwright install --with-deps chromium
npm run test:browser
node scripts/capture.mjs
node scripts/benchmark.mjs
```

The browser suite starts an isolated server with checked-in recorded feed bytes
and fixes the browser clock to their capture time. It covers desktop/mobile layout,
search, favorites, themes, filters, train details, denied geolocation and offline
service-worker recovery. The API tests cover decoding all nine protobuf feeds,
missing extension values, identity joins, track differences, partial failures,
ETags, stale feeds and direct-train comparisons. Browser installation commands
require a Playwright-supported OS or an equivalent local browser runtime.

The benchmark uses the running production server and records results under
`artifacts/`. Targets: API p95 below 100ms at 50 concurrent clients, cold usable
board below 1.5s on the documented mobile profile, and cached board restoration
below 200ms. Actual results and platform limitations belong in `docs/validation.md`.

## Sources and reuse

- [MTA developer resources](https://www.mta.info/developers), including the linked
  NYCT and Mercury protobuf definitions, regular and supplemented GTFS.
- [MTA subway stations](https://data.ny.gov/Transportation/MTA-Subway-Stations/39hk-dx4f)
  and [entrances](https://data.ny.gov/Transportation/MTA-Subway-Entrances-and-Exits-2024/i9wp-a4ja).
- [MTA station accessibility and equipment guidance](https://www.mta.info/developers/display-elevators-NYCT).
- [Transit Lab subway slow zones](https://docs.transitlab.nyc/datasets/subway-slow-zones/)
  (CC BY 4.0), estimated from MTA realtime data and not endorsed by the MTA.
- The user's `~/leet/mta_realtime_investigation` supplied immutable binary fixtures.
- [MTA Colors](https://data.ny.gov/d/3uhz-sej2) supplies the official subway line colors.
- Subway bullets use [TeX Gyre Heros](https://ctan.org/pkg/tex-gyre-heros) Bold, a Helvetica
  clone by GUST e-foundry (GUST Font License), on Android and on web browsers without Helvetica;
  see `public/fonts/texgyreheros-NOTICE.txt`. iOS uses the system's Helvetica.
- Theme palettes and local Lato/Flame font assets were adapted from the user's
  `~/DiD_Open` mobile branch. The interface and transit service are new.

Optional Apple/Google accounts sync settings; `.nerds` files transfer settings without an account.
See [account setup and privacy](docs/accounts.md). Location stays on-device.
First-party analytics record sessions, station views, and control actions with
a random browser ID, coarse device category, and referring hostname. No location,
search text, full referrer URL, raw IP address, or raw user-agent string is stored
in analytics. Events are kept for 365 days in `STATE_DIR/analytics.sqlite`,
separate from fleet data. Public aggregates are available at `stats` under the
app base (`/stats` in production); browser counts are estimates. Collection
starts at deployment with no historical backfill.

Browser storage holds per-station direction and line preferences, a station
catalog, and snapshots for every favorite plus eight recent nonfavorites when
space permits. Favorites preload immediately and refresh every 30 seconds; the
selected station refreshes every 10 seconds. Fetching pauses while hidden or
offline. Nonfavorite snapshots are evicted first when storage fills.

The native SwiftUI client uses the same HTTP contracts, with on-device location,
preferences, cached boards and trips, and saved rides. It uses Apple frameworks and the pinned Google Sign-In SDK for optional accounts. See [the native feature and validation matrix](docs/ios.md).

### PATH

The station picker includes all 13 PATH stations, separately labeled `(PATH)`, with
New Jersey search, favorites, nearby sorting, and the four regular routes plus
JSQ–33 via Hoboken. Coordinates come from the [PATH GTFS feed](https://rapid.nationalrtap.org/GTFSFileManagement/UserUploadFiles/14843/PATHGTFS.zip).
The server polls the [Port Authority RidePATH feed](https://www.panynj.gov/bin/portauthority/ridepath.json)
every 15 seconds with the same cache, backoff and stale-data handling as subway feeds.
RidePATH has no feed timestamp, so the newest `lastUpdated` stands in for one, or the
fetch time when a response lists no trains. If that value goes down, usually because the
newest train dropped out, the server rejects the response as it would a subway regression:
it keeps the held snapshot, reports a feed error to clients and backs off polling. Only
the health status tolerates this, and only when the response is at most 180 seconds old,
the held snapshot has trains and is not future-dated, and no other failure is outstanding.
Arrival times use each estimate's upstream `lastUpdated`, never the time fetched.
PATH estimates are station-specific: the source does not link journeys or supply
tracks, car assignments, positions, onward stop predictions, or service alerts.
PATH boards do not display MTA alerts or MTA equipment status as PATH data.

### NJ Transit light rail

The catalog includes 62 distinct NJ Transit light rail stations: Hudson–Bergen
Light Rail (24), Newark Light Rail (17), and River LINE (21). Search by system
name, HBLR/NLR, municipality, or the published station ID; favorites, station
paging and nearby sorting work as usual. Names distinguish these stations from
nearby PATH stations. The route badges represent the three systems, not individual
branch service patterns.

With server credentials configured, these stations use the authenticated NJ Transit
bus G2 feed for explicit live predictions and actual vehicle GPS reports. Static
GTFS supplies identities only; no timetable arrivals or inferred movement are
shown. Prediction and GPS freshness are independent, with a 60-second live window.
The server saves only each vehicle's latest reported position across restarts.
Without credentials, the station directory and official NJ Transit links remain
available. See [NJT setup and coverage](docs/njt.md) for details.

Station IDs, system membership and coordinates were imported on 2026-09-21 from
[NJ TRANSIT GIS's light rail station layer](https://services6.arcgis.com/M0t0HPE53pFK525U/arcgis/rest/services/NJTransit_Light_Rail_Stations/FeatureServer/0).
The bundled file is `data/njt-light-rail-stations.json`; coordinates are station
vicinity points, not entrances. Display names expand abbreviations and use
Harsimus Cove, Warren Street/NJIT and Trenton Transit Center. No live accessibility
claim is inferred from this dataset. The daily MTA catalog refresh preserves these
stations and PATH stations.

## Automated deployment

Production pushes and manual runs deploy through the self-hosted Mac runner. See [GitHub Actions deployment](docs/github-actions-deploy.md) for triggers, dry runs, runner management, backups, and verification.
