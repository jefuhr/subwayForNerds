# Fleet data and operations

The fleet browser is a separate, optional read model. It does not participate in
departure requests or delay train-feed startup. It uses `node:sqlite` in a worker
thread; Node 22.13 or newer is required (SQLite is experimental on Node 22).

## Coverage

`data/fleet-roster.base64` is a gzip/base64-encoded snapshot of the complete NYCT
Open Data inventory, including retired records and source duplicates. Its JSON
contains `date` (retrieval date) and `rows` (unmodified source records). Decode it
with Node's `gunzipSync` for inspection. The source is
https://data.ny.gov/resource/kir5-i9xt.json. A daily background import updates it
in the database, not in the repository. Failed/truncated imports preserve the
previous inventory. The monthly inventory is not an operational train census.

The source contains reused numbers, duplicated records, and contradictory class
and lifecycle fields. Namespace, equipment family and number identify distinct
roster records; conflicting records remain separate and are flagged. R160A/B
reports match the source's R160 family. No other class conversion is assumed.
Do not strip retired-number suffixes or merge converted cars without evidence.
Source assertions are retained independently of the display record.

`data/fleet-supplement.json` supplies source-linked SIR, work and museum records,
documented links, and route-based home-yard estimates. Its dates are review dates
unless a note explicitly supplies the historical event date. Initial supplemental
coverage is 75 R211S cars, 28 R156 locomotives and 29 preserved vehicles; it is NOT
a complete work/museum/SIR historical roster. Additional classes require verified
number ranges and provenance, not fabricated rows. Historical museum-condition
notes do not establish a current location. Yard rules are estimates from published
maintenance assignments, not evidence that a car entered a yard. A/C are deliberately
unmapped because multiple facilities make a single route-based estimate ambiguous.
Documented R143 and R188 class-wide yard assignments can supply estimates even for
cars never observed here. Conflicting class/route hints produce unknown, not an
arbitrary choice.

All imported identities are searchable. An explicit lifecycle filter includes
retired/scrapped records. Ambiguous records are not silently discarded. A car
never seen by this server says “Never observed”; history begins with collection,
not the car's entry into service.

## Collection and retention

The existing Helium poller supplies car lists, joined to GTFS by operations ID,
route and freshness. Conflicting simultaneous car claims suppress the entire
affected formation. Reported order does not identify the leading car. A physical
formation's stable ID depends on membership; order is stored in observations.
Documented permanent sets are separate from observed operating consists.

Current reporting requires an unambiguous association in the latest processed
snapshot and timestamps no older than 90 seconds. Startup restores historical
observations but never labels them current until new reports arrive. Feed loss
does not prove inactivity. Location report timestamps are distinct from car/trip
association timestamps. Predictions without vehicle reports say “next reported
stop,” not “at.”

Changes of station/status, route, order or trip generate events. Repeated polls
update the latest report without duplicating unchanged history. Events are shared
between member cars and kept for seven days. Latest reports and source assertions
are retained indefinitely. Detail responses show up to 200 matching events from
the previous seven days, including events at the cutoff.
Historical formations remain queryable after their members change assignments.
At startup and daily, cleanup deletes older events and their car links in
independent batches of up to 1,000 events. If a batch takes more than 250 ms,
the next batch uses half as many events, down to one event. The worker yields
between commits and processes queued observations in order. Fleet history is
best effort while the database is unavailable. The service retries SQLite busy,
locked and full errors up to three total attempts. Other write errors and
exhausted retries discard the affected snapshot. The service holds at most
eight pending snapshots in addition to one in-flight write. At capacity it
drops the oldest pending snapshot to keep the newest state. Feed and board
processing continue without waiting for fleet writes. Empty refreshes clear
current reporting in memory without entering the write queue.
Batch sizing limits the amount of work per commit. Synchronous storage
operations can still take longer than the target. An initial purge of about
7 million expired events requires at least about 7,000 delete commits. Each
batch-size reduction increases the total number of commits.

