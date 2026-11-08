# NJ TRANSIT Light Rail

The server connects Hudson–Bergen Light Rail, Newark Light Rail, and River LINE
through NJ TRANSIT's official bus G2 GTFS-RT product. Static GTFS from that same
product supplies route, trip, stop, and destination identities. Public rail GTFS
and rail GTFS-RT use different identities and must not be mixed with this source.

## Configuration

Set `NJT_USERNAME` and `NJT_PASSWORD` in the server environment or the ignored
repository-root `.env`. Normal server startup loads that local file. These values
must never use `VITE_` prefixes or appear in native configuration, app exports,
URLs, browser storage, or logs. `NJT_ENABLED=0` disables the integration and keeps
all 62 stations available as an external departure directory.

Run `npm run njt:check` to authenticate, read the product's static identities,
fetch trip updates and positions separately, exercise station boards, and verify
that the latest positions restore from disk. The JSON report and isolated cache
are written under ignored `artifacts/`. An empty successful feed is not proof of
live prediction coverage or lack of service.

The production API server needs these credentials too. Installing the iOS client
alone cannot enable a server-side feed. The app and widgets consume the existing
station-board API; credentials stay on the server.

## Predictions and Positions

Only explicit realtime arrival or departure timestamps populate arrival boards.
`NO_DATA`, skipped stops, canceled trips, and rows without an actual prediction
are excluded. Static scheduled times never fill a gap in realtime data. Live
predictions remain usable when vehicle positions are unavailable, and fresh GPS
positions do not establish that arrivals are live.

NJT predictions and GPS observations use a 60-second live threshold. Older
predictions become last estimates and positions become last known. Positions
older than five minutes are hidden from current-location displays. The source
observation time, rather than the last fetch or app restart, determines age.
Existing MTA freshness rules retain their 90-second threshold.

The server polls trip updates and positions independently every 30 seconds,
refreshes static identity data daily, reuses authentication tokens, and applies
bounded backoff on errors. Latest actual vehicle observations persist atomically
under `STATE_DIR` (or `state/`). Each provider/system/vehicle has one retained
observation, with its trip identity and original source timestamp. Invalid
coordinates, regressing timestamps, and ambiguous trip joins are rejected.
No movement history or schedule-based position interpolation is generated.

The station board can show reported vehicles for its light rail system even when
there are no station predictions. Coordinates describe actual GPS observations;
stop names appear only when reported stop identities can be resolved. A recent
GPS observation does not establish that a vehicle is carrying passengers or
still operating its assigned trip.

## Station Identity

Catalog stations use NJ TRANSIT GIS station codes. A bus G2 stop joins a station
when its `stop_id` or `stop_code` equals that code, or through an explicit alias in
`server/njt.ts`. Names and coordinate proximity are never used. The 2026-10-11
static archive needed two aliases: `30540` is Silver Lake (catalog `30761`), and
`31061` is the Newark Penn arrival platform (catalog `30771`). Via-Penn and Broad
Street trips depart from `31061`. Without these aliases, the Silver Lake board
stayed empty and Newark Penn lost those departures even when the feed carried
times. A test replays every light rail stop referenced by that archive and
expects departures on all 62 boards.

## Coverage and Diagnostics

`/api/v1/health` reports NJT independently from MTA and PATH. Prediction access,
position access, static identity readiness, and position-cache errors must be
assessed separately. Existing station IDs remain stable for favorites.

`njt.counts.predictionFeed` and `njt.counts.positionFeed` explain the latest feed
this process accepted. They are `null` after a restart until the first successful
poll. A rejected feed keeps the previous counts along with the previous snapshot.

Every trip update entity in `predictionFeed` falls into exactly one bucket, so
`tripUpdates` equals the sum of the buckets:

- **`accepted`**: the entity produced a train.
- **Drop reasons**: otherwise the entity counts under its first failed check, in this
  order:
  - `unknownTrip`: the `trip_id` is not a static light rail trip. Bus trips land here.
    `unknownLightRailTrip` is the subset that still declares `HBLR`, `NLR` or `RvLN`.
  - `canceled`: `is_deleted`, `CANCELED` or `DELETED`.
  - `routeMismatch`: a declared `route_id` differs from the static route.
  - `invalidTimestamp`: the entity timestamp is invalid. The server rejects the whole
    feed in this case, so health always reports 0.
  - `noPredictedStops`: the entity passed every check above but kept no stop.

