## Why

A scheduler that reads `state()` and then submits work races foreground input:
between the idle observation and the submission, a control command can claim the
conversation's single operation slot. The scheduled work is then queued against a
conversation that is no longer idle.

## What Changes

- Add `admitScheduled(conversationId, { command, perform })` to
  `createChannelControls`. The idle check (no in-flight turn, no pending
  uncertain record, readiness ready, matching active conversation) and the claim
  on the operation slot happen in one synchronous step.
- Return an explicit busy result rather than queueing when the conversation is
  not idle, naming what holds it, without altering or interrupting that work.
- Expose the admitted work's own outcome through `completion`, reported with the
  existing `completed` / `failed` / `uncertain` vocabulary.

## Capabilities

### Modified Capabilities

- `scheduled-admission-35`: scheduled work is admitted atomically only into an
  idle conversation; a refusal is explicit and never claims delivery.

## Impact

`tools/ghub-channel-controls.mjs`, its tests, and `README.md`. No live wiring, no
scheduler implementation, no new dependency.
