# Intent: Keep works available when rowids are outside the safe-integer range

## Raw Request

Garden Hub issue #20 reports that one blocked works row with a SQLite rowid above the JavaScript safe-integer range causes the whole works endpoint to report unavailable. The issue allows skipping the offending row.

## Problem

The works page reads SQLite rowids into JavaScript numbers for keyset pagination. A row outside the safe-integer range makes node:sqlite throw before a page can be returned. An otherwise readable source is then reported as unavailable.

## Desired Outcome

Keep readable, safely representable blocked rows reachable while excluding rows whose rowids cannot be represented exactly in the existing numeric cursor.

## Users / Actors

- Dashboard users viewing blocked work.
- Local applications consuming the works endpoint and its opaque page cursor.

## Current Context

The endpoint uses a bounded keyset query ordered by timestamp, issue and rowid. An existing cursor encodes numeric ordering values, including a safe-integer rowid. A direct HTTP reproduction on the unchanged baseline returns source unavailable when an out-of-range rowid is encountered.

## Proposed Direction

Restrict the query to the inclusive safe-integer rowid range before applying the page limit. Continue using the existing cursor encoding and ordering for eligible rows. Document the exclusion.

## Scope

- Filter blocked rows whose SQLite rowids fall outside -9007199254740991 through 9007199254740991, inclusive.
- Preserve keyset paging and existing numeric cursors for eligible rows.
- Add HTTP regression tests and document the exclusion.

## Non-Goals

- Display out-of-range rowids, add a new cursor format, or migrate the database.
- Promise a snapshot or prevent skips or repeats when the database changes during a walk.
- Publish, deploy, install, restart, or change live data.

## Constraints

- Do not clamp distinct rowids to the same key; filter before limiting the query.
- Preserve the current response and privacy boundaries and the existing unavailable behavior for a genuinely unreadable source.
- Existing safe numeric cursors remain accepted.
- All work is local to an isolated candidate based on the specified main commit.

## Success Criteria

- A readable database containing both safe and unsafe rowids returns an available works page consisting only of eligible rows.
- Across unchanged pages, safe rows at both numeric boundaries and same-key ties remain reachable exactly once, including rows with null timestamps.
- An all-unsafe source returns an available empty page; a genuinely unreadable source still reports unavailable.
- A previously encoded numeric cursor continues at the same position.

## Risks

- Filtering intentionally omits out-of-range rows from the dashboard. Document the limitation so an available response is not interpreted as proof that every blocked row was displayed.
- Concurrent database changes can still change a paginated walk, as documented today.

## Ambiguities

### Blocking

- None for the scoped filtering behavior permitted by issue #20.

### Non-Blocking

- Full signed 64-bit cursor support would be a separate change.

## Assumptions

- The query operates on a SQLite rowid table compatible with the current endpoint.

## Spec Seeds

- Filter out-of-range rowids before pagination; do not round or clamp them.
- Preserve ordering, pagination and safe numeric cursors.
- Distinguish a readable empty eligible set from an unavailable database.

## Intent Approval

Status: APPROVED

Approved by the orchestrating agent under a recorded owner delegation (2026-12-02) for isolated implementation and local tests; the approved preimage SHA-256 is fa3700962795a7587dacd944ff63e97924ecc9d39ec95b429ea231834e2ee7f9. Not approved: publication, merge, installation, restart or any live change.