Stop counts cover only the stop updates of entities that passed every entity check.
Each stop counts once, as `predictedStops` or under its first failed check: `noData`,
`skipped`, `unmappedStop`, `noTime` (no arrival or departure time, for example
delay-only), then `past` (the time is not after the fetch). `stopUpdates` is the
total. `entities` counts every feed entity, including non-trip-update entities.

`positionFeed` uses the same rules for each vehicle entity. Each one counts as
`accepted` (a newer latest observation was retained), `notNewer`, or its first
failed check: `deleted`, `notLightRail`, `routeMismatch`, `invalidVehicle`,
`invalidTimestamp`, then `invalidCoordinates`.

### One-shot capture

`scripts/njt-capture.ts` is a read-only diagnostic for empty boards. It makes
exactly one `authenticateUser` call, then calls `getTripUpdates` and
`getVehiclePositions` once each. `getGTFS` is called once only with `--static`;
otherwise the capture reads `<state-dir>/njt-live-static.json`. It refuses any
repeated or unlisted request, writes nothing, and prints a JSON summary to stdout.
The summary covers header timestamps, entity counts, and the drop counts described
above, overall and per route. It also includes schedule relationship histograms,
time field presence, and up to five samples per route. Samples contain only IDs,
relationships, integers, and times.

```sh
node_modules/.bin/tsx --no-cache --env-file-if-exists=.env scripts/njt-capture.ts [--static] [--state-dir <dir>]
```

The capture uses the server's logic (`acceptTripUpdates` and `assessPosition`) on a
single snapshot, starting from an empty baseline. Its counts are what a freshly
started server would report for its first poll of that feed. A running server
compares each feed with what it already retains, so two differences are expected:

- A vehicle observation the server already holds is `notNewer` in health but
  `accepted` in the capture.
- A trip timestamp that regresses against the server's retained trains is visible
  only to the server.

The counts describe the assessed feed, not a committed snapshot. If the server
would refuse the whole feed, for example because a known trip is timestamped more
than 60 seconds ahead or regresses within the feed, `tripUpdates.error` carries the
server's reason and the command exits non-zero. Accepted trips in that feed would
not be published.

Every string value that contains a credential or the token is withheld whole,
however short the secret. Numbers and object keys, which are fixed schema names or
enum labels, are never altered. Each token is minted separately, and NJ TRANSIT
may limit how many can be minted. A new mint might also invalidate the token the
server is using, and the server waits up to three hours before minting again. Run
the capture only when an explanation is needed.

The initial authenticated check verified two River LINE vehicle positions and
all three systems in the bus G2 static archive. Newark trip updates contained
`NO_DATA`; HBLR observations and River LINE predictions were absent. Actual
upstream coverage can change by service period. The implementation handles all
three systems, while the UI reports the data actually received and preserves
links to official departures, schedules, and service alerts.

### Daytime evidence: November 7, 2026

On Saturday, November 7, 2026, light rail was in service, yet all 62 production
boards were empty. One capture at 11:55 AM Eastern (`scripts/njt-capture.ts`, header
age 18 seconds) located the cause upstream, not in our joins:

- **Trip updates**: 818 entities. 806 were bus trips, which carried 31,839 stop
  updates with predicted times. The other 12 were light rail (NLR 6, River LINE 6,
  HBLR 0), and every one was an exact static trip match. All 225 light rail stop
  updates were `NO_DATA` with no arrival or departure times. That left no predicted
  stops and no stations with predictions. Health would have shown `accepted: 0`,
  `noPredictedStops: 12`, and `noData` equal to `stopUpdates`, with no
  `unmappedStop`.
- **Vehicle positions**: 761 vehicles, all `notLightRail`. The feed carried no
  light rail GPS.

The same capture showed Silver Lake (`njt-lr-30761`) unmapped in the production
identity. Live NLR trips listed `30540` and `31061`, so the station aliases above
were needed even before predictions return. A sanitized subset is kept in
`test/fixtures/njt-g2-light-rail-2026-11-07-capture.json`. The capture used one
separate token mint, and the server kept polling without authentication errors.
