# Intent: dashboard-utc-offsetless-18

## Raw Request

Fix issue rfcclub/garden-hub#18: `/api/works` sorts an offset-less `updated_at` as UTC but renders it using host-local time.

## Problem

For an offset-less SQLite timestamp, the work order and displayed UTC timestamp can describe different instants when the host is not in UTC.

## Desired Outcome

The endpoint reports the same instant that SQLite used for ordering, including offset-less and explicitly offset timestamps.

## Users / Actors

- Dashboard readers.
- The dashboard's read-only SQLite source.

## Current Context

The works query orders by `julianday(updated_at)`, while the serializer uses `Date.parse(updated_at)`. SQLite treats offset-less date-times as UTC, whereas JavaScript treats offset-less date-times as local time.

## Proposed Direction

Format parseable SQLite timestamps from the same SQLite instant used for ordering. Preserve existing behavior for inputs SQLite cannot parse.

## Scope

- The `/api/works` timestamp response, relevant documentation, and endpoint tests.

## Non-Goals

- Migrations, schema changes, event timestamps, other issues, and live deployment.

## Constraints

- Keep keyset ordering, pagination, explicit-offset support, and privacy filtering intact.
- Use an isolated checkout; do not publish, merge, restart, or touch a live service.

## Success Criteria

- An offset-less date-time yields the SQLite UTC instant regardless of host timezone.
- Explicit offsets, fractions, nulls, malformed values, and pagination remain tested.

## Risks

- SQLite and JavaScript differ for unusual timestamp inputs or sub-millisecond fractions.
  - Mitigation: document SQLite-defined rounding, preserve the prior fallback when SQLite cannot parse, and exercise representative values over HTTP.

## Ambiguities

### Blocking

- None for this isolated bug fix.

### Non-Blocking

- No claim about every possible malformed or out-of-range timestamp format.

## Assumptions

- For values SQLite can parse, its instant is the authoritative one because it controls the existing sort.

## Spec Seeds

- Serialize SQLite-parseable work timestamps from SQLite's sort instant.
- Keep null and legacy fallback handling and cursor behavior intact.

## Intent Approval

Status: APPROVED

Approved by the orchestrating agent under a recorded owner delegation (2026-12-02) for isolated implementation and local tests; the approved preimage SHA-256 is `1d8a7d753a0a9edeba2727c07e8ee9b31a5be299c65bcc74756c281119ab9ec6`. Not approved: publication, merge, installation, restart or any live change.
