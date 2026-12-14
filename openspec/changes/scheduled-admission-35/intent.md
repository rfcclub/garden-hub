# Intent: atomic scheduled admission (issue 35)

Issue #35 — "Atomically admit scheduled work only when a conversation is idle".

## Problem

A scheduler can observe an idle conversation, then foreground input can arrive
before the scheduled request is submitted. The scheduled work may therefore be
queued even though the conversation is no longer idle.

## Desired outcome

Provide an atomic admission operation that starts scheduled work only when the
target conversation has neither active nor pending work. Otherwise return an
explicit busy result without altering or interrupting foreground work.

## Scope and constraints

- The idle check and the claim on the operation slot happen in one synchronous
  step, so nothing can interleave between them.
- An active foreground turn, an already-visible uncertain (pending) record, and a
  competing scheduled request are all reported as `busy`, naming what holds the
  conversation.
- A refusal changes no state, never interrupts foreground work and never queues
  or replays the scheduled work.
- Admission is a claim, not delivery: `completion` reports the outcome the
  scheduled workflow itself observed, and an acknowledgement alone is never
  treated as exactly-once delivery.
- Isolated tests cover simultaneous foreground input and scheduled admission in
  both orders, an already-active turn, pending work, and competing scheduled
  requests.

## Approval note

This record implements issue #35 under the work order that assigned it. The
issue's approval label state was not observable from this environment and is not
asserted here.

## Non-goals

- No live scheduler, timer or channel wiring in this change.
- No change to the existing control-command behaviour, persistence format or
  readiness semantics.
