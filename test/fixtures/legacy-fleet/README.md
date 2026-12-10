# Temporary native UI compatibility fixtures

These static V2 pack archives are test-only. They were generated using the former
server exporter at base revision `2305cd65` from a disposable SQLite database:
five synthetic R211A cars (4145–4149), one synthetic L train observation at the
recorded fixture time, and a synthetic roster import dated 2026-09-06. The 7-day
and 30-day variants differ only in the history window. Each manifest describes
the exact archive length, SHA-256, record counts and expanded length.

The native iOS UI runner opts into these fixtures to test the unchanged client
workflow until the mobile download removal lands. The fixture-only server
simulates a short prepare/poll sequence for 30 days so loading progress remains
observable. It does not invoke SQLite, generate artifacts, accept arbitrary
selections, or read runtime state. The production server and default fixture API
always return the retirement contract instead. Remove these files and the opt-in
harness together with the legacy download UI tests.
