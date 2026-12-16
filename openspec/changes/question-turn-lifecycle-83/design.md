# Design: a question lives only as long as the turn that asked it (issue 83)

## The seam that was missing

The store was keyed on nothing but arrival. The turn existed only as a value
(`turnSessionId`) computed inside `request('session/prompt')` and thrown away
after the status was emitted. So there was no place the turn's end could reach
the store from.

The fix is one piece of adapter state, not a new layer:

```js
const turnsInFlight = new Map(); // session id -> depth of prompts in flight
```

- `beginTurn(session)` when the prompt is sent, `endTurn(session)` when its own
  result arrives, when it fails, or when its result is malformed. Depth, not a
  boolean, so two prompts opened on the same session do not end each other's
  questions when the first finishes.
- `endTurn` resolves every question whose `turnSession` is that session as
  `cancelled` and deletes it. Deletion happens in the same synchronous step, so
  a read that follows the turn's end cannot see a question the turn no longer
  owns, and `answerQuestion` on it is refused as `unknown-question`.

## Why the binding is recorded at arrival

`answerQuestion` reads the store. If the binding were computed at answer time, a
question could be answered against a turn map that has already changed. Recording
`turnSession` when the question arrives freezes the answer: a question either
belongs to the turn that was open for its session then, or it belongs to no turn.

`turnsInFlight.has(question.sessionId) ? question.sessionId : null` — the null
case is deliberate and tested (PERMISSION-16): a harness that asks before any
prompt, or with no session at all, cannot be bound to a turn the adapter never
saw. Cancelling such a question on an unrelated turn's end would be a quieter
form of the same bug, so it is left to `stop()` and to the drop path, which are
the two endings that are certainly real.

The field is internal. `pendingQuestions()` projects a fixed field list, so
`turnSession` never crosses: the projection's shape is unchanged, and the test
assertions on `dropped`/`incomplete_reasons`-free bodies still hold.

## Dropped transport vs ordered shutdown

`peer.close()` is how `stop()` shuts the transport down, so the close signal
cannot mean "the harness is gone" on its own. The adapter distinguishes by
reaching the handler only when `stopped` is false:

```js
function onPeerClosed() {
  if (disconnected || stopped) return; // stop() closes on purpose
  disconnected = true;
  started = false;
  cancelAllQuestions();
  turnsInFlight.clear();
  emitStatus('failed');
}
```

`failed` rather than `stopped`: nothing asked the adapter to stop, and the
harness is not there to answer for itself. `stopped` would report an outcome the
hub chose; `failed` states what was observed. This is the same rule the module
already follows for turn status — the status comes from the protocol, not from
local inference.

The peer signal is optional (`onClose`), the same way `onRequest` is optional: a
transport that cannot report a drop leaves questions alive until `stop()`, which
is the old behaviour, documented instead of assumed. `createReplayPeer` gains
`onClose`, fired once from `close()`, so the test path runs the same handler a
stdio peer would.

## What `send('session/cancel')` does, and does not do

A cancel the hub sends is a request. Until the harness answers the prompt with
`stopReason: 'cancelled'`, the turn is still in flight and the question is still
answerable. PERMISSION-13 pins both halves: unconfirmed cancel keeps the question
answerable, confirmed cancel cancels it. Cancelling on the *send* would remove a
question for a turn the harness may still be working in, which is the mirror of
the bug this issue reports.

## Cost

One Map, two counters per session, no timer, no listener on the harness socket
beyond the optional close signal. `diagnostics()` is unchanged in shape.
