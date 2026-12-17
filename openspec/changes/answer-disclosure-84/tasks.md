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
  `DISCLOSURE-97-1`, which asserts the two-field shape.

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
  applied: main's two-field `{answer, permissionRequests}` shape is kept, and
  `permissionRequests` still follows the per-peer `session-request-permission`
  declaration. The cancel ledger and turn tracking are main's and untouched.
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
