# Tasks: answer-disclosure-84

- [x] Cover host states, static list, authenticated route and dashboard copy.
- [x] Move answer disclosure to authenticated transport; update session list and UI.
- [x] Update README and change documentation.
- [ ] Complete verification: the wider suite and Orca change verification fail as described below.

The prior worker reported RED: `node --test tools/ghub-answer-disclosure.test.mjs`
had 0 pass, 2 fail (`capabilities is not a function`, static list included
answer); a separate route assertion returned 404 rather than 401. This record is
reported by the worker, not independently replayed here.

`orca issue open 84 --name answer-disclosure-84` failed because the worktree
has no Git remotes, including with `GH_REPO=rfcclub/garden-hub`. `orca spec`,
`orca design` and `orca plan` created the change scaffolding; `orca intent`
failed because the change already existed. `orca verify answer-disclosure-84`
failed in degraded mode: 0/5 scenarios covered, no
`tests/answer-disclosure-84` Orca harness. The node tests are not Orca-mapped.
`npm test` passed 722 and failed 22: existing suites include long Unix socket
paths that fail with the session TMPDIR and a Chrome cleanup failure.

### Task 6: contract alignment for issue #100

- [x] `capabilities()` requires all three halves before reporting `available`:
  the adapter's `capabilities.methods['session-answer'] === true` declaration,
  a callable `answerQuestion`, and a callable `pendingQuestions`. A missing or
  `false` declaration is not a claim, so duck-typing beside a silent adapter no
  longer produces `available` (#100 fix direction 2).
- [x] `tools/ghub-transport-acp.mjs` declares `'session-answer': true` in
  `ACP_METHODS`; it is peer-independent because the adapter exposes both halves
  for every peer (#100 fix direction 3).
- [x] `TRANSPORT_METHODS` is the one list `assertTransportAdapter` enforces, so
  the export cannot claim a requirement the validator ignores. `pendingQuestions`
  is deliberately absent: it is the optional half of answering, and the host
  reports a missing one as `unsupported` instead of rejecting an adapter that
  answers out of band (#100 fix direction 1).
- [x] `tools/ghub-answer-disclosure.test.mjs` covers the reachable failure from
  #100 — an adapter with `answerQuestion` but no `pendingQuestions` — plus an
  explicit `false` declaration and an absent one (#100 fix direction 4).
- [ ] `source` on the capability read is NOT added. #100 records it as out of
  scope, and issue #97 settled the two vocabularies: `capabilities()` states
  "can this host act" and keeps `unsupported` for an unconfigured host, while
  `listQuestions()`/`listReceipts()` state "was this read available" with
  `source: 'unavailable'`. Adding `source` here would re-open #97 and break
  `DISCLOSURE-97-1`, which asserts the two-vocabulary shape (and, after #86,
  the `commands` map).

### Task 7: merge current main into the branch (2026-12-17)

The branch was stale and conflicting. Its earlier merge of `origin/main` had
dropped `permissionRequests`, `resolveCancels`, `settledCancels` and the
per-peer `session-request-permission` declaration that #120 added, and had also
removed the `session/prompt-failed` events and `isTurnInFlight()`. Those
removals were never part of #100.

- [x] Merged `origin/main` (`012fdc8`) into the branch as a merge commit. At
  that time main also carried #97's two-vocabulary decision, #102/#118's Orca
  gate mapping with the split Node cases, and #127's fix for the
  `REMOTE-AUTH-8` Chrome test.
- [x] `tools/ghub-transport-host.mjs` is main's file with only the #100 gate
  applied: main's `{answer, permissionRequests, commands}` shape is kept,
  `permissionRequests` still follows the per-peer
  `session-request-permission` declaration, and `answer` still derives from
  `commands['session-answer']`. The cancel ledger and turn tracking are main's
  and untouched. The gate sits inside `commandCapability`, so every command
  type and `answer` are judged by the one rule.
- [x] `tools/ghub-answer-disclosure.test.mjs` is main's file with the #100
  cases added to the `unsupported` case; main's split cases stay split so each
  mapped scenario still cites a case about that scenario alone.
- [x] `openspec/changes/answer-disclosure-84/specs/.../spec.md` keeps main's
  five scenarios and states the #100 gate in `Unsupported`/`Disabled`/`Enabled`.
  `.traceability.yaml` is main's (5 of 5 slugified ids); no scenario was added,
  so no mapping changed. The separate `Provenance on the capability read`
  requirement was dropped with `source`.
- [x] README keeps main's "Two layers, two vocabularies" section verbatim and
  the answer bullet now names all three conditions for `available`.
- [x] Measured after the merge, on this worktree: `npm test` passes 902/902
  (the Chrome `REMOTE-AUTH-8` walkthrough ran, it did not skip) and
  `orca verify answer-disclosure-84` reports `Coverage: 100% (5/5)` and
  `Verdict: PASS` — the gate run Task 5 could not complete here now completes.
- [x] Each of #100's fix directions was checked by removing it and watching the
  suite go red: dropping `'session-answer': true` from `ACP_METHODS` fails four
  cases, and dropping the `pendingQuestions` gate fails the `unsupported` case.

### Task 8: rebase onto main 748085f (2026-12-17, second pass)

Main moved two commits past `012fdc8` while #113 sat open: `9fa359d` (#86/#123,
the transport harness and the `commands` map) and `748085f` (#135/#136,
`SESSION-52`). #86 touched `capabilities()` in the same place #100 does, so the
merge conflicted in one hunk.

- [x] `tools/ghub-transport-host.mjs`: kept #86's `commands` map and its
  `answer: commands['session-answer']` derivation, and moved the #100 gate into
  `commandCapability('session-answer')` — the declaration and both methods are
  now checked where the map is built, so `answer` and `commands` cannot diverge.
  #86's `commandCapability` only checked `answerQuestion`; the merge adds the
  declaration and `pendingQuestions` halves without dropping its peer test.
- [x] README: #86 rewrote the same bullet twice (the "Transport commands"
  section and the earlier dashboard paragraph); both now name all three
  conditions, and "Two layers, two vocabularies" is still main's.
- [x] `tools/ghub-answer-disclosure.test.mjs` auto-merged: #100's three extra
  `unsupported` adapters stay in the one `unsupported` case, and #86's cases are
  untouched, so every mapped scenario still cites a case about itself alone.
- [x] `design.md`/`tasks.md` no longer call the payload "two-field": #86 added
  `commands`, and the shape that matters to #97 is the vocabulary, not the
  field count.
- [x] Measured on this worktree after the merge: `npm test` passes 920/920 and
  `orca verify answer-disclosure-84` reports `Coverage: 100% (5/5)`,
  `Verdict: PASS`.
