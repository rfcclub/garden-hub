# Implementation Plan: transport-state-layers-97

Issue #97, a NON-SEVERE review finding (docs + naming between layers). Scope is
documentation, one comment and two regression tests: no route, status code,
response body or capability value changes.

## Tasks

### Task 1: Failing tests (RED)

File: `tools/ghub-answer-disclosure.test.mjs` (node:test).

- [x] DISCLOSURE-97-1: an unconfigured host keeps its function-level vocabulary
  (`capabilities()` = `{ answer: "unsupported" }`, `listReceipts()` and
  `listQuestions()` = `source: "unavailable"`) and every transport read over
  HTTP is refused first with `503 {"error":"Transport commands unavailable"}`,
  so neither function-level word is observable there.
- [x] DISCLOSURE-97-2: the README lists all five transport routes with the other
  endpoints and names both layers, including the deliberate decision to keep
  the vocabularies apart.
- [x] Recorded RED: 97-1 passed on the first run because the behaviour it pins
  is already correct (it is the guard for the documented state, not the defect),
  and 97-2 failed with `README must list GET /api/transport/questions with the
  transport routes`.

### Task 2: README

File: `README.md`.

- [x] List the five transport routes in the Dashboard endpoints list, pointing
  at the transport section.
- [x] Add "Transport commands" with one line per route, including
  `GET /api/transport/capabilities`.
- [x] Add "Two layers, two vocabularies": function-level state
  (`unsupported`; `source: "unavailable"`) versus the HTTP-level refusal
  (`503` + `Transport commands unavailable`), and the reason the vocabularies
  stay apart.
- [x] Move the transport read authentication text under that section so the
  transport routes are documented in one place.

### Task 3: Make the decision visible where the words are produced

File: `tools/ghub-transport-host.mjs`.

- [x] Comment beside `capabilities()`: it answers "can this host act", the read
  methods answer "was this read available", and an HTTP caller sees the
  dashboard's 503 before either.

## Verification

- [x] `node --test tools/ghub-answer-disclosure.test.mjs` — all DISCLOSURE tests
  pass except the pre-existing TCP-listen test, which fails in this sandbox with
  `EPERM` before and after the change.
- [x] `node --test tools/ghub-transport.test.mjs tools/ghub-transport-questions.test.mjs tools/ghub-mcp.test.mjs`
  — passing.
- [x] `npm test` — 536 pass, 65 fail; the same 65 fail at the base commit in
  this sandbox (loopback TCP listen `EPERM` and the GitHub fixture paths that
  need it), so the change adds no failure.
- [ ] `.traceability.yaml` — scenarios are bound to the two node assertions
  above; `orca verify` cannot execute them because this change has no
  `tests/transport-state-layers-97` Vitest harness (the same degraded mode
  every change in this repo reports).
