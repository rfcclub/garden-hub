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