## Storage, backup and recovery

The database is `STATE_DIR/fleet.sqlite` with WAL and foreign keys enabled.
Never package it into a release or replace it with the seed. Seed import runs only
when no roster has been imported. Schema version 1 is recorded in `migrations`;
unsupported versions must fail the fleet worker without affecting departure APIs.

Create a consistent backup while the service runs:

```sh
npm run fleet:db -- backup state/fleet.sqlite /absolute/path/fleet-snapshot.sqlite
npm run fleet:db -- check /absolute/path/fleet-snapshot.sqlite
```

Both commands require the version 1 fleet tables and a clean integrity check.
Backups require Node.js 22.16 or newer. The destination must not exist, and
neither may a file with its name plus `-wal`, `-shm` or `-journal`, because SQLite
would replay that file into the new database. A backup copies the pages of one
source snapshot, including committed WAL content and free pages, so it needs
space for the full database plus 2 GiB on the destination filesystem. Copying
only a live `.sqlite` file does not include the WAL.

The copy is written to a private `.fleet-backup-*` directory beside the
destination, made standalone, synced and checked, and only then linked to the
requested path. Damaged source pages are copied unchanged, so checking the copy
also checks the source snapshot. If publishing fails, for example on a filesystem
without hard links, the command exits with an error and prints where it kept the
verified copy. That copy can be used as the input of another backup.

Give each backup a new, empty destination directory that nothing else writes to
until the command has finished:

```sh
mkdir -m 700 /absolute/path/fleet-2026-01-31
npm run fleet:db -- backup state/fleet.sqlite /absolute/path/fleet-2026-01-31/fleet.sqlite
```

The command refuses an existing destination and one inside a `.fleet-backup-*`
directory. It also exits with an error if it finds that the private copy, the
destination or its sidecar names changed before it finished. These checks catch
accidents, but separate file operations cannot be made atomic. A process that
replaces files in the private directory, or adds sidecars after the last check, can
still damage the result. Trust a backup only if the command succeeded.

An open read snapshot prevents the live WAL from being reused. Only one backup or
check can read a live database at a time, enforced through an empty
`fleet.sqlite.read-lock` file beside it. Never delete that file. The source is
read in a separate process that is killed when:

- the live read takes `SFN_FLEET_DB_LIVE_READ_SECONDS` (default 1200)
- the active frames in the live WAL exceed `SFN_FLEET_DB_WAL_LIMIT_MB` (default
  512), or the WAL cannot be measured
- the reader runs for `SFN_FLEET_DB_JOB_SECONDS` (default 3600), including the
  verification of the copy but not the final linking and cleanup
- the command receives `SIGINT`, `SIGTERM` or `SIGHUP`

The WAL limit is also checked before the source is opened. SQLite versions before
3.51 cannot report frame counts, so the whole WAL file counts as active. Limits are
sampled four times per second and are not hard caps. For a backup, the live read
ends when the copy is complete and its verification does not hold the live
database open. `check` holds a live database open for its whole integrity check,
so back up first and run routine checks on the backup. Event cleanup can defer
until its next daily run if it overlaps a live read.

`SIGKILL` cannot be handled. It leaves the private directory behind. An orphaned
backup reader exits at the next step of its copy, but an orphaned `check` can hold
its snapshot until the integrity check returns. New reads are refused until then.
Later backups to the same directory report leftover directories with their size
but never remove them. Confirm that no backup is running before deleting one.

To restore, stop the subway service
when deployment is explicitly authorized, preserve the existing state directory,
and use the backup command with the snapshot as input and a fresh database path
in a new state directory. Point `STATE_DIR` there and restart. Do not overwrite or
delete the original database/WAL files. Existing JSON feed caches are optional.

