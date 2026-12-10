# Temporary native download compatibility fixtures

These static V2 pack and V1 snapshot archives are test-only. All were generated
using former server exporters at base revision `2305cd65` with disposable
SQLite databases, never runtime state.

- The Everything 30-day pack is generated from the same recorded-feed fixture
  and checked-in roster/supplement as the original iOS loading-bar tests, with
  one synthetic consist observation at the recorded fixture time. Its full
  8,442-car, 540,523-byte archive preserves the base test's visible summary,
  archive size, estimated saved size and import workload. This fixture replaces
  the five-car 30-day archive after QA identified a viewport regression.
- The Everything 7-day and R211A 7-day packs and the V1 snapshot use a small
  synthetic roster of five R211A cars (4145–4149), one synthetic L train
  observation at the recorded fixture time, and a synthetic roster import dated
  2026-09-06. The R211A pack records that exact equipment selection. The V1
  snapshot includes its matching manifest and hash-named SQLite gzip file.

Each manifest describes the exact archive length, SHA-256, record counts and
expanded length.

The native iOS UI runner and documented HTTP import checks opt into these fixtures
with `FIXTURE_LEGACY_FLEET=1` until the mobile download removal lands. The
`snapshot/` directory also supports `SFN_FIXTURE_SNAPSHOT_DIRECTORY` for the
no-HTTP native import test. The fixture-only server simulates a short
prepare/poll sequence for 30 days so loading progress remains observable. It does not invoke SQLite, generate artifacts, accept arbitrary
selections, or read runtime state. The production server and default fixture API
always return the retirement contract instead. Remove these files and the opt-in
harness together with the legacy download UI and HTTP import tests.
