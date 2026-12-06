## Architecture

Retain `julianday(updated_at)` as the authoritative sort key. For string values with a finite SQLite sort key, convert that key to epoch milliseconds with `Math.round((updated_jd - 2440587.5) * 86400000)` and render it with JavaScript's `toISOString()`. This avoids SQLite `strftime`'s negative-year representation, which is not the extended ISO year spelling produced by JavaScript. For values SQLite cannot parse, retain the existing JavaScript fallback; non-string and null values retain their previous null output.

The conversion represents the SQLite key at millisecond precision; it does not assert a general rule for how SQLite parses extra fractional digits. For the locally measured Node v26.5.0 / SQLite 3.53.3, `.1235` and `.9996` at the tested positions have different boundary behavior, and both are covered by endpoint tests. A deterministic 50,000-value local control comparing epoch conversion with SQLite formatting for nonnegative years found no mismatches; that is sampled evidence, not an exhaustive proof.

## Components

- `tools/ghub-dashboard.mjs`: works query and response mapping.
- `tools/ghub-dashboard.test.mjs`: real HTTP over temporary Unix socket and SQLite fixtures.
- `tests/dashboard-utc-offsetless-18/`: test-only Vitest bridge that executes the named Node HTTP tests and checks the child exit and exact TAP case names, results, and totals.
- `README.md`: document SQLite's UTC interpretation.

## Data Model

No database or response schema changes. The response continues to contain ISO UTC strings or null.

The normalized-instant guarantee applies to stored TEXT values. SQLite may parse a non-TEXT value, such as a BLOB containing timestamp bytes, for ordering; the existing serializer still emits null for that value. A parseable BLOB can therefore be ordered among dated rows while displaying null. This compatibility boundary is intentional and no source data is changed.

## Test Strategy

| Scenario | Test | Type |
|----------|------|------|
| Offsetless timestamp on non UTC host | DASH-021 | HTTP integration, RED then GREEN |
| Explicit offsets and fractions | DASH-013 and DASH-022 | HTTP integration |
| Unparseable SQLite timestamps | DASH-023 | HTTP integration |
| One-row pagination | DASH-021 and DASH-014 | HTTP integration |
| SQLite-supported non-ISO strings | DASH-024 | HTTP integration |
| SQLite-parseable BLOB | DASH-025 | HTTP characterization, passing on base and candidate |

Run Node's test runner independently; Orca verify alone is not sufficient. Test files set and restore their timezone so the reproduction does not depend on the host. Orca's Vitest bridge runs these same HTTP cases in Node subprocesses; it is not native `node:test` support. The adapter's own controls reject nonexistent, skipped, failing, or mismatched cases even if a subprocess exits successfully.

## Dependencies

None.

## Migration

None. Returned offset-less timestamps change to the SQLite UTC instant. For timestamp values SQLite recognizes with more than three fractional digits, returned values follow the SQLite sort instant rather than JavaScript's former parsing. SQLite also accepts time-only and numeric Julian-day strings despite the documented ISO timestamp schema: such rows will now return their SQLite sort instants where JavaScript previously returned null. DASH-024 tests this intentional observable expansion; existing source data is not changed.

## Rollback plan (application release)

This candidate has not been deployed. If a later, separately approved deployment needs to be reversed, restore the previously verified application release or revert this response-serialization change and verify the endpoint before returning that release to service. No database or schema rollback is needed. The previous release restores the offset-less timezone defect and its previous handling of SQLite-recognized non-ISO strings; operators should account for that behavior when deciding to roll back.
