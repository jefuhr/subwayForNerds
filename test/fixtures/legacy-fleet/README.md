# Temporary native download compatibility fixtures

These static V2 pack and V1 snapshot archives are test-only. They were generated
using the former server exporters at base revision `2305cd65` from a disposable SQLite database:
five synthetic R211A cars (4145–4149), one synthetic L train observation at the
recorded fixture time, and a synthetic roster import dated 2026-09-06. The
Everything 7-day and 30-day variants differ only in the history window.
The 7-day R211A variant records that exact equipment selection. The V1 snapshot
was generated from the same synthetic source using the former V1 exporter and
includes its matching manifest and hash-named SQLite gzip file. Each manifest describes
the exact archive length, SHA-256, record counts and expanded length.

The native iOS UI runner and documented HTTP import checks opt into these fixtures
with `FIXTURE_LEGACY_FLEET=1` until the mobile download removal lands. The
`snapshot/` directory also supports `SFN_FIXTURE_SNAPSHOT_DIRECTORY` for the
no-HTTP native import test. The fixture-only server simulates a short prepare/poll sequence for 30 days so loading progress remains
observable. It does not invoke SQLite, generate artifacts, accept arbitrary
selections, or read runtime state. The production server and default fixture API
always return the retirement contract instead. Remove these files and the opt-in
harness together with the legacy download UI and HTTP import tests.
