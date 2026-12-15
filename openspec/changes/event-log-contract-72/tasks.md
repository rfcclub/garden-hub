# Tasks: event-log-contract-72

Issue: rfcclub/garden-hub#72 (`bug`, `orca:approved`, `assigned:rina`). The issue
body is the intent of record.

## Gate state

- `orca issue classify 72` -> `#72: conforming (bug)`.
- `orca issue open 72 --name event-log-contract-72` was refused until 2026-12-15
  because this folder already existed, so the gate had never produced `intent.md`
  for it. Resolved without loss and without relaxing the gate: the hand-written
  documents (`proposal.md`, `design.md`, `specs/`, `tasks.md`) were copied to
  `$TMPDIR`, the checksums compared, the folder removed, the gate run, and the
  documents restored next to the generated `intent.md`.
- The gate generated `intent.md` from the issue body and its own three-line
  `tasks.md`; both are kept. The gate's tasks are reproduced verbatim below and
  the plan that the owner asked for continues under "Planned tasks".

## Gate-scaffolded tasks (verbatim from `orca issue open 72`)

- [ ] Write a failing regression test that reproduces the bug (this is the success criterion)
- [ ] Fix the bug until the regression test passes
- [ ] Run the full suite

## Planned tasks

- [x] Confirm the issue is still `orca:approved` and this change is unclaimed
  (`assigned:rina`, no other branch for #72); re-read the issue body as the
  intent of record.
- [x] Write the spec (`specs/event-log-contract-72/spec.md`, EVL-001..EVL-019) and
  the design (`design.md`) with the contract the ceiling and the loss channel
  have to satisfy.
- [x] Commit the RED suite: `tools/ghub-log-contract.test.mjs` (19 cases,
  `EVL-001`..`EVL-019`) bridged by `tests/event-log-contract-72/orca.test.ts`,
  with `.traceability.yaml` mapping every scenario id. Measured on
  `71a4f9a3`: 17 fail with assertion errors, EVL-017 and EVL-018 already hold
  on the tail reader and stay as regression guards.
- [x] GREEN group 1 - add the shared ceiling constant and one serializer in
  `tools/ghub-log.mjs`; have `appendEvent`, the pre-flight check, the tail
  reader and `pageEvents` measure with them (EVL-002, EVL-003, EVL-006). EVL-001
  is only half covered by this group: its write-side assertions pass, its
  reader-side ones (`pageEvents.dropped`, `readEventsDetailed.unreadable` on a
  record already in the store) belong to the readers group below.
- [x] GREEN group 1 - reject an over-limit event in `appendEvent` before any
  directory or file is created, and export the pre-flight check with the same
  two rules and the same message (EVL-004, EVL-005).
- [ ] Give `readEventsDetailed` the same validation and ceiling, a dropped count
  broken down by cause, and a total-bytes bound chosen from measurement
  (EVL-001, EVL-007, EVL-014, EVL-015, EVL-019).
- [ ] Carry cause and count in the `pageEvents` cursor so a record spanning a page
  boundary is counted once and an oversized record stays distinguishable from an
  unfinished trailing write (EVL-001, EVL-009..012).
- [ ] Surface the loss state in `/api/events` and in the events panel of
  `dashboard/app.js` (EVL-013).
- [ ] Make the CLI `tail` warn on stderr when records were withheld instead of
  printing them (EVL-008); the exit code stays 0, as the design records.
- [ ] Confirm by test that reads leave the source file byte-identical and that a
  dropped-only session has no row (EVL-016..018).
- [ ] Add `tools/ghub-log-contract.test.mjs` to the `npm test` list in
  `package.json` **with the GREEN commit**: the suite is deliberately red on this
  branch, and adding it earlier would make every other change's `npm test` fail.
- [ ] Run the focused cases and the complete `npm test` suite; record the actual
  results, including anything that fails.
- [ ] Run `orca verify event-log-contract-72` and the repo gates; report their
  real outcome.

## Measured on the RED commit (17c7e42)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 2 pass, 17 fail
  (all failures are assertion errors, no crash).
- `npx vitest run tests/event-log-contract-72/orca.test.ts --maxWorkers=1
  --no-file-parallelism` -> 20 tests, 3 pass, 17 fail.
- `orca verify event-log-contract-72` -> FAIL, 0 of 19 scenarios covered: the
  mapped assertions run red, which is the RED state and not a coverage claim.

## Measured on GREEN group 1 (ceiling, serializer, pre-flight, append)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 7 pass, 12 fail.
  The five new greens are EVL-002, EVL-003, EVL-004, EVL-005, EVL-006; EVL-017
  and EVL-018 still hold. EVL-001 now fails on its reader-side assertion
  (`pageEvents.dropped`), which is the next group.
- `vitest run tests/event-log-contract-72/orca.test.ts` filtered to the five
  bridge cases of this group -> 5 passed, 15 skipped of 20: the mapped
  assertions of the group are green, the rest of the bridge stays red.
- Regression: `tools/ghub-log.test.mjs` + `tools/ghub-log-tail.test.mjs`
  20 tests, 0 fail; `tools/ghub-sessions.test.mjs` 21 tests, 0 fail;
  `tools/ghub-dashboard.test.mjs` 47 tests, 0 fail.

## Coverage

- EVL-001..003: one ceiling in bytes, delimiter outside it, multi-byte payload.
- EVL-004..006: rejection at write time, pre-flight agreement, no payload echo.
- EVL-007..008: readers agree; the CLI warns instead of certifying.
- EVL-009..013: paged loss count and reason across pages, and `/api/events`.
- EVL-014..015: total-bytes bound for the detailed path.
- EVL-016..018: historical records counted, never repaired; sessions stay
  page-level.
- EVL-019: no unvalidated surface presented as confirmed events.

## Out of scope

No rewrite or deletion of any historical record, no atomicity claim between a
caller's own effect and the event write, no change to the source or the
existing per-record read bounds of either reader, no forensic reader unless a
caller is named that needs one.
