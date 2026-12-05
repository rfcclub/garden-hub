# Implementation Plan: dashboard-safe-rowid-20

## Task 1: Reproduce and plan

- [ ] Capture the HTTP RED and exact SQLite error with a temporary database on the unchanged baseline.
- [ ] Review intent, spec, design and this plan; run `orca gate-plan dashboard-safe-rowid-20` and retain its actual verdict before production changes.

## Task 2: Add regression tests before production changes

Files: `tools/ghub-dashboard.test.mjs`.

- [ ] Insert exact BigInt rowids at both safe boundaries (-9007199254740991 and 9007199254740991), their adjacent unsafe neighbors (-9007199254740992 and 9007199254740992), and SQLite's signed 64-bit extremes; keep those rows blocked.
- [ ] Assert a mixed source is available, unsafe rows are excluded and eligible rows survive the page limit.
- [ ] SC-2: Across unchanged pages, walk one-row and multi-row pages over same-key issue/timestamp ties and null-timestamp rows. Assert each safe numeric boundary row is reachable exactly once, in the expected order, alongside all other eligible rows; assert neither unsafe boundary neighbor appears.
- [ ] Submit a manually encoded existing numeric cursor and assert the existing position is respected.
- [ ] Assert an all-unsafe source is available and empty; retain the existing unreadable-source test.
- [ ] Run `node --test --test-name-pattern='DASH-020' tools/ghub-dashboard.test.mjs` and capture actual failing assertions before production changes.

## Task 3: Filter before limiting and document the limitation

Files: `tools/ghub-dashboard.mjs`, `README.md`.

- [ ] Add the inclusive safe rowid predicate to both initial and cursor query paths without changing cursor serialization or ordering.
- [ ] Explain the intentional exclusion in the works endpoint documentation. Note that an out-of-range integer in another selected column can still make the source unavailable.
- [ ] Run the focused tests again and re-run the exact HTTP reproduction.

## Task 4: Verify and record

### Verification bridge added after the initial candidate

- [ ] Exercise each of the seven specified scenarios in a separate Node test under `tests/dashboard-safe-rowid-20/specs/`, including the documentation and unreadable-source cases.
- [ ] Map each scenario to its own Vitest assertion. Require an exact executed Node subtest and consistent TAP totals; reject unmatched selections, skips, timeouts, process errors and malformed reports as infrastructure failures. Retain a negative control for the Node unmatched-selection behavior.
- [ ] Run the test-only bridge against the candidate and the unchanged base; inspect the child TAP to distinguish endpoint assertions from setup or documentation failures. Run `orca verify` with base replay and explicit test-only harness paths if supported, retaining the actual result and any limitations.

- [ ] Run the existing dashboard suite and repository test script, and the repository build if one is defined; record outputs and exit codes.
- [ ] Run `orca verify dashboard-safe-rowid-20` and `orca gate-code dashboard-safe-rowid-20`; retain exact reports and limitations.
- [ ] Run `graphify update .` after changing source and record the result.
- [ ] Record the exact base, diff hash, RED/GREEN outputs, tests, gates, and untested limitations. Do not publish, install, deploy, or archive.

### Port to the current dashboard

- [ ] Replay the endpoint regression on the current base before applying the filter.
- [ ] Verify the needs-the-owner queue continues to include qualifying rows with large rowids while the works endpoint excludes them. Document this difference.
- [ ] Re-run the suite and gates on the resulting diff; earlier isolated verdicts do not establish the result for this port.
