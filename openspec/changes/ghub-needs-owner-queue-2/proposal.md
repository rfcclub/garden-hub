## Why

The dashboard needs a small, honest view of blocked work that explicitly requires an operator decision.

## What Changes

- Add a read-only queue with explicit classification, triage ordering and bounded, honest source status.
- Refresh the queue in the existing static dashboard and retain the existing works keyset pagination.

## Capabilities

### New Capabilities

- `ghub-needs-owner-queue-2`: Read-only blocked-work decision queue.

### Modified Capabilities

- None.

## Impact

The dashboard server, browser client and local tests change. No service installation, publication or source writes are included.
