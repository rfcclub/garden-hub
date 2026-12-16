# Intent: permission requests are not the same capability as answers (issue 110)

Issue #110, label `bug`: "Capability disclosure says answer is available for a
peer that cannot take permission requests."

## Problem

`GET /api/transport/capabilities` reports `answer` from the adapter's
`answerQuestion` method. A transport peer may implement the answer surface yet
lack the optional `onRequest` handler that carries agent-initiated permission
requests. With such a peer, a permission request is refused
`unsupported-request` and no question record is created, while the disclosure
still says `answer: "available"`. The probe that observed this was run by the
author of the work on #97 and #100 and was not re-run by the reporter.

## Desired outcome

`answer` keeps its existing three-state contract, and the disclosure states the
missing inbound-request handler as a separate fact. An owner reading the
capability payload can distinguish "answers to questions are available" from
"permission requests can actually arrive."

## Acceptance Criteria

- `answer` is unchanged: `unsupported`, `available-but-disabled`, or `available`
  exactly as specified by `answer-disclosure-84`.
- The capability payload gains `permissionRequests`.
- `permissionRequests` is `available` only when the host is configured and the
  adapter declares the `session-request-permission` transport method.
- `permissionRequests` is `unsupported` when the host is unconfigured, no
  adapter is configured, or the adapter does not declare that method.
- The ACP adapter declares `session-request-permission` only when the peer
  exposes an `onRequest` function; an answer-only peer does not get the
  declaration.
- A permission request through an answer-only peer is still refused
  `unsupported-request` and creates no question, proving the disclosure fact
  corresponds to the real transport behavior.
- `answer` remains `available` in that case; the new fact is additive and does
  not collapse the existing state.

## Non-goals

- Do not change the `answer` states, the enabled-command gate, the question
  projection, or command execution.
- Do not infer request support from `answerQuestion` or from any other adapter
  method. The fact comes from the adapter's declared transport methods.
- Do not touch the unconfigured-host behavior (#97) or the declaration/adapter
  shape validation (#100), and do not broaden either of those fixes.
- Do not add a dashboard display for this fact; the dashboard continues to say
  answer capability is not reported there.
