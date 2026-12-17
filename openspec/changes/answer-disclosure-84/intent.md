# Intent: honest answer capability disclosure (issue 84)

## Problem

The static session capability list and dashboard described answer as unsupported,
although the transport host can answer questions when configured and enabled.

## Desired outcome

Report answer capability from the transport host without guessing from the
session projection or exposing a bearer token to the dashboard.

## Acceptance Criteria

- An unconfigured host or an adapter without `answerQuestion` reports `unsupported`.
- A configured host with an answer-capable adapter reports `available-but-disabled`
  when `session-answer` is disabled and `available` when it is enabled.
- The transport capabilities read uses existing authentication and origin checks;
  an unconfigured host returns 503 and a wrong bearer token returns 401.
- The static unsupported session list contains only `changes`, `interrupt`, and
  `terminal`. The dashboard says answer capability is not reported there and does
  not receive a bearer token for this disclosure.

## Amendment (issue #100)

`available` must describe something the owner can actually do, so it now
requires the adapter to declare `capabilities.methods['session-answer'] = true`
*and* to expose both `answerQuestion` and `pendingQuestions`. An absent or
`false` declaration is not a claim, and duck-typing a function beside a silent
adapter cannot produce `available`. A `source` field on the capability read was
considered and is not added: #100 records it as out of scope, and issue #97
settled that this method answers "can this host act" while the read methods
answer "was this read available".

## Scope and constraints

This disclosure does not enable commands or change question handling.
