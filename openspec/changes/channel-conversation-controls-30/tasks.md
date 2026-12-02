# Implementation Plan: channel conversation and model controls

## Status and chronology

The RED test file `tools/ghub-channel-controls.test.mjs` was committed before the
implementation (`7348172`), and the implementation plus its passing tests followed in
`3341834`. This plan records the scope actually taken. Live activation in a real chat
remains a separate decision and is not part of this change.

## Tasks

### Task 1: Parse and authorize controls

File: `tools/ghub-channel-controls.mjs`.

- [x] Accept `{ userId, chatId, text }` and return a discriminated reply
  (`message`, `ignored`, `control`).
- [x] Take the operator and chat identity from the constructor, never from a message
  field, and compare both before any state is touched (CTRL-011).
- [x] Preserve ordinary text unchanged and report unknown slash commands as
  `unsupported` without calling the runtime (CTRL-015).

### Task 2: Perform the conversation operations

- [x] `/compact` reports the runtime outcome — `completed`, `failed` or `uncertain` —
  and never derives success from an acknowledgement (CTRL-001).
- [x] An `uncertain` result leaves a visible `pending` record and is never replayed
  automatically (CTRL-002, CTRL-009).
- [x] `/new` archives the previous conversation, selects a new one, and keeps every
  earlier conversation readable after restart (CTRL-003).
- [x] `/wrapup` and `/wrap-up` run the same wrap-up workflow and report its outcome
  (CTRL-004).
- [x] `/summary` runs wrap-up first and compacts only on a verified `completed`
  wrap-up of the same conversation id; a later compaction failure is `partial`
  (CTRL-005, CTRL-006, CTRL-007).

### Task 3: Model and effort selection

- [x] `/model` lists the current model and the catalog-advertised ids with an explicit
  "advertised / not verified" note, and rejects ids outside the catalog (CTRL-008).
- [x] Persist a model only when the runtime confirms the update; report an uncertain
  update without retrying and honour `modelPause()` (CTRL-009).
- [x] `/think` lists the efforts the *selected* model advertises and rejects values
  outside that list (CTRL-010).

### Task 4: Admission, deadlines and restart

- [x] Hold one operation slot: a second compact/wrapup/summary reports `busy` and is
  not queued, while ordinary messages still pass through (CTRL-012).
- [x] Bound admitted operations with `deadlineMs`; an overdue operation settles as
  `uncertain` with `deadline-exceeded` and a late runtime reply cannot claim success
  (CTRL-013).
- [x] Surface a persisted in-flight operation as `uncertain` with
  `interrupted-restart` on construction and never resume it (CTRL-014).
- [x] Keep state in exactly one private file written through an exclusive temp file
  and a rename, with `inflight: null` when idle (CTRL-016).

### Task 5: Verify and prepare review publication

- [x] Run `node --check tools/ghub-channel-controls.mjs` and
  `node --test tools/ghub-channel-controls.test.mjs`; record actual results.
- [x] Run `npm test` and record the actual result.
- [ ] Report the Vitest suites (`npm run test:orca`, `npm run test:wake`) as not
  executed in this environment: `node_modules` is absent and there is no network.
- [ ] Obtain independent review of the final exact head; live activation on a real
  channel is a separate decision and was not performed.
- [ ] Archive only after the reviewed change is merged and the archive prerequisites
  are satisfied.
