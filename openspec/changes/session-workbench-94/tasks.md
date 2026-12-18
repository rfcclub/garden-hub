# Tasks: session-workbench-94

Issue: rfcclub/garden-hub#94 — the container for the five workbench surfaces #47
named and no issue delivered. The issue body is the intent of record.

## Where each surface landed

- [x] **Start work** — `session-start` is a `COMMAND_TYPES` entry that delegates
  to the adapter's `session/new` (`tools/ghub-transport-host.mjs`). The receipt
  records the adapter's answer. With no adapter wired the host fails closed
  with `503` (`No transport peer configured`), naming the missing peer without
  writing a receipt (matching #86 and `HOST-4`).
- [x] **Interrupt** — `session-cancel` stays a notification, and the receipt now
  records `{ requested: true }`. The confirmation is the prompt turn's own
  `stopReason: "cancelled"`, which the host cannot see at send time; asserting
  `cancelled: true` was the defect #85 tracks.
- [x] **Resume** — `session-resume` is a `COMMAND_TYPES` entry that delegates to
  the adapter's `session/load`. The ACP adapter declares `session-load` and only
  reports a session as resumed when the harness answered with the loaded id; a
  session the harness does not know is `{ status: "unknown", reason:
  "not-found" }`, never a resumed session.
- [x] **Changes view** — `tools/ghub-session-changes.mjs` plus
  `GET /api/sessions/changes`. Reads `git status --porcelain=v1 -z` and
  `git diff --numstat -z` for one workspace, carries provenance
  (`source`/`reason`/`message`) and truncation (`truncated`, `dropped.total`),
  and reports an unreadable workspace as `unavailable` with a stated reason
  rather than an empty file list. The workspace comes from configuration, never
  from the request.
- [x] **Terminal attach** — explicitly re-scoped, not delivered. No pty or
  scrollback reader exists, and the ACP adapter states it never reads a
  harness's terminal screen. It is the one entry left in
  `unsupportedCapabilities()`, with a `detail` stating why.
- [x] **Deterministic policy layer** — `tools/ghub-transport-policy.mjs`, applied
  inside the host to every instruction-bearing command before the adapter sees
  it. A fixed, documented deny-list (recursive/forced delete, `rmdir`, raw disk
  write and partitioning, destructive SQL, script piped to a shell, forced push,
  destructive history rewrite). The module states its scope: only the structured
  fields the host forwards (`label`, `command`); a refusal is `422` naming the
  rule id and its prose label, never the pattern source.

## Disclosure

- [x] `unsupportedCapabilities()` (`tools/ghub-sessions.mjs`) lists only
  `terminal`, the one surface with no home anywhere. `start`, `interrupt`,
  `resume`, `policy` and `answer` are host-derived (#84's rule, applied to all
  five surfaces); `changes` has its own authenticated read.
- [x] The transport host's `capabilities()` reports the host-derived surfaces and
  no longer claims or disclaims `changes`/`terminal`, which are not host
  commands.
- [x] `dashboard/index.html`'s sessions footnote names the route owners instead
  of a stale slice.

## Tests

- [x] `tools/ghub-transport-host.test.mjs` — HOST-1..17 (start/resume/refusal,
  policy, capabilities, idempotent replay).
- [x] `tools/ghub-session-changes.test.mjs` — CHANGES-1..15 (projection,
  honesty rules, bounded read, authenticated route, workspace not request-set,
  a mismatched Origin refused as 403).
- [x] `tools/ghub-transport-policy.test.mjs` — POLICY-1..9 (every documented
  rule, scope, determinism, no pattern disclosure, flag order and short-flag
  letter order do not bypass a destructive flag).
- [x] `tools/ghub-answer-disclosure.test.mjs` — DISCLOSURE-1..6 (both disclosure
  surfaces agree with reality, authenticated route over a Unix socket).
- [x] `tools/ghub-transport.test.mjs` — TRANSPORT-22 drives start and resume
  through the dashboard route.
- [x] Orca bridge: `tests/session-workbench-94/specs/session-workbench.test.ts`
  shells out to each named Node case and validates its TAP summary;
  `openspec/changes/session-workbench-94/.traceability.yaml` maps the 14 spec
  ids. Each of the 14 Node cases was run individually and reports
  `# tests 1 / # pass 1`.

## Verification, and what could not run here

- [x] Focused suites green: `node --test` over
  `ghub-transport-host`, `ghub-transport`, `ghub-transport-questions`,
  `ghub-sessions`, `ghub-answer-disclosure`, `ghub-session-changes`,
  `ghub-transport-policy` — 149 cases, 149 pass.
- [ ] `npm test` — 588 tests, 519 pass, 67 fail. All 67 failures are the
  sandbox, not this change: the 4 failing files (`ghub-dashboard-client`,
  `ghub-dashboard-overview-ui`, `ghub-dashboard-project-review-45`,
  `ghub-dashboard-slice2-ui`) fail with `ERR_MODULE_NOT_FOUND: Cannot find
  package 'jsdom'` (no `node_modules`; `npm ci` needs the network), and the
  route suites that bind loopback fail with `EPERM` — `listen(0, '127.0.0.1')`
  is refused in this environment. This branch with only the review fixes
  stashed: 586 tests, 517 pass, **the same 67 fail** — so these fixes add 2
  passing cases and no new failures. `origin/main` itself, checked out in a
  separate worktree, is 534 tests / 464 pass / 68 fail: it has the same sandbox
  failures and no `session-changes` suite, which is why it is not the baseline
  for a case-count comparison.
- [ ] `orca verify session-workbench-94` — the traceability file parses and all
  14 mapped Node cases pass, but Orca runs the bridge with vitest, which is not
  installed (`Cannot find module 'vitest/package.json'`). Every existing bridge
  test in the repository depends on the same missing devDependency, so this is
  the sandbox and not the mapping.
- [ ] A real-browser walkthrough, recorded the way #72 recorded its
  measurements — **not** run. The browser suite needs a loopback bind
  (`EPERM`) and headless Chrome's DevTools port; neither is available here. The
  session/changes routes were instead driven end to end over a Unix socket
  (401/401/403/200 with the host's capability state, and 401/401/200 with the
  workspace's changes), which is the same substitution the merged
  `answer-disclosure-84` and `dashboard-safe-rowid-20` changes record. This gap
  is stated rather than papered over; the walkthrough still has to be recorded
  on a host that can bind loopback.

## Boundaries this change did not cross

- No production harness runtime chosen (#7 closed without running its POC). The
  seam and the disclosure are delivered; a live adapter is #86's.
- No notification, cutover, owner inbox or authenticated remote access work
  (#73 slices 6/7, #75, #74).
- No write action beyond the command types the operator enables.
