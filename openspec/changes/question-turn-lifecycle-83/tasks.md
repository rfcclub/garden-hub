# Implementation Plan: question-turn-lifecycle-83

Issue #83, label `bug`. Scope is the lifecycle of a pending question inside the
ACP adapter: no route change, no command default change, no new layer.

## Tasks

### Task 1: Failing tests (RED)

File: `tools/ghub-transport-questions.test.mjs` (node:test, replayed peer).

- [x] PERMISSION-12: a question is cancelled when its turn ends normally
  (`stopReason: 'end_turn'`), leaves `pendingQuestions()`, and `answerQuestion`
  on it is refused with `unknown-question`.
- [x] PERMISSION-13: a question is cancelled when the hub cancels the turn, but
  **not before** the harness confirms — both halves in one test.
- [x] PERMISSION-14: a dropped peer cancels every question and stops claiming
  `working`: `started` false, `status` `failed`.
- [x] PERMISSION-15: one turn ending leaves another session's question
  answerable.
- [x] PERMISSION-16: a question asked outside any turn has no turn to end, and
  `stop()` still cancels it.
- [x] PERMISSION-17: a failed prompt ends its turn, so a stale question cannot
  outlive it.
- [x] PERMISSION-20: a restarted adapter treats the next drop as a drop, not as
  already handled. Added after a restart over the same peer showed the first
  drop latching `disconnected`, so the second drop was ignored and #83 came back
  silently on a restarted adapter.
- [x] Record the RED result: with `tools/ghub-transport-acp.mjs` reverted to
  `origin/main`, `node --test --test-timeout=3000
  tools/ghub-transport-questions.test.mjs` gives PERMISSION-12/13/14/15/17
  failing (12/13/14 by timeout — the promise never settles, which is the defect)
  and PERMISSION-16 passing, because it asserts the boundary that is already
  correct.

### Task 2: Implement the turn binding

File: `tools/ghub-transport-acp.mjs`.

- [x] `turnsInFlight: Map<session, depth>` — a depth, not a boolean, so two
  prompts opened on the same session do not end each other's questions.
- [x] `beginTurn` when the prompt is sent; `endTurn` when the prompt's own
  result names a `stopReason`, when it rejects, or when its result is malformed.
- [x] Record `turnSession` on the question **when it arrives** (the session
  whose turn was in flight, or `null`), so an answer can never be evaluated
  against a turn map that has already moved.
- [x] `endTurn` resolves each question bound to that session as
  `{ outcome: { outcome: 'cancelled' } }` and deletes it in the same synchronous
  step, before the caller sees the turn's result.
- [x] `cancelAllQuestions()` shared by `stop()` and the drop path.
- [x] Optional `peer.onClose` signal; a close that is not an ordered `stop()`
  cancels every question, clears the turn map, sets `started` false and emits
  status `failed`. `stop()` closing the peer on purpose is not a drop.
- [x] `createReplayPeer` gains `onClose`, fired once from `close()`, so the test
  path runs the same handler a stdio peer would, and `reconnect()` so a peer
  that survives a drop can be modelled.
- [x] `start()` clears `disconnected`, so a drop that ended one connection does
  not silence the next one. Found by probing restart-after-drop; PERMISSION-20
  pins it.
- [x] `turnSession` never crosses the boundary: `pendingQuestions()` projects a
  fixed field list, so the projection's shape is unchanged.

### Task 3: GREEN and regression

- [x] `node --test tools/ghub-transport-questions.test.mjs` → 20/20 pass.
- [x] Full `npm test` on node v26.5.0 on `main` `a6fe042` → 758 pass, 0 fail.
- [x] No existing assertion changed: PERMISSION-1 through PERMISSION-7 are
  untouched.

### Task 4: Documentation

- [x] `README.md`: the question lifecycle — what ends a question, what does not,
  and that an ordered shutdown is not a drop.
- [x] `openspec/changes/question-turn-lifecycle-83/`: intent, proposal, design,
  spec delta, traceability.

## Reconciled before push

Two claims in an earlier draft of this plan were aspirational, not true, and are
corrected here rather than left standing: the README section was described as
written when `README.md` was untouched, and a `.traceability.yaml` was listed
that did not exist. Both are now real; the counts above are the measured ones.

### Task 5: Orca evidence shape (issue #102)

The change directory looked like a gate artefact but could never satisfy the
gate: its traceability keys were short aliases (`turn-ends-normally`) while
`readTestContract` derives mandatory ids as
`slugify(requirementTitle + " " + scenarioTitle)`, and it dropped every mapping
whose key was not mandatory. Every mapping was discarded, so the gate fell back
to `tests/question-turn-lifecycle-83/<capability>/<id>.test.ts`, which does not
exist. Even with the keys fixed the gate could not pass, because it executes
vitest and the behaviour lives in `node:test`.

- [x] `.traceability.yaml` keys are the exact slugified spec ids (10 of 10), and
  two spec scenarios that share one Node case cite it separately.
- [x] `tests/question-turn-lifecycle-83/specs/question-turn-lifecycle.test.ts`
  gives each id one vitest assertion that runs the named Node case and checks
  its TAP summary through the shared `tests/support/node-case.mjs` bridge, so a
  renamed or missing case is an infrastructure failure, not a silent pass.
- [x] `PERMISSION-1c` added: the "no session provenance" scenario asserts that
  another session's turn ending leaves the question pending and answerable.
  PERMISSION-1b covers attribution only; it did not pin the turn-ending side.
- [x] `PERMISSION-20` (`restart-after-drop`) is deliberately **not** in
  `.traceability.yaml`. It pins an implementation detail — `start()` clearing
  `disconnected` — and has no counterpart scenario in
  `specs/question-turn-lifecycle-83/spec.md`, which has exactly 10 scenarios.
  The contract is derived from that spec, so a key with no spec id is silently
  discarded; listing it would claim coverage the gate never reads. It still
  runs, in `npm test`, as one of the 27 cases in
  `tools/ghub-transport-questions.test.mjs`. Verified: spec scenario ids (10)
  and traceability keys (10) are the same set, with no missing and no extra id.
- [x] `orca verify question-turn-lifecycle-83` → 100% (10/10), PASS.
- [x] `node --test tools/ghub-transport-questions.test.mjs` → 27/27 pass.
