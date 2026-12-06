## Why

On non-UTC hosts offset-less timestamps are ordered by one instant and returned as another.

## What Changes

- Render SQLite-parseable work timestamps from the same SQLite instant as the order.
- Keep the prior JavaScript fallback for values SQLite cannot parse.
- Add real HTTP regression coverage and describe the UTC interpretation.

## Capabilities

### Modified Capabilities

- `dashboard-utc-offsetless-18`: response timestamp matches the SQLite sort instant.

## Impact

Only the local works response and its tests and documentation; no source data or service configuration changes.
