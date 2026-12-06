## Why

A single blocked row with an out-of-range SQLite rowid currently causes a readable works source to be reported unavailable.

## What Changes

- Exclude rowids outside the safe-integer range before keyset pagination.
- Keep existing safe numeric cursors and document that excluded rows are not shown.
- Add HTTP regression coverage for both range boundaries, ties, null timestamps, and existing cursors.

## Capabilities

### Modified Capabilities

- `dashboard-safe-rowid-20`: the works page stays available while excluding rows that cannot be represented by the existing cursor.

## Impact

The works query and its tests and documentation change. No database migration, new cursor format, deployment, or live service change is included.
