# Implementation Plan: ghub-needs-owner-queue-2

## Preparation

- [x] Read the previous proposal and all four reviews; pin the current main commit.
- [x] Define a read-only queue contract and distinguish local activity from upstream synchronization evidence.

## Tasks

### Task 1: Queue API and source state

**Files:** `tools/ghub-dashboard.mjs`, `tools/ghub-dashboard.test.mjs`.

- [x] RED: test missing rules, inaccessible and stale sources, unknown freshness, case-insensitive repository matching, invalid rows and safe output.
- [x] RED: test filtering and triage before the cap, explicit truncation and distinct rows sharing a repository and issue.
- [x] Implement the read-only queue and run the focused HTTP and SQLite tests.
- [x] Exercise WAL activity, null and mixed-offset timestamps and the configured-repository boundary.

### Task 2: Existing works paging

**Files:** `tools/ghub-dashboard.test.mjs`, existing `tools/ghub-dashboard.mjs` paging.

- [x] Run the existing insertion-between-pages regression and add a test that walks more than 100 rows through `next`.
- [x] Preserve keyset behavior and document that changing a row's ordering key between requests is not a snapshot.

### Task 3: Browser queue and refresh

**Files:** `dashboard/index.html`, `dashboard/styles.css`, `dashboard/app.js`, `tools/ghub-dashboard-client.test.mjs`, `package.json`.

- [x] RED: test the first fetch, declared refresh interval, replacement of changed results, uncertainty states and timer cleanup.
- [x] Implement the smallest queue view and safe text/link rendering.
- [x] Verify old in-flight responses cannot overwrite a newer view or update an unmounted page, including a timed-out request.

### Task 4: Integration and verification

- [x] Combine the independent slices on the pinned main tree without unrelated files.
- [x] Run the real focused tests and `npm test`; record exit status and outputs.
- [x] Run `orca verify ghub-needs-owner-queue-2`, `orca gate-plan ghub-needs-owner-queue-2`, and `orca gate-code ghub-needs-owner-queue-2`; preserve the actual verdicts.
- [x] Run `graphify update .` in the isolated checkout; keep generated graph output out of the review patch.
- [x] Produce a patch and SHA-256 for review. Do not push, merge, install, restart or deploy.
