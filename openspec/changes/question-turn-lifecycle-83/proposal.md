# Proposal: question-turn-lifecycle-83

Issue: rfcclub/garden-hub#83, label `bug`. The issue body is the intent of
record; this proposal restates it so the change folder agrees with it.

## Why

A pending permission question lived until `adapter.stop()`, not until the turn
that asked it. Measured on `origin/main` `9ac42c9` (`node v26.5.0`): after
`end_turn`, after a `session/cancel` the harness answered with
`stopReason: 'cancelled'`, and after `peer.close()`, `pendingQuestions()` still
held the question and `answerQuestion()` still returned
`{ outcome: { outcome: 'selected', optionId } }`. Only `stop()`
(`tools/ghub-transport-acp.mjs:304-308` in the reported head) cleared anything.
`send()` forwarded `session/cancel` without touching the store, the prompt path
emitted the turn-end event without resolving questions, and no close handler
existed — so `diagnostics().status` still said `working` after the harness was
gone.

That is a correctness problem for the exact surface #47 built: an owner looking
at a live question card can grant a permission for a turn that is already over,
and the receipt says it succeeded.

## What Changes

- The adapter tracks turns in flight per session, from the moment a
  `session/prompt` is sent to the moment its own result names a `stopReason` (or
  the request fails).
- A question is bound, when it arrives, to the turn that was in flight for its
  session. When that turn ends, its questions resolve `cancelled` and leave the
  store before the caller sees the turn's result. A question asked with no turn
  open has no turn to end; it is kept and still ends with `stop()` or a dropped
  transport, which is stated rather than guessed.
- A dropped transport is distinguished from an ordered shutdown: the peer gains
  an optional `onClose` signal (the replay peer gains it too), and on a drop
  every question resolves `cancelled`, the adapter stops claiming to be started,
  and the status becomes `failed` instead of `working`. `stop()` closing the peer
  on purpose does not count as a drop.
- A question with no session provenance (a harness holding several sessions that
  named none) is never attributed to some other session's turn: it is left for
  `stop()` or the drop, because cancelling it against a turn it may not belong to
  would be a second, quieter version of the same bug.
- Tests: the four lifecycle paths are pinned, plus two boundaries — a question
  outside any turn, and a prompt that fails mid-turn.

## Capabilities

### Added Capabilities

- `question-turn-lifecycle-83`: a pending permission question is answerable only
  while the turn that asked it is alive; a turn's end, and a dropped transport,
  both cancel it and remove it from the read surface.

## Impact

`tools/ghub-transport-acp.mjs`, `tools/ghub-transport-questions.test.mjs`,
`openspec/changes/question-turn-lifecycle-83/**` (new). No dependency, no route
change, no command default change, no change to the question projection's shape.