Before each delete, cleanup checks free space on the state filesystem. It
preserves the 2 GiB state reserve plus 256 MiB for ingest and at least 64 MiB
for the next batch. The batch allowance grows when measured WAL growth warrants
it. Cleanup defers when free space falls to that threshold, a growing WAL stops
making checkpoint progress, or checkpoint work is already backed up. Before
backfill, it also checks for projected growth of the main database file. A
checkpoint that would draw into reserved headroom reports `checkpoint-low-space`,
including on runs with zero expired events. The next scheduled cleanup rechecks
these conditions and can resume from the oldest remaining expired event.

Set `SFN_FLEET_DEFER_CLEANUP=1` before starting the service to defer both the
startup cleanup and scheduled runs for that process. Fleet ingest and the fleet
API continue running. Graceful shutdown stops the purge at a commit boundary
and drains queued observations. Remove the flag and restart when the purge can
resume. Confirm a pre-trim backup before deploying or re-enabling cleanup.

The fleet connection configures a 64 MiB journal size limit for WAL reuse and
attempts a `TRUNCATE` checkpoint after cleanup when there is headroom. SQLite
3.51 or later can sample active WAL frames without backfill. A passive
checkpoint reports frame progress on older SQLite builds and can clear a
backlog once a reader releases its snapshot. More than 16 MiB of frames still
pending after that attempt defers the purge. A fully checkpointed WAL can be
reused regardless of its allocated size. Deleted events free pages inside
`fleet.sqlite` for reuse. A separate compaction is required to reduce the main
database file size.

`/api/v1/fleet/health` reports database initialization/errors independently of
train-feed health. `lastCheckpoint` gives the latest checkpoint result
in this process, with `busy` (1 when blocked), `logFrames`, `checkpointedFrames`,
and an ISO 8601 `ranAt` timestamp. It is null when the worker is unavailable or
has yet to record a checkpoint result. `walSizeBytes` is the last sampled WAL
file size, with zero for a missing WAL and null when unavailable. `sampledAt`
dates the cached worker sample. The probe serves that sample immediately even
if a database operation is in progress. `cleanup` gives its current or latest
state, the reason for a deferral, batch progress as `deletedEvents`, and the
oldest remaining expired Unix timestamp as `oldestExpiredAt`. `trimFinished`
indicates whether the latest check found zero events older than the run's
cutoff. It is null until that check returns. `walTruncated` is true when the
run's truncate checkpoint succeeds, false when the checkpoint returns without
truncating, and null if the run has no checkpoint result. A `completed` cleanup can
have `trimFinished: true` and `walTruncated: false` when a reader blocks
truncation. `walSizeBytes` can rise again after a successful truncate as new
writes arrive. A failed cleanup sets `cleanup.error` and a subsequent
successful run clears it. A failed queued
observation sets `observationError` until a subsequent observation succeeds.
`droppedSnapshots` counts non-empty submitted batches discarded in this process.
`droppedObservations` counts the individual train or consist observations
within those batches. Empty refreshes do not increment either counter.
`lastDropAt` gives the latest drop time in UTC. Drops can occur on failed
writes, queue overflow, or when a worker failure or shutdown leaves the queue
unwritable.
API failures are isolated to fleet requests. Migration and backup tests use
temporary databases, never the production state directory.

## Interfaces

- `GET fleet`: `q`, `view=groups|cars`, `category`, `status=reporting|unreported`,
  `equipment`, `route`, `yard`, `retired=true`, `page`. Pages contain at most 100
  groups, with all member car identities searchable. Unknown categories match none.
- `GET fleet/cars/:id` and `GET fleet/consists/:id`: URL-encoded stable identity,
  provenance, latest reports and seven-day history. Missing identity returns 404.
- `GET trips/transfers?key=…&stopId=…&sequence=…`: unique stop visit, incoming
  arrival (explicit departure fallback), connections in the following 30 minutes,
  raw gaps, and freshness. An ambiguous or removed visit returns an explanation.

