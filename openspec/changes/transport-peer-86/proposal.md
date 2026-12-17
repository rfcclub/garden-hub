# Proposal: transport-peer-86

Issue: rfcclub/garden-hub#86, label `bug`. The issue body is the intent of
record; this proposal restates it so the change folder agrees with it.

## Why

#47's seam was real and tested, but nothing in the product constructed the peer
it needs. `createAcpAdapter` was referenced only by its own definition and two
test files, `transportAdapter` defaulted to `null`, and the CLI entry passed
none. So outside a test no transport command could run and no question could be
read: every command answered `503 Transport adapter unavailable`, which reads
like a transient fault rather than "there is no peer".

The disclosure could not tell the two apart either. `capabilities()` had two
states per command (`available` / `available-but-disabled`), so "unreachable, no
peer" and "enabled but the command failed" collapsed into the same 503.

## What changes

**`tools/ghub-transport-harness.mjs` (new)**

- `splitCommandLine(text)` splits a shell-like command line into argv; an
  unterminated quote or empty program is `invalid-command`.
- `createStdioPeer({ command, args })` starts one child process and speaks ACP's
  newline-delimited JSON-RPC over its stdin/stdout, matching the peer shape
  `createAcpAdapter` substitutes in tests: `request`, `notify`, `onMessage`,
  `onRequest`, `onClose`, `close`.
- A child that exits, a request that never came back, an unparsable line and an
  over-bound line all reach `onClose` once; every outstanding request is
  rejected with `peer-closed` rather than left hanging.
- `MAX_STDIO_LINE_BYTES` (1 MiB) bounds one wire message.
- `createHarnessTransport({ env })` reads `GHUB_TRANSPORT_HARNESS_CMD` and
  returns `{ peer, adapter, command, args }`, or `null` when it is unset or
  blank. It never chooses a harness runtime.

**`tools/ghub-dashboard.mjs`**

- The CLI entry calls `createHarnessTransport()` and passes its `adapter` into
  `createDashboardServer` as `transportAdapter`.
- A named harness is started once before the route serves (`await
  adapter.start()`); a harness that cannot start, or a command line that cannot
  be split, is a start-up failure: one line on stderr, no URL, exit 1, and no
  echo of the command line.
- The child is stopped on an ordered server close and on a failed bind.

**`tools/ghub-transport-host.mjs`**

- `capabilities()` gains `commands`, one entry per command type with the three
  states #84 introduced: `unsupported` (no peer, so retrying cannot help),
  `available-but-disabled`, `available`. `answer` is the same value as
  `commands['session-answer']`, so the payload cannot contradict itself.
- A command with no adapter answers `503 {"error":"No transport peer
  configured"}`; an adapter without `answerQuestion` answers
  `503 {"error":"Transport adapter cannot answer questions"}`. Both name the
  missing component instead of a fault-shaped message.

**Tests**

- `tools/ghub-transport-harness.test.mjs` (new): command-line splitting, the
  stdio peer over a real child process (round trip, child exit, over-bound
  line, argument validation), the owner (`null` without a command, one started
  adapter with one), a permission question reaching the hub through the real
  child and being answered, an operator-enabled prompt command answering 200
  through the started harness, and the no-peer disclosure and refusal.
- `tools/ghub-dashboard-startup.test.mjs`: a harness that cannot start and a
  malformed harness command line are each reported in one line, exit 1, print
  no URL, and echo neither the command line nor a stack trace.
- `tools/ghub-answer-disclosure.test.mjs`: the capability payload's new
  `commands` field, including that `answer` and `commands['session-answer']`
  agree.

**Docs**

- README gains a "Transport harness" subsection naming the environment
  variable, the start-up outcomes, and the fact that the hub never chooses or
  restarts a harness, plus the `commands`/three-state disclosure table.

## Impact

The capability payload gains one key (`commands`); callers that deep-equal the
whole body must add it (the repo's own disclosure test did). The `answer` value
is unchanged for every state. The question store, receipts, the answer command's
semantics, and #83's turn binding are untouched. No harness runtime is chosen:
`GHUB_TRANSPORT_HARNESS_CMD` is the operator's decision, and its absence is a
disclosed state, not an error.

## Not done

The dashboard UI still sends no command and calls no transport route: wiring a
permission card is #73's slice, and this change does not pretend the screen can
answer. The peer is reachable, not driven.
