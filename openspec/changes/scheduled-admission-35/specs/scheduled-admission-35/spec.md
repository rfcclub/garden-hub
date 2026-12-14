# Spec: atomic scheduled admission

## ADDED Requirements

### Requirement: Admit scheduled work only into an idle conversation

The controller SHALL provide one admission operation that checks the target
conversation for active and pending work and claims the single operation slot in
one synchronous step, so no foreground input can be observed as idle and then
overtaken.

#### Scenario: An idle conversation admits the work
- **WHEN** the target conversation is the active one and has neither an in-flight
  turn nor a pending record
- **THEN** the admission succeeds, the slot is occupied before the call returns,
  and a concurrent control command reports `busy`

#### Scenario: A simultaneous foreground input wins the slot
- **WHEN** foreground input claims the slot first and a scheduled admission for
  the same conversation is attempted
- **THEN** the admission is refused as `busy` naming the foreground command, no
  pending record is created, the scheduled workflow never reaches the runtime,
  and the foreground work completes unchanged

#### Scenario: A scheduled admission made first blocks foreground input
- **WHEN** scheduled work is admitted and then a foreground control command
  arrives
- **THEN** the control command reports `busy` naming the scheduled command and
  the scheduled work still completes

### Requirement: An already-active turn refuses admission

The controller SHALL refuse scheduled admission while a turn is in flight.

#### Scenario: An active turn holds the slot
- **WHEN** a compact, wrap-up, summary or model update is in flight for the
  conversation
- **THEN** admission is refused as `busy` with the in-flight command and kind,
  the scheduled workflow is not started, and the active turn is not interrupted

### Requirement: Pending work refuses admission

The controller SHALL refuse scheduled admission while an unresolved pending
record exists, because that work may still be running.

#### Scenario: An uncertain prior control leaves pending work
- **WHEN** a prior control settled `uncertain` and left a pending record
- **THEN** admission is refused as `busy` with that command and kind `pending`,
  the pending record is unchanged, and nothing is replayed

### Requirement: Competing scheduled requests admit exactly one

The controller SHALL admit only the first of several scheduled requests for the
same conversation.

#### Scenario: Two scheduled requests on one tick
- **WHEN** two scheduled admissions are attempted back to back
- **THEN** the first is admitted, the second is refused as `busy` with kind
  `scheduled`, and only the admitted workflow reaches the runtime

### Requirement: A refusal is explicit and side-effect free

A refused admission SHALL report why without claiming the work was done and
without changing, interrupting or replaying the work that holds the
conversation. A stale conversation id SHALL be refused rather than redirected.

#### Scenario: The conversation is no longer active
- **WHEN** the requested conversation id is not the active conversation
- **THEN** the admission reports `conversation-mismatch` and the runtime is never
  reached

#### Scenario: The channel is not ready
- **WHEN** the adapter reports the channel as failed
- **THEN** the admission reports `not-ready` and the runtime is never reached

#### Scenario: Unusable arguments
- **WHEN** the conversation id or command is missing or empty
- **THEN** a `TypeError` is thrown before any state changes

### Requirement: Admission is not delivery

The admitted result SHALL expose the outcome the scheduled workflow actually
observed, and an acknowledgement alone SHALL NOT be reported as completion.

#### Scenario: Uncertain scheduled outcome
- **WHEN** the workflow reports an uncertain outcome
- **THEN** the completion settles `uncertain`, a pending record with reason
  `<command>-uncertain` is persisted, and no later admission replays it

#### Scenario: Failed scheduled outcome frees the slot
- **WHEN** the workflow reports failure, or no workflow was supplied
- **THEN** the completion settles `failed` with the underlying error (or
  `scheduled-unavailable`), the pending record is cleared, and a later admission
  may be admitted

#### Scenario: Restart with scheduled work in flight
- **WHEN** the process stops with admitted scheduled work in flight
- **THEN** the restarted controller surfaces it as `uncertain` with
  `interrupted-restart`, refuses to admit it again, and never resumes it
