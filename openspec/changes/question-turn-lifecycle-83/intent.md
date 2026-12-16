# Intent: a question lives only as long as the turn that asked it (issue 83)

Issue #83, label `bug`: "A permission question outlives its turn: still
answerable after end_turn, cancel, and peer close."

## Problem

A pending permission question was answered into a turn that no longer existed.
The question lifecycle was bound to `stop()`, not to the turn or the connection
that asked it. Measured on `origin/main` `9ac42c9` (`node v26.5.0`), all three
endings behaved the same way: after `end_turn`, after a `session/cancel` the
harness confirmed as `cancelled`, and after `peer.close()`, the question was
still in `pendingQuestions()` and `answerQuestion(id, 'allow-once')` still
returned `{ outcome: { outcome: 'selected', optionId: 'allow-once' } }`.

The reason was structural, not a missing line: the turn existed only as a local
value inside `request('session/prompt')` and was thrown away before anything
could reach the store from it. `send()` forwarded `session/cancel` without
touching the store, the prompt path emitted the turn-end event without resolving
questions, and no close handler existed at all — so after the harness was gone
`diagnostics().status` still said `working`.

## Desired outcome

A pending permission question is answerable only while the turn that asked it is
alive. When that turn ends, is cancelled by the harness, or the transport drops,
the question resolves as cancelled, leaves the read surface, and an answer
against it is refused — before any caller can see the turn's end.

## Acceptance Criteria

- After `stopReason: 'end_turn'`, the question resolves
  `{ outcome: { outcome: 'cancelled' } }`, leaves `pendingQuestions()`, and
  `answerQuestion` on it throws `unknown-question`.
- After the harness confirms a cancellation (`stopReason: 'cancelled'`), the
  same. A `session/cancel` the harness has **not** confirmed is a request, not
  an outcome: the question stays answerable.
- After `peer.close()` without a protocol goodbye, every question resolves
  cancelled, `diagnostics().started` is false, and `diagnostics().status` is
  `failed` — the adapter stops reporting a status it can no longer observe.
- An ordered `stop()` is not a drop: it reports `stopped`, not `failed`.
- One session's turn ending never cancels another session's question.
- A question asked with no turn in flight is not attributed to some other turn.
- A prompt that fails or returns a malformed result counts as an ended turn.
- `capabilities`, the question projection's shape, the routes and the command
  defaults are unchanged.

## Non-goals

- No new route, no command default change, no scheduler, no timer.
- No change to `answerQuestion`'s answer semantics for a live question.
- No inference of turn state from local bookkeeping: the turn ends when the
  protocol says it ended, and only then.
- No attribution of a session-less question to a turn it may not belong to —
  that would be a quieter version of the same defect.

## Approval note

This issue carries the `bug` label, so the bug workflow applies: no
`orca:approved` gate. The issue body is the intent of record; this file restates
it so the change folder agrees with it.
