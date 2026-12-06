## Architecture

In `readWorks`, apply the inclusive SQL predicate `rowid BETWEEN -9007199254740991 AND 9007199254740991` along with `state = 'blocked'`, before the ORDER BY and LIMIT. SQLite evaluates the predicate on its integer rowid, before node:sqlite materializes selected columns as JavaScript numbers. Reuse the same predicate in initial and cursor pages; retain the existing ordering and the current numeric cursor encoder, decoder and bound parameters.

This intentionally omits out-of-range rows and does not manufacture comparable keys through rounding or clamping. The existing keyset cursor is still not a snapshot; concurrent changes may affect a walk. The source may be `available` even if all rows were excluded. This change does not report the number excluded because adding a response field changes the API schema and is outside this scope. Real unreadable database errors retain the existing fallback.

Out of scope: a different selected column containing an SQLite integer outside the JavaScript safe range can still make node:sqlite throw, and the endpoint can still report unavailable; this candidate addresses rowid only.

## Components

- `tools/ghub-dashboard.mjs`: restrict eligible rowids in both query paths.
- `tools/ghub-dashboard.test.mjs`: exercise actual HTTP and real temporary SQLite databases.
- `README.md`: disclose the exclusion alongside the existing ordering documentation.

## Data Model

No schema or cursor format change. Both signed safe limits are inclusive; SQLite's remaining signed 64-bit rowids are outside this view.

## Test Strategy

| Scenario | Test | Type |
|---|---|---|
| Mixed safe and unsafe rowids | DASH-020 mixed source | HTTP and SQLite |
| All rowids unsafe | DASH-020 all excluded | HTTP and SQLite |
| Equal keys, boundaries and null timestamps | DASH-020 keyset walk | HTTP and SQLite |
| Previously encoded safe numeric cursor | DASH-020 old cursor | HTTP and SQLite |
| Unreadable database | Existing DASH-003 test | HTTP |
| Exclusion disclosure | README inspection | Documentation |

Fixture inserts use BigInt values so SQLite receives exact signed integers. Page tests hold the fixture unchanged; they do not establish snapshot behavior under concurrent writes. RED evidence must be collected before production changes.

## Dependencies

No new dependency. Requires the existing Node.js `node:sqlite` support.

## Migration

No database or cursor migration. Existing safe cursors remain valid; unsafe rows are not displayed.

## Rollback

Revert the change's commit and redeploy the previous dashboard version using the existing service procedure. No database or cursor rollback is needed. The previous behavior can again report the works source as unavailable if the query encounters an out-of-range rowid.
