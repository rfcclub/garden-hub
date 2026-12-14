# Implementation Plan: scheduled-admission-35

Issue #35. Live activation and any actual scheduler wiring
are out of scope; this change adds the admission operation and its tests only.

## Tasks

### Task 1: Failing isolated race tests (RED)

File: `tools/ghub-channel-controls.test.mjs` (node:test, simulated time, fake runtime).

- [x] Add a `deferredRuntime()` helper whose `compact`/`wrapUp` calls stay
  outstanding until the test releases them, so two admissions can be attempted on
  the same tick.
- [x] ADM-001: admitted work occupies the slot synchronously and reports its own
  outcome through `completion`.
- [x] ADM-002: foreground input admitted first makes a simultaneous scheduled
  admission busy without altering or interrupting it.
- [x] ADM-003: a scheduled admission made first makes simultaneous foreground
  input busy.
- [x] ADM-004: an already-active turn blocks scheduled admission.
- [x] ADM-005: pending (uncertain) work blocks admission and is never replayed.
- [x] ADM-006: competing scheduled requests admit only the first.
- [x] ADM-007: a stale conversation id is refused without mutating state.
- [x] ADM-008: in-flight scheduled work survives restart as `uncertain` /
  `interrupted-restart` and blocks re-admission.
- [x] ADM-009: an `uncertain` scheduled outcome stays visible and is not replayed.
- [x] ADM-010: a failed outcome frees the slot without claiming completion.
- [x] ADM-011: a channel that is not ready refuses admission.
- [x] ADM-012: unusable arguments are rejected before any state changes.
- [x] Run `node --test tools/ghub-channel-controls.test.mjs` on the unchanged
  module and record the RED result (`admitScheduled is not a function`).

### Task 2: Implement atomic admission

File: `tools/ghub-channel-controls.mjs`.

- [x] Add `admitScheduled(conversationId, { command, perform })` that validates
  arguments, checks channel readiness, the conversation id, an active turn and
  pending work, and claims the existing single operation slot synchronously
  before returning.
- [x] Return `{ admitted: false, reason }` for `not-ready`,
  `conversation-mismatch` and `busy` (with `busy.command`/`busy.kind`), leaving
  the holder untouched.
- [x] Route the admitted workflow through the existing operation slot so the same
  deadline, readiness-loss and late-outcome rules apply, and expose `completion`.
- [x] Report a missing `perform` as `failed` with `scheduled-unavailable` rather
  than claiming the work ran.
- [x] Run `node --check` and the focused test file; record the GREEN result.

### Task 3: Documentation and change record

- [x] Document the operation, its refusal reasons, and the admission-is-not-delivery
  boundary in `README.md`.
- [x] Record intent, proposal, spec, design and this plan under
  `openspec/changes/scheduled-admission-35/`.

### Task 4: Verify

- [x] `node --check tools/ghub-channel-controls.mjs`
- [x] `node --test tools/ghub-channel-controls.test.mjs` — 38 tests, all pass.
- [x] `npm test` — 369 tests, 302 pass, 65 fail, identical to the unchanged
  baseline stashed and re-run for comparison (357 tests, 290 pass, 65 fail; the
  12 extra tests are the new ADM cases, the 65 failures are unchanged). The
  failures are environment limits, not regressions: `tools/ghub-dashboard-client.test.mjs`
  imports `jsdom`, which is absent and cannot be installed offline, and the
  loopback GitHub/dashboard fixtures fail with `EPERM` on `listen 127.0.0.1`.
  `tools/ghub-channel-controls.test.mjs` passes in full (38/38).
