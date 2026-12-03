# Design: channel-conversation-controls-30

## Shape

`tools/ghub-channel-controls.mjs` exports one factory,
`createChannelControls({ stateRoot, operatorId, chatId, catalog, runtime, now, deadlineMs, modelPause })`.
It returns `{ handleIncoming, state, pending }`.

`handleIncoming({ userId, chatId, text })` is the single entry point. It answers with
a discriminated object:

- `{ kind: 'message', text }` — ordinary conversation text, passed through untouched.
- `{ kind: 'ignored' }` — a slash command from anyone other than the operator or from
  another chat. It is dropped without a reply and without a runtime call.
- `{ kind: 'control', command, status, detail, pending? }` — the outcome the controller
  actually observed.

Statuses: `completed`, `failed`, `uncertain`, `partial`, `listed`, `selected`,
`rejected`, `paused`, `busy`, `unsupported`.

## Authorization

The operator identity and chat identity are constructor arguments, not message fields,
so a caller cannot widen them per message. Every incoming record is compared against
both before any state is touched.

## One operation slot

`runtime.compact`, `runtime.wrapUp` and `runtime.applyModel` are real workflows with
real durations. While one is outstanding the slot is occupied:

- `/model`, `/think` and `/new` stay available (they never touch the wrapped workflow).
  `/model` with an argument while busy reports `busy` because it needs the same slot.
- A second `compact`/`wrapup`/`summary` reports `busy` naming the in-flight command.
  It is not queued and not replayed.
- Ordinary messages are never blocked; they are returned as `kind: 'message'`.

The slot is not a queue, because a queued command would eventually run against a
conversation the operator can no longer reason about.

## Deadlines and uncertainty

`deadlineMs` bounds how long an admitted operation may stay open. The deadline is
checked when a control arrives, when a runtime outcome settles, and at every
`/summary` step boundary, so compaction never starts once wrap-up is overdue. An operation that
exceeds it is closed out as `uncertain` with `reason: 'deadline-exceeded'`; a late
runtime reply for the same operation can no longer claim success, because the pending
record for that command is already `uncertain`. Nothing retries automatically.

An `uncertain` runtime result also leaves a `pending` record and no persisted change to
the model.

## Persistence and restart

State lives in exactly one file: `<stateRoot>/channel-controls.json` (mode `0600`,
directory `0700`). Writes use an exclusively created temp file followed by `rename`,
so a reader never sees a partial document and no temp file is left behind.

The file carries `version`, `activeConversationId`, `conversations[]`, `model`,
`effort`, `pending` and `inflight`. While an operation is open, `inflight` names it.
On construction, a persisted `inflight` means the process stopped mid-command: the
outcome is unknown, so it becomes `pending = { command, status: 'uncertain', reason:
'interrupted-restart' }`, `inflight` is cleared, and nothing is resumed. An explicit
retry by the operator is the only way to run it again.

`/new` never deletes a conversation. The previous conversation is marked `archived` and
stays in `conversations[]`; the new one becomes `active` and remains selected after
restart.

## Model and effort

The catalog is the only source of truth. `/model` lists `catalog.models` ids as
advertised choices with an explicit note that account availability is not verified.
A model id absent from the catalog is `rejected` and changes nothing. A confirmed
runtime update is what makes `selected` — and only a confirmed value is persisted. A
runtime without the requested workflow is `failed` with `model-unavailable` (as
`compact`/`wrapUp` report `compact-unavailable`/`wrapup-unavailable`); a missing
workflow never stands in for a confirmed change.

`/think` lists the efforts the catalog advertises for the *selected* model and rejects
values outside that list, which is why switching to a narrower model can remove
previously valid efforts.

`modelPause()` is consulted before any model change and reports `paused` without
touching state or the runtime.

## `/summary`

`/summary` is two steps in one admitted operation on one conversation id:

1. `runtime.wrapUp({ conversationId })` must report `completed`. Anything else ends the
   command (`failed`, or `uncertain` when the wrap-up outcome is unknown) and compaction
   never starts.
2. `runtime.compact({ conversationId })` on the same id. Success is `completed` with
   `completed: ['wrapup', 'compact']`. A failure is `partial` with `completed: ['wrapup']`
   and `failed: ['compact']` plus the underlying error, so the operator can see that
   half the work landed.

## Boundaries

This module is the control plane only. It does not send into the channel, install a
command menu, mutate a model catalog, or verify account availability; those stay with
the channel adapter and remain a separate activation decision.
