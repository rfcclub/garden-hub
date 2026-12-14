# Implementation Plan: activity-indicator-32

Issue: rfcclub/garden-hub#32. Order assigned by colony (`ord_514fd84fa5`, agent `lyra`). Live activation is out of scope (separate decision).

## Preparation

- [x] Review spec scenarios ACT-001..ACT-019 in `specs/activity-indicator-32/spec.md`
- [x] Review design.md (injected sinks/scheduler, per-request timers, alert latch-before-submit, persisted `submitting` -> `may-be-missing`)

## Tasks

### Task 1: Write failing isolated tests (RED)

**Files:**
- Create: `tools/ghub-activity-indicator.test.mjs`
- Test: `tools/ghub-activity-indicator.test.mjs` (node:test; manual scheduler; fake endpoint)

- [ ] **Step 1: Write the failing test covering ACT-001..ACT-019**
  Fake endpoint records `(chatId, requestId, at)` indicator calls and `(chatId, text, at)` alert calls with scripted outcomes (ok / reject / ambiguous-uncertain). Manual scheduler: `advance(ms)` fires due timers in order, `pending()` counts live timers. Cover: 4s refresh (ACT-001/002), bound terminal each outcome (ACT-003), foreign/text events (ACT-004), two-requests-one-chat (ACT-005), lost ownership (ACT-006/007), 10-min single alert no early/duplicate (ACT-008), no alert after terminal (ACT-009), alert content honesty (ACT-010), no-supervision no-claim (ACT-011), lost-then-supervision gate (ACT-012), failed alert no retry (ACT-013), ambiguous alert may-be-missing (ACT-014), crash-after-submit restart may-be-missing (ACT-015), restart unconfirmed/no-replay/no-resumed-refresh (ACT-016), timer hygiene (ACT-017), failure isolation vs normal reply (ACT-018). ACT-019 is a docs check in Task 4.

  Run: `node --test tools/ghub-activity-indicator.test.mjs`
  Expected: FAIL (module does not exist yet)

- [x] **Step 2: Write minimal implementation**
  Create `tools/ghub-activity-indicator.mjs` per design.md: `createActivityTracker` with per-request refresh chains, chat-scoped valid sets, bound-terminal-only stop, tracking-loss => unconfirmed, alert latch-before-submit with `sent`/`failed`/`may-be-missing`, optional atomic persisted state, `dispose()` clearing all timers, content-free diagnostics, sink failures contained.

  Run: `node --test tools/ghub-activity-indicator.test.mjs`
  Expected: PASS

- [x] **Step 3: Commit** (after gate-plan PASS; RED commit first if recording RED separately)
  ```bash
  git add tools/ghub-activity-indicator.mjs tools/ghub-activity-indicator.test.mjs
  ```

### Task 2: Wire test script and verify full suite

**Files:**
- Modify: `package.json` (`test` script gains `tools/ghub-activity-indicator.test.mjs`)

- [x] Run `node --check tools/ghub-activity-indicator.mjs`
- [x] Run `node --test tools/ghub-activity-indicator.test.mjs`
- [x] Run `npm test` (record actual result; vitest suites only if node_modules present)

### Task 3: Documentation (ACT-019)

**Files:**
- Modify: `README.md` (new "Activity indication and delayed-response alerts" section)

- [x] State honestly: indicator/ack is not proof of execution/delivery; binding needs per-request bound evidence; alert is one attempt with may-be-missing ambiguity (no exactly-once); tracking loss => unconfirmed; no live endpoint wired by this change (separate activation decision); correlation limits.

### Task 4: Orca gates + PR

- [x] `orca gate-plan activity-indicator-32` PASS before coding the implementation beyond the RED tests
- [x] `orca gate-code activity-indicator-32` PASS before push (PASS_WITH_WARNINGS, trust 80; warnings are SPEC_MISMATCH matcher false-positives for ACT-001, which the test covers directly)
- [ ] Push branch `lyra/32-activity-indicator` (via anima_github push or git push with noreply identity per repo conventions), open PR (English, `Fixes #32`, base `main`), assign `agora-colony-bot`, enable auto-merge squash
- [ ] `anima work orders complete ord_5684a77681 --agent luna --pr <n> --head <sha>` in `/Users/thoor/repo/anima` (order reassigned to luna via `work orders pull`; lyra's prior order `ord_514fd84fa5` did not survive the work-lane migration)

## Verification

### Locked criteria coverage (gate-plan)

- SC-1: Isolated tests with simulated time + fake endpoint demonstrate ~4s refresh, 10-minute single alert (no early/duplicate), confirmed completion/failure/cancellation, unknown status, late events, lost ownership, restart, failed alert, ambiguous alert, crash-after-submit-before-record, and two-requests-one-chat (first completion does not stop the second's indicator). — Task 1 covers ACT-001..ACT-016 in `tools/ghub-activity-indicator.test.mjs`.
- SC-2: Tests prove cross-request isolation (one request cannot stop/complete another, including after a late terminal event), tracking-loss-before-10-min behavior (refresh stops, outcome stays unconfirmed, later alert only when supervision available + unresolved state safely known), and no automatic replay. — Task 1 covers ACT-004, ACT-005, ACT-006, ACT-007, ACT-012, ACT-016; no resubmission/replay of any request, automatically or on restart, is asserted in ACT-016 and ACT-007.
- SC-3: Tests prove a normal reply remains deliverable regardless of indicator/alert failure (module failures are contained), and no timers leak after dispose/terminal/loss (fake scheduler pending count returns to zero for finished scopes). — Task 1 covers ACT-017 and ACT-018.
- SC-4: `npm test` (including the new test file) passes; `node --check` clean; Orca gate-plan/gate-code PASS before push. — Task 2 runs `node --check tools/ghub-activity-indicator.mjs`, `node --test tools/ghub-activity-indicator.test.mjs`, and `npm test`; Task 4 requires `orca gate-plan activity-indicator-32` PASS and `orca gate-code activity-indicator-32` PASS before push.
- SC-5: Operational behavior + correlation limits documented; live activation explicitly stated as separate/out of scope. — Task 3 (ACT-019) documents this in `README.md`.

### Verification checklist

- [x] All scenarios ACT-001..ACT-018 passing in isolated tests; ACT-019 documented
- [ ] `.traceability.yaml` updated mapping scenarios to `tools/ghub-activity-indicator.test.mjs` (deferred: no `.traceability.yaml` exists in this repo; scenarios are named in test titles instead)
- [x] Record actual test/gate results; note any suite not executed (e.g. vitest without node_modules) honestly
