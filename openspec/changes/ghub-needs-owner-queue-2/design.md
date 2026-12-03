## Architecture

The existing loopback dashboard server adds a read-only queue endpoint. It applies configured owner-actionable predicates to blocked work from SQLite, restricts results to configured repositories and valid issue numbers, orders matches for triage, and returns a bounded list. The browser polls the endpoint on its declared interval and cancels its timer when its view ends.

## Components

- `tools/ghub-dashboard.mjs` owns configuration validation, safe classification, read-only projection and source status.
- `dashboard/` renders text and allowed links, exposes incomplete states and manages the refresh lifecycle.
- Existing keyset paging for `/api/works` stays in place.

## Data Model

The queue returns source, generation time, refresh interval, a blocked-work category and deferred categories. Each category has status, complete and truncated fields plus items. Distinct underlying rows must not collapse solely because their repository and issue match; any row-based identifier is only stable while that row identity exists.

No upstream synchronization checkpoint is available in the current works schema. Recent database, WAL or row activity is not proof that an upstream source is current. In that case the category is unknown and incomplete; sufficiently old local signals may be labeled stale. Truncation is independently visible. Item age is a source-update age, not the duration of a pending decision.

The works cursor is a keyset, not a snapshot: an insertion before the cursor does not shift an offset, but rows whose ordering values change across requests can repeat or be missed. For queue ordering and age, timestamps are interpreted consistently as UTC instants. Data which cannot be interpreted is shown with unknown age.

Queue triage orders unknown or future source-update times first, then valid source-update times oldest first, with rowid as a deterministic tie-breaker. `queueStaleAfterSeconds` defaults to 3,600 seconds and can be configured. Absent freshness evidence is unknown, not current.

The client refresh interval is configurable by `queueRefreshSeconds` and defaults to 60 seconds. A queue request has a 10-second deadline; the client marks existing data out of date, retries, and ignores late responses. A read-only SQLite connection to a WAL-mode database may create sidecars. A newly created WAL is treated as recent local activity, so old rows may still be classified as unknown rather than stale.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| SC-1, SC-2 | tools/ghub-dashboard.test.mjs | HTTP and SQLite fixtures |
| SC-3 | tools/ghub-dashboard.test.mjs | cap, ordering and duplicate-row fixtures |
| SC-4 | tools/ghub-dashboard.test.mjs | keyset insertion and multi-page fixtures |
| SC-5, SC-6 | tools/ghub-dashboard-client.test.mjs | browser DOM and fake timers |

Tests use isolated databases and do not touch a running service. An unavailable or unknown source is tested separately from an empty complete source.

## Dependencies

No new production dependency.

## Migration

Existing dashboard configuration without owner-actionable rules remains valid and shows a non-complete rule-missing state. No database migration or live installation is included.
