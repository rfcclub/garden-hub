# Spec: question lifecycle bound to its turn

## ADDED Requirements

### Requirement: A question is answerable only while its turn is alive

A pending permission question SHALL belong to the turn that was in flight for
its session when the question arrived, and SHALL stop being answerable the
moment that turn ends.

#### Scenario: The turn ends normally
- **WHEN** a prompt in flight resolves with `stopReason: 'end_turn'` and a
  question asked during that turn is still pending
- **THEN** the question resolves as `{ outcome: { outcome: 'cancelled' } }`,
  leaves `pendingQuestions()`, and `answerQuestion` on it is refused with
  `unknown-question`

#### Scenario: The harness confirms a cancellation
- **WHEN** the hub sends `session/cancel` and the prompt then resolves with
  `stopReason: 'cancelled'`
- **THEN** the question resolves as cancelled and leaves the store

#### Scenario: A cancellation the harness has not confirmed
- **WHEN** the hub sends `session/cancel` and the prompt is still in flight
- **THEN** the question remains pending and answerable, because a cancel request
  is not an outcome

#### Scenario: A prompt that fails
- **WHEN** the prompt request itself rejects or its result is malformed
- **THEN** the turn counts as ended and its questions leave the store

#### Scenario: One session's turn ends while another is in flight
- **WHEN** two sessions each hold a prompt and a question, and one prompt
  resolves
- **THEN** only that session's question is cancelled; the other session's
  question remains answerable

### Requirement: A question outside any turn is not attributed to a turn

A question that arrives with no turn in flight for its session SHALL NOT be
bound to some other turn, and SHALL be ended only by `stop()` or by a dropped
transport.

#### Scenario: A question asked before any prompt
- **WHEN** a question arrives for a session with no prompt in flight
- **THEN** it stays in the store and remains answerable, and `stop()` cancels it

#### Scenario: A question with no session provenance
- **WHEN** the harness holds several sessions and the question names none
- **THEN** it is never cancelled by a single session's turn ending

### Requirement: A dropped transport cancels every question and stops claiming to work

The adapter SHALL treat a transport drop as an ending for every pending
question and SHALL NOT continue to report a status it can no longer observe.

#### Scenario: The peer closes without a protocol goodbye
- **WHEN** the peer signals a close while the adapter has not been stopped
- **THEN** every pending question resolves as cancelled and leaves the store,
  `diagnostics().started` is false, and `diagnostics().status` is `failed`

#### Scenario: An ordered shutdown is not a drop
- **WHEN** `stop()` closes the peer and a close signal arrives afterwards
- **THEN** the status is `stopped`, not `failed`, and the questions were already
  cancelled by `stop()`

#### Scenario: A peer that cannot signal a drop
- **WHEN** the peer has no `onClose` handler
- **THEN** the adapter still works, and questions end with `stop()`
