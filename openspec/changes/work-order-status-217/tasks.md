# Implementation Plan

## Task 1 — Missing and empty evidence

- [x] Add the ANIMA view schema fixture in `tests/work-order-status-217/anima-schema.sql` and the missing-view, empty-view and allowlist cases in `tools/ghub-work-order-status.test.mjs` (RED before implementation).
- [x] Implement `readWorkOrderStatus(path, { repositories, nowMs })` in `tools/ghub-work-order-status.mjs` using `DatabaseSync` with `readOnly: true`, a fixed SELECT and a closed connection. Missing query returns `available: false`, `rows: []`, `activeCounts: null`; successful empty view returns zero counts. Filter on exact case-insensitive repository identity.

## Task 2 — Current attempt and expiry

- [x] Add the current-attempt fixture with queued, reserved, expired-at-equality, missing expiry, missing execution start, historical attempt and current retry cases.
- [x] Preserve `(order_id, attempt)`, `is_current`, state, timestamps and the lane in the result. Count only `is_current === 1 && state === 'running' && execution_started_at && expiry > nowMs`. Equality is stale; a missing or invalid deadline yields unknown. A claimed attempt contributes no active count.

## Task 3 — Validation and normal test entry point

- [x] Add malformed expiry and identity validation cases in `tools/ghub-work-order-status-validation.test.mjs` before fixing malformed expiry handling.
- [x] Normalize invalid deadlines to null before projection so valid rows remain available. Reject other malformed projected fields without leaking their contents. Add both test files once to `package.json` `scripts.test`.
- [x] Run `node --test tools/ghub-work-order-status.test.mjs tools/ghub-work-order-status-validation.test.mjs`; check all eight tests pass. Run `orca verify work-order-status-217` against the three traceability mappings.

## Scope boundary

Dashboard integration, independent session evidence and browser walkthrough belong to a subsequent slice of #217.
