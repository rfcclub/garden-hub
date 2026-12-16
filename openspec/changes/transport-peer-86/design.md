# Design: transport-peer-86

## One owner, one child, one adapter

`tools/ghub-transport-harness.mjs` is the production owner. It is the only
module in the product that starts a process:

```
GHUB_TRANSPORT_HARNESS_CMD ──splitCommandLine──► command + args
        │
        ▼
  createStdioPeer ──{request, notify, onMessage, onRequest, onClose, close}──►
        │
        ▼
  createAcpAdapter ──► transportAdapter ──► createDashboardServer
```

Nothing below the peer changed. The ACP adapter, the question store, the
receipt ledger and every route are the ones #47/#80/#81/#82/#83/#85 delivered;
this change adds the thing their seam was missing.

## Why the operator names the command

#7 closed without running its POC, so there is no evaluated harness runtime to
default to. A built-in default would be the hub claiming a capability nobody
measured. `GHUB_TRANSPORT_HARNESS_CMD` is therefore the only way a peer exists,
and its absence is a state the product discloses rather than an error.

The alternative considered and rejected: auto-detect a harness on `PATH` by
trying known names. That guesses a runtime, fails slowly, and makes "no peer"
indistinguishable from "the wrong program answered".

## Unset is not the same as broken

- Unset/blank ⇒ `createHarnessTransport` returns `null` ⇒ the server is given
  no adapter ⇒ `listQuestions()` is `unavailable`, every `commands.*` state is
  `unsupported`, and a command is refused `503 No transport peer configured`.
- Set but unsplittable ⇒ `invalid-command` ⇒ one stderr line, exit 1.
- Set but cannot start (spawn failure, ACP handshake failure) ⇒ one stderr
  line, exit 1, child stopped.

An operator who named a harness must not silently get a dashboard that never
talks to it; an operator who named none must not get a start-up failure for a
state the product supports.

## The third state

`answer` (from #84) already had three values. This change applies the same three
to every command type under `commands`, so an operator who enables
`session-prompt` sees that there is no peer instead of a 503 that reads like a
transient fault:

| state | condition |
| --- | --- |
| `unsupported` | unconfigured host, no adapter, or (for `session-answer`) an adapter with no `answerQuestion` |
| `available-but-disabled` | the peer exists, the command type is not enabled |
| `available` | the peer exists, the command type is enabled |

`answer` is now derived as `commands['session-answer']` so a single payload can
never say "answer is available" and "the answer command is unreachable" at the
same time. The #84 spec scenarios are unchanged: for an unconfigured host or an
adapter without `answerQuestion`, both read `unsupported`.

## Lifecycle

- The adapter is started before the server listens, so the ACP handshake happens
  at start-up. A handshake failure is therefore a start-up failure.
- `server.on('close')` closes the peer, which ends the child's stdin and sends
  it `SIGTERM`.
- A bind failure also closes the peer, so a failed start leaves no child behind.
- The hub installs no signal handler (the documented behaviour: SIGTERM ends
  it). A killed hub closes the child's stdin implicitly; the child sees EOF,
  which is the protocol's own end.
- The hub never restarts a harness on demand. Recovering a dropped harness
  means starting the dashboard again.

## Wire discipline

ACM messages are newline-delimited JSON-RPC 2.0. The peer:

- keeps a write-side id counter and settles each response by id;
- answers a harness-initiated request through the same `onRequest` path the
  replay peer's `requestFromAgent` models, and replies `-32601` when the hub
  has no handler (never leaves a request hanging);
- refuses every outstanding request on close, exit, stdout end, or a line
  beyond `MAX_STDIO_LINE_BYTES` (1 MiB), rather than buffering or hanging. The
  bound applies to a complete line as well as the partial one between chunks:
  a message that arrives with its newline is a whole message, so it is measured
  before `JSON.parse` sees it;
- treats a stdin `write` that returns `false` as backpressure, not as a lost
  child: the bytes are already accepted by the pipe and flush on `drain`, so a
  real loss still arrives only through `error`, `exit` or stdout `end`;
- inherits the child's stderr so the harness's own diagnostics reach the log.

## The dashboard UI answers nothing, stated rather than implied

The browser holds no bearer token — that is #84's deliberate design, and the
sessions panel says so. Wiring an answer control into the page is therefore a
design decision about browser-held credentials, not a missing
`fetch('/api/transport/commands')`, and it belongs to #73's slice list. This
change records that as an explicit non-goal instead of leaving the gap to be
rediscovered.
