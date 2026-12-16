# Implementation Plan: scheduled-reconciliation-33

Issue #33. Scope is the reconciliation decision only: no thread-history reader,
no channel wiring, no scheduler, no change to `admitScheduled` or the persisted
control state.

## Tasks

### Task 1: Failing isolated tests (RED)

File: `tools/ghub-scheduled-reconcile.test.mjs` (node:test, no I/O, no timing).

- [x] REC-001: a history entry matching id and text alone → `uncertain` /
  `content-match-only`, `origin: null`, slot not mutated.
- [x] REC-002: different text under the same id → `uncertain` /
  `client-id-collision`, no resend.
- [x] REC-003: matching entry beside a conflicting one under the same id →
  collision, matching evidence reported but unused.
- [x] REC-004: a collision is not promoted even when an authenticated
  observation matches.
- [x] REC-005: an authenticated observation of the same id and text →
  `observed`, `origin: 'server'`.
- [x] REC-006: an observation with different text → `server-observation-mismatch`.
- [x] REC-007: unauthenticated or malformed observations are not positive
  controls.
- [x] REC-008: unavailable and malformed history → `uncertain`, no resend.
- [x] REC-009: absence from a complete history → `not-observed`, `resend: false`.
- [x] REC-010: absence from an incomplete history → `history-incomplete`.
- [x] REC-011: several identical entries under one id → `content-match-only`
  with `matchingEntries: 2`.
- [x] REC-012: a slot round-tripped through JSON reconciles identically; no
  mutation, `slot: 'preserved'`.
- [x] REC-013: a pending record without conversation id, client id or text
  throws `TypeError`.
- [x] REC-014: the decision reports `contentSeen`, `origin` and the three
  `evidence` fields separately.
- [x] Record the RED result: `node --test tools/ghub-scheduled-reconcile.test.mjs`
  on the missing module fails with `Cannot find module`.

### Task 2: Implement reconciliation

File: `tools/ghub-scheduled-reconcile.mjs` (new, pure, no imports).

- [x] Validate the pending record (`TypeError` for a record that cannot identify
  its input); read history and the observation as data, degrading to
  `uncertain` reasons instead of throwing.
- [x] Count matching and conflicting history entries for the pending client id.
- [x] Precedence: collision → unusable/unauthenticated observation → observation
  mismatch → content match → incomplete → absent.
- [x] Every decision returns `slot: 'preserved'` and `resend: false`.

### Task 3: GREEN and regression

- [x] `node --test tools/ghub-scheduled-reconcile.test.mjs` → 14/14 pass.
- [x] Add the file to the `test` script in `package.json`.
- [x] Run the full `npm test` suite; no existing test changes behaviour.

### Task 4: Documentation

- [x] `README.md`: a "Reconciling a pending scheduled slot" section stating which
  observations establish content-seen and which establish origin, that age is
  not evidence, and that no decision resends.
- [x] `openspec/changes/scheduled-reconciliation-33/`: intent, proposal, design,
  spec delta, traceability.
