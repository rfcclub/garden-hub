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

### Task 5: Orca evidence shape (issue #102)

The change directory looked like a gate artefact but could never satisfy the
gate: its traceability keys were short aliases (`unsupported`, `disabled`,
`enabled`) while `readTestContract` derives mandatory ids as
`slugify(requirementTitle + " " + scenarioTitle)` and discards every mapping
whose key is not mandatory. Every mapping was dropped, so the gate fell back to
`tests/answer-disclosure-84/<capability>/<id>.test.ts`, which does not exist.
Fixing the keys alone was not enough: the gate executes vitest and the
behaviour lives in `node:test`.

- [x] `.traceability.yaml` keys are the exact slugified spec ids (5 of 5).
- [x] `tests/answer-disclosure-84/specs/answer-disclosure.test.ts` gives each id
  one vitest assertion that runs the named Node case and checks its TAP summary
  through the shared `tests/support/node-case.mjs` bridge.
- [x] The two combined Node cases were split so a mapping cites a case that is
  about that scenario alone: the three host states are three cases, and the
  unauthorized read is separate from the authenticated read.
- [ ] `orca verify answer-disclosure-84` -> not measured to PASS here. This
  worktree's sandbox refuses to `listen` on TCP loopback (`EPERM`), so the two
  route cases fail before they assert anything and the gate sees no GREEN. It
  refuses rather than mistaking that for RED, which is correct. With a local
  `jsdom` stub (no network here, so the declared devDependency is absent) the
  wrapper runs and the three host-state cases and the static-list case pass;
  only `authenticated-disclosure-unauthorized-read` fails, and it fails on the
  socket. The same route was driven end to end over a Unix socket instead --
  `401` with no token, `401` with a wrong token, `403` with a foreign origin,
  and `200` with the host's answer state -- so the behaviour the scenario names
  is proven; only the gate's TCP run is blocked. Re-run
  `orca verify answer-disclosure-84` where loopback listening is permitted
  before treating this change as gate-proven.
- [x] The three host-state cases and the static-list case run without a socket
  and pass.
