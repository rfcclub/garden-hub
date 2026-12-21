# Preserve incomplete source reads in the session projection

## Problem
A successful read() call can return valid rows and read: false. The projection currently marks the adapter as read even when the adapter explicitly reports failure.

## Desired outcome
Keep usable observations while distinguishing a failed or unknown read from complete coverage.

## Non-goals
No live adapter configuration, new route, authentication change, or write action.

## Constraints
Keep existing adapters compatible. An adapter's own read flag is separate from reports about child sources.

## Success Criteria
- Explicit false preserves valid sessions and yields read: false, complete: false and source-read-failed.
- A malformed flag yields read: null and source-read-unknown.
- True and omitted flags preserve successful legacy behavior.
- Child reports do not override the adapter's own coverage.

## Scope reference
Parent issue #89 was labeled orca:approved in GitHub event 39599403451. The parent does not explicitly specify the top-level read flag.

## Intent Approval

Status: APPROVED

Date: 2026-12-20

The owner approved retaining valid rows on failed reads, treating malformed flags as unknown, and preserving legacy behavior for omitted flags.
