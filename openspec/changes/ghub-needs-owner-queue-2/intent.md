# Intent: Needs-the-owner queue

## Raw Request

Rebuild the first read-only needs-the-owner queue on current main, incorporating the findings from the previous proposal's reviews.

## Problem

The current dashboard displays blocked work but does not distinguish work explicitly requiring an owner decision. An empty, outdated or truncated source can otherwise appear to be a complete empty queue.

## Desired Outcome

Display a read-only, triage-ordered queue derived from explicitly classified blocked work. Make missing rules, unavailable or stale sources, and cut-off results visible without promoting unclassified work.

## Users / Actors

- An operator reviewing work that requires a decision.
- The read-only works projection and the dashboard client.

## Current Context

The current dashboard provides a read-only works API with keyset pagination. A previous queue proposal was closed without merging; its review identified case-sensitive allowlist matching, filtering after a cap, stale empty results, offset pagination and missing refresh.

## Proposed Direction

Use explicit configured owner-actionable rules to filter allowlisted blocked rows, order the matches for triage, and expose bounded results with their source status. Refresh the view at its declared interval.

## Scope

- Add a blocked-work queue and configuration for explicit classification and freshness.
- Preserve and test existing keyset pagination across inserts and more than one page.
- Render queue results and status, and refresh and clean up the refresh timer.

## Non-Goals

- Write, approve, merge, dispatch, or change a work item.
- Add other owner-decision categories or deploy the dashboard.
- Claim that a database file or timestamp alone proves upstream synchronization.

## Constraints

- Read-only SQLite access and existing loopback, GET-only and sanitization boundaries remain.
- A blocked state alone is not an owner-actionable rule; do not expose raw blocked reasons.
- Repository matching is case-insensitive and links are limited to configured repositories.
- Apply the result cap after classification and triage ordering; explicitly mark incomplete results.
- Unknown or stale source evidence must not produce an authoritative complete empty queue.
- No repository push, publication, merge, installation or live service changes in this task.

## Success Criteria

- SC-1: No rule and inaccessible, stale or unknown sources have distinct non-complete states.
- SC-2: Case variants match the configured repository, while unallowlisted rows do not appear.
- SC-3: Eligible rows are selected and triage-ordered before the cap; extra matches are marked truncated.
- SC-4: Works paging stays keyset-based across inserts, and a page cap never silently hides a next page.
- SC-5: The client refreshes at `refresh_seconds`, replaces resolved items and cleans up its timer.
- SC-6: Output contains only configured or neutral text and safe links; no write capability is added.

## Risks

- File and row timestamps show only local observations, not a guarantee that the upstream producer is current. Missing evidence is reported as unknown.
- Concurrent changes can move rows across a keyset cursor; it is not a database snapshot and must not be described as one.

## Ambiguities

### Blocking

- None for local implementation and tests.

### Non-Blocking

- The operator can adjust freshness and refresh intervals through configuration.

## Assumptions

- An explicit delegated request authorizes a local candidate; release and live activation remain separate.

## Spec Seeds

- WHEN the newest source evidence is too old or absent THEN the queue is not complete and does not claim a current empty source.
- WHEN more than the cap match THEN the first triage-ordered matches are shown and the category is truncated.
- WHEN a new row is inserted before a works cursor THEN later pages do not repeat prior rows merely because of that insert.
- WHEN the declared refresh interval elapses THEN the queue is fetched again and the old timer is cleaned up on exit.

## Intent Approval

Status: DRAFT

Approved by:
Date:
