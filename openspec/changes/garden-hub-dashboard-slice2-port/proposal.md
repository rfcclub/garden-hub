## Why

Make the previously selected dashboard design useful for live read-only
Project and Review without replacing or weakening the current dashboard.

## What Changes

- Add server-side allowlisted GitHub projections and safe read-only routes.
- Restore the selected interface with truthful loading, stale, incomplete and
  snapshot states.
- Preserve current events and works views and their security contracts.

## Capabilities

### New Capabilities
- `garden-hub-dashboard-slice2-port`: read-only GitHub-backed Project and Review.

### Modified Capabilities
- Current dashboard static assets and server gain the new views and routes
  while keeping existing HTTP, data, configuration and pagination behavior.

## Impact

Dashboard server, static assets and focused tests only. No GitHub write,
service install, restart or live cutover is part of this change.

## Approval provenance limitation

The prior approval record names intent preimage SHA-256 `7f225f1cfa0e556f6f1d2a5145cdb9bc1ad2b82ffb7d3d72a530d2e8bb64687a`.
That hash was reported by the author; the reviewer did not independently hash
the preimage, and its bytes are not available for verification. Do not treat the
hash in the record as independently verified approval evidence.
