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

## Task 6: contract alignment after review of #113 (issue #100)

- [x] `capabilities()` reports `source` (`unavailable` for an unconfigured host
  or no adapter; `available` otherwise) beside `answer`, the same vocabulary the
  other transport reads use.
- [x] A missing `capabilities.methods['session-answer']` declaration blocks
  `available` exactly as an explicit `false` does; duck-typing no longer stands
  in for a declaration.
- [x] `tools/ghub-answer-disclosure.test.mjs` covers the missing-declaration
  adapter and the `source` field at function level and over HTTP; the three
  contract states were re-measured with a scratch script because `jsdom` (a
  devDependency) is absent in this sandbox and the test file imports it.
  `node --test tools/ghub-transport.test.mjs tools/ghub-transport-questions.test.mjs
  tools/ghub-dashboard.test.mjs` passes 94/94.
- [x] The seam's exported `TRANSPORT_METHODS` is the list `assertTransportAdapter`
  enforces, so the export can no longer claim a requirement the validator
  ignores. `pendingQuestions` is not in it: it is the optional half of
  answering, and the host reports a missing one as `unsupported` (issue #100)
  instead of refusing a seam-legal adapter. `TRANSPORT-3b` pins both halves.
