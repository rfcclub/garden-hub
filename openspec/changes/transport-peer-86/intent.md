# Intent: the interactive workbench has a production owner of its peer (issue 86)

Issue rfcclub/garden-hub#86, label `bug`. The issue body is the intent of
record; this file restates it so the change folder agrees with it.

## Problem

#47 closed as `COMPLETED` through #80/#81. The seam those pull requests added is
real and tested, but nothing in the product constructs the peer that seam needs:
`createAcpAdapter` is referenced only by its own definition and the two
transport test files. Measured at `origin/main` `9ac42c9` (`node v26.5.0`),
with authentication configured and all three command types enabled and no
adapter injected:

```
GET  /api/transport/questions   200 {"source":"unavailable","questions":[]}
POST /api/transport/commands    503 {"error":"Transport adapter unavailable"}
GET  /api/sessions              200 {"source":"available","sessions":[],...}
```

The seam itself is fine: the same probe with an adapter injected answers the
question. Only the production path has no adapter, and the deployed launchd
agent inherits exactly that.

## Desired outcome

The state the product reports matches what it can do. Either a peer exists and
a command can run, or the read says the command is *unreachable* because no
peer is configured, and the refusal names the missing component instead of
reading like a transient fault.

## Acceptance Criteria

- The dashboard entry point can construct a transport adapter from an
  operator-named harness, and passes it to the server as `transportAdapter`.
- An unset or blank harness variable is a supported "no peer" state, not an
  error, and is disclosed as such (see the three states below).
- A harness named but unable to start is a start-up failure: one line on
  stderr, no URL, exit 1.
- `GET /api/transport/capabilities` reports each command type in a `commands`
  object with three distinguishable states — `unsupported` (no peer: retrying
  cannot help), `available-but-disabled`, and `available`. `answer` equals
  `commands['session-answer']` so one payload cannot contradict itself.
- Without a peer, a command is refused with a message naming the missing
  component, not "adapter unavailable".
- A pending permission question reaches the host through the real child
  process and can be answered, proving the production peer is the seam the
  tests already pin.
- The ACP wire is spoken over newline-delimited JSON-RPC on the child's
  stdin/stdout; a harness that exits, breaks a line, or exceeds the message
  bound closes the peer and rejects its outstanding requests.

## Non-goals

- Choosing a production runtime for any harness. #7 closed without running its
  POC, so the operator names the command; the change does not pick one.
- Auto-restarting a dropped harness.
- Any UI control for answering from the dashboard (that remains #73's slice;
  this change proves the route works through a real peer, not a browser).
- Changing the answer states, the enabled-command gate, the question
  projection, the receipt shape, or the ACP adapter's behaviour.
