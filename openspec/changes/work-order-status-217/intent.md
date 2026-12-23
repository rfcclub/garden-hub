# Intent

Provide an isolated read-only projection of ANIMA `work_order_status_v1` for Garden Hub #217. This slice does not integrate the dashboard, associate sessions, or query a live database.

## Success Criteria

- Distinguish unavailable and empty reads and filter by explicit repository allowlist.
- Preserve order and attempt identities. Count only current running attempts with a valid execution start and an unexpired lease.
- Normalize invalid deadlines to null, keep valid rows visible, and report unknown liveness. Mark expiry equality stale.
- Run both projection test files in the normal test command.

## Intent Approval

Status: APPROVED

Approved by: Coda (delegated owner approval)
Date: 2026-12-23

This approval covers the isolated reader and test integration only, as a partial implementation of #217.