These endpoints live under the existing `/subwaysForNerds/api/v1` prefix. None
fetch upstream data on request. Fleet inventory and detail share one read-only
process with one active read, four distinct waiting reads and at most 32 live
subscribers. Saturation, read deadlines and WAL pressure return `503` with
`Retry-After: 1`. At 16 MiB of active WAL frames with pending
backfill, reads pause while the writer attempts a zero-busy-timeout checkpoint
subject to its disk headroom guard. Fully backfilled or reused WAL space can
remain allocated without blocking reads when SQLite reports frame counts.
Checkpoint retries back off to eight seconds and expose the last blocking
reason in fleet health.

Set `SFN_FLEET_READ_DEADLINE_MS` in the server environment to a decimal integer
from `1000` to `30000` milliseconds. The default is `3000` when the value is
missing or invalid. For example, set `SFN_FLEET_READ_DEADLINE_MS=15000` before
starting the service to allow up to 15 seconds per attempt. The deadline starts
when a snapshot attempt is sent to the reader, after the initial writer wait.
A snapshot retry starts a new deadline. On timeout, only subscribers to that
read receive `503`. Waiting reads continue on the replacement reader.

The reader has a 12 MiB V8 old-generation limit, a 1 MiB semi-space setting and
an 8 MiB SQLite heap limit. A reader above 64 MiB RSS at an idle boundary is
recycled before it can take another job. Reader readiness is reflected in fleet
health. Read deadlines, client aborts and planned memory recycling do not consume
the failure budget. After three failed restarts, the next request after a
30-second cooldown can reopen the reader. The deprecated `Departure.onward`
payload remains for existing clients; the comparison UI and ranking logic are removed.

No deployment is part of this change.

## Retired native fleet downloads

The server no longer creates or distributes offline fleet snapshots or packs.
Automatic board and trip saving, live fleet search and details, and the operational
database and backup procedures above are unaffected.

Legacy clients receive terminal, non-cacheable JSON responses at the configured API base:

- POST `fleet/offline/v2/packs`, GET `fleet/offline/v2/packs/:jobId` and
  GET `fleet/offline/manifest`: HTTP 410.
- GET/HEAD `fleet/offline/v2/artifacts/:id.jsonl.gz` and
  `fleet/offline/snapshots/:id.sqlite[.gz]`: HTTP 409, so older Android clients
  do not interpret a retired download as an expired artifact and prepare a new pack.

The legacy `fleet/health` offline fields report unavailable with null metadata
and errors. No retired route reads artifacts or starts a worker. Existing
`STATE_DIR/fleet-offline/` and `STATE_DIR/fleet-offline-v2/` directories are
left untouched for rollback; reclaiming them requires a separate operational
decision. Never delete the live SQLite database or its WAL files.

Older apps may still display download controls and browse previously installed
fleet data. The new server rejects new preparations, updates and downloads.
The native UI and local-storage migration are separate changes. During that
transition, the iOS UI and HTTP import harnesses use static, synthetic legacy
pack and snapshot fixtures in their explicitly opted-in loopback fixture mode;
production routes always return the retirement responses.

## Local validation

Run `npm run check` and `npm run test:browser`. The browser suite uses recorded
feeds, a frozen clock, synthetic car assignments, and a temporary fleet database.
No live upstream service is required. Mobile keyboard tests simulate the visual
viewport; they do not replace testing Safari and SwiftKey on an actual iPhone.

`npx tsx scripts/benchmark-fleet.ts` measures localhost departure responses with
the fleet worker idle versus ingesting 100 synthetic ten-car consists every
200 ms (production polls every 10 seconds). It alternates three phases of 800
requests at concurrency eight. A local run on 2026-09-06 measured median p95
5.94 ms idle versus 6.17 ms loaded (+3.9%). This is a development-host regression
check, not a production-device/network latency guarantee.
