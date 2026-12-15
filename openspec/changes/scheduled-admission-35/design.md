# Design: atomic scheduled admission (issue 35)

## Shape

`tools/ghub-channel-controls.mjs` gains one method on the existing controller:

```js
const admitted = controls.admitScheduled(conversationId, { command, perform });
// { admitted: true, command, conversationId, completion }         — the slot was claimed
// { admitted: false, reason: 'busy', busy: { command, kind } }    — somebody already holds it
// { admitted: false, reason: 'conversation-mismatch' }            — not the active conversation
// { admitted: false, reason: 'not-ready' }                        — channel reported not ready
```

No new module and no new entry point is introduced: the scheduler and the
channel adapter already share one controller instance, which is what makes an
atomic check possible at all. A separate module reading the same state file
would re-open the very race this change closes.

## Atomicity

The controller keeps the conversation's work in two places already:

- `inflight` — the one operation currently running (`compact`, `wrapup`,
  `summary`, `model`, or now a scheduled command).
- `current.pending` — a visible record of work whose outcome is unknown.

`admitScheduled` tests readiness, conversation identity, `inflight` and
`current.pending`, and on success claims the slot through the same `begin()`
path a foreground control uses. Every one of those steps is synchronous — no
`await`, no filesystem round trip between the check and the claim — so no
foreground input can be interleaved on the event loop. The previous
read-then-submit sequence (`state()` → scheduler decides → `handleIncoming`)
is what allowed the gap; it is not replaced for human input, which keeps
arriving through `handleIncoming`.

Claiming the slot before calling `perform()` also means the scheduled work
occupies the same slot as foreground controls. A foreground command admitted
after the scheduled work reports `busy` exactly as it would for a running
`/compact`, and the scheduled work is never displaced by later input.

## Refusals change nothing

Every refusal returns before `begin()` is reached, so it cannot clear
`current.pending`, cannot create a pending record, cannot persist anything and
cannot touch the runtime. The `busy` refusal names what holds the slot —
`kind: 'control'` for a foreground operation, `'scheduled'` for competing
admitted work, `'pending'` for an unresolved outcome — so the scheduler can
report a true reason rather than guessing. An unknown pending outcome is
deliberately treated as busy: admitting new work into a conversation whose
previous work may still be happening would repeat the ambiguity.

## Outcome honesty

`admitted: true` states only that the work reached the runtime, not that it
was delivered or completed. The returned `completion` promise settles through
the existing `report()`/`lateOutcome()` path, so it carries the same guarantees
as a control:

- `completed` only from a runtime that reported completion.
- `failed` for a runtime failure, a missing workflow
  (`scheduled-unavailable`), or a thrown error.
- `uncertain` with no automatic retry when the runtime answer is ambiguous or
  arrives after `deadlineMs`; the record becomes pending and stays visible.
- `interrupted-restart` when the process stops with scheduled work in flight —
  the existing construction-time recovery already covers the persisted
  `inflight` marker, so no new state field is needed.

An acknowledgement from a channel or a scheduler is never consulted for any of
these, so nothing here claims exactly-once delivery.

## Boundaries

Only the controller knows whether a conversation is idle, and only inside one
process. Two processes using the same `stateRoot` can still race each other;
that would need a cross-process lock and is not part of this change. The
method also does not schedule, poll or retry — it admits one unit of work that
the caller performs.
