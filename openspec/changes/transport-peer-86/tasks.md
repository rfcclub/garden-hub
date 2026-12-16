# Tasks: transport-peer-86

Issue: rfcclub/garden-hub#86. The issue body is the intent of record.

## What this change delivers

- [x] **A production owner of the peer.** `tools/ghub-transport-harness.mjs`
  names one harness command out of band (`GHUB_TRANSPORT_HARNESS_CMD`), starts
  it once, and speaks ACP's newline-delimited JSON-RPC over its stdin/stdout
  through the peer shape `createAcpAdapter` already requires. The resulting
  adapter is passed to `createDashboardServer` as `transportAdapter`, so the
  seam #80/#81 delivered is reachable outside a test for the first time.
- [x] **An unset variable is the honest no-peer state**, not a start-up error:
  `createHarnessTransport()` returns `null` and the server builds without an
  adapter, exactly as it does today. A variable that is set but unusable is a
  start-up failure (one line, no URL, exit 1), because an operator who named a
  harness must not silently get a dashboard that never talks to it.
- [x] **The commands name the missing component.** A command with no peer
  answers `503 {"error":"No transport peer configured"}` instead of
  `Transport adapter unavailable`, which read like a transient fault. An
  adapter with no answer surface answers
  `503 {"error":"Transport adapter cannot answer questions"}`.
- [x] **A third disclosure state.** `GET /api/transport/capabilities` reports
  every command type under `commands` as `unsupported` (no peer: retrying
  cannot help), `available-but-disabled` (peer exists, type not enabled), or
  `available` (peer exists and type enabled). `answer` is derived from the same
  rule as `commands['session-answer']`, so the two fields cannot disagree.
  This is the third state #86 asks for; it composes with `#84`'s three-state
  `answer` rather than redefining it.
- [x] **The CLI owns the child's lifetime.** The entry point starts the named
  harness before the route serves anything, and closes it on an ordered server
  close or a failed bind. The hub still installs no signal handler (documented
  behaviour), so a killed hub leaves the child to see its stdin close — the
  protocol's own EOF.

## Tests

- [x] `tools/ghub-transport-harness.test.mjs` — HARNESS-1..11, plus HARNESS-5b
  (a complete over-bound line closes the peer), HARNESS-5c (a line exactly at
  the bound is still delivered) and HARNESS-5d (a backpressured write is not a
  closed peer). The cases that
  need a harness start a **real child process** that speaks ACP; the routes are
  reached over a Unix socket like the transport tests. HARNESS-9 proves a
  harness-initiated
  permission question reaches the hub and is answered; HARNESS-10 proves an
  operator-enabled `session-prompt` answers 200 end to end through a started
  harness; HARNESS-11 proves the no-peer disclosure and refusal.
- [x] `tools/ghub-dashboard-startup.test.mjs` — three new cases spawn the entry
  point: a harness that cannot start is one line, no URL, exit 1; a malformed
  command line is reported without echoing it; a non-configuration start-up
  failure after the harness spawned still stops the child.
- [x] `tools/ghub-answer-disclosure.test.mjs` — updated to the additive
  `commands` field; `answer` is unchanged and the no-peer shape is asserted.
- [x] `tools/ghub-transport.test.mjs` and `tools/ghub-transport-questions.test.mjs`
  — unchanged and green (68 cases together with the harness suite).

## What this change deliberately does not do

- It does not choose a harness runtime. #7 closed without running its POC, so
  there is no evaluation result to build on; the operator names the command and
  the README states that a harness is not chosen here.
- It does not add a UI for answering a question. That is #73's slice, not #86's;
  #86 is about the capability being unreachable at all.
- It does not restart a dropped harness on demand. A drop reaches the hub
  through the `onClose` path #83 defines, and recovery is starting the
  dashboard again.
- It does not change the receipt shape, the enabled-command gate, the question
  store, or any existing route's authentication.

## Verification notes

- Focused suites green: `node --test tools/ghub-transport.test.mjs
  tools/ghub-transport-questions.test.mjs tools/ghub-transport-harness.test.mjs`
  — 68 pass, 0 fail.
- `tools/ghub-answer-disclosure.test.mjs`, `tools/ghub-dashboard-client.test.mjs`
  and other DOM-rendering suites cannot run in this worktree: `jsdom` is a
  devDependency and `npm ci` cannot reach the registry here
  (`ENOTCACHED` offline). The answer-disclosure assertions this change touches
  are host-level and were exercised directly against `createTransportHost`.
- `tools/ghub-dashboard-startup.test.mjs`'s two loopback-binding cases fail in
  this sandbox with `EPERM` on `listen` — the same two cases fail on
  `origin/main` before this change (verified by stashing). The change's own two
  start-up cases pass.
