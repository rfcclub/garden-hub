# Spec: activity-indicator-32

## ADDED Requirements

### Requirement: Per-request activity indication after acceptance

The tracker SHALL, after a message is accepted for a specific outstanding request, show/refresh a chat-scoped activity indicator for that request approximately every four seconds while tracking remains valid. The indicator SHALL NOT be treated as proof that the request ran or that a reply was delivered.

#### Scenario: ACT-001 four-second refresh while tracked
- **WHEN** a request is accepted (`track(requestId, chatId)`) and simulated time advances
- **THEN** the fake endpoint receives an initial indicator for that chat/request and further refreshes at ~4s intervals, with count > 1 after 12s and no refresh after confirmed terminal

#### Scenario: ACT-002 indicator is not proof of execution
- **WHEN** only indicator refreshes have occurred (no bound terminal evidence)
- **THEN** the request status remains `unresolved`/`running-unconfirmed`, never `completed`, and any alert wording does not claim the request ran

### Requirement: Bound terminal confirmation only

The tracker SHALL stop tracking a request only when its completion, failure, or cancellation is confirmed by evidence bound to that exact `requestId`. It MUST NOT infer completion from a disappearing record, an unrelated event, or matching text another input can reproduce.

#### Scenario: ACT-003 confirmed completion/failure/cancellation stop only that request
- **WHEN** `confirm(requestId, 'completed'|'failed'|'cancelled')` is called with evidence bound to that request
- **THEN** that request's refresh stops, its outcome equals the confirmed outcome, and no alert is sent for it at 10 minutes

#### Scenario: ACT-004 foreign or text-matching events do not complete a request
- **WHEN** a terminal event arrives for a different/unknown `requestId`, or text equal to a terminal phrase arrives without bound evidence
- **THEN** the tracked request remains unresolved, its refresh continues, and it is not marked completed

### Requirement: Chat-scoped coordination for concurrent requests

Activity indicators SHALL be scoped to a chat: coordinate concurrent requests so one terminal request does not stop the indicator while another request in the same chat is still eligible.

#### Scenario: ACT-005 two requests in one chat, first completes first
- **WHEN** requests A and B are tracked in the same chat, A completes (bound), and time advances
- **THEN** B's indicator refresh continues after A's completion, B is not completed by A's event, and a late terminal event for A still does not stop/complete B

### Requirement: Tracking loss marks outcome unconfirmed

When tracking becomes unsafe (lost ownership / supervision binding lost), the tracker SHALL stop refreshing on behalf of that request and mark its outcome `unconfirmed`. It SHALL NOT claim the request is running or completed.

#### Scenario: ACT-006 lost ownership stops refresh, outcome unconfirmed
- **WHEN** `loseTracking(requestId)` is called (or supervision/ownership is lost) before any terminal confirmation
- **THEN** no further indicator refresh is sent for that request, its status is `unconfirmed`, and a sibling request in the same chat may continue refreshing

#### Scenario: ACT-007 unknown status is never upgraded without bound evidence
- **WHEN** a request is `unconfirmed` and a late/unbound event arrives
- **THEN** the request is not auto-completed; only a bound `confirm` for that exact `requestId` (if still accepted) changes the outcome, and nothing is replayed

### Requirement: Single delayed-response alert at ten minutes

If a request is still unresolved after ten minutes AND supervision is available AND the unresolved state is safely known, the tracker SHALL attempt exactly one concise status alert. The alert MUST describe the observed state accurately (report uncertainty when continued execution cannot be established), MUST NOT include the original message content, and MUST NOT recommend an unavailable recovery command. There SHALL be no early alert and no duplicate alert.

#### Scenario: ACT-008 ten-minute alert, no early/duplicate
- **WHEN** a request remains unresolved and simulated time passes 10 minutes with supervision available
- **THEN** exactly one alert is attempted at/after 10:00, zero alerts before 10:00, and zero additional alerts when time advances further

#### Scenario: ACT-009 confirmed-terminal request gets no alert
- **WHEN** a request reaches a bound terminal outcome before 10 minutes
- **THEN** no alert is attempted for that request at 10 minutes

#### Scenario: Alert content honesty (ACT-010)
- **WHEN** the delayed alert is attempted for an unresolved request whose execution cannot be established
- **THEN** the alert text states uncertainty (e.g. "status unconfirmed"), contains no original message content, and contains no unavailable recovery command/instruction

### Requirement: Supervision unavailable or unrecoverable => no alert claimed

If supervision stopped and cannot safely recover its state, the tracker SHALL NOT claim an alert was sent and SHALL NOT send one on behalf of an unsafely-known state.

#### Scenario: ACT-011 no supervision at 10 minutes => no alert, no claim
- **WHEN** supervision is unavailable at the 10-minute mark (or was lost without safe recovery)
- **THEN** zero alerts are attempted, the request outcome is recorded as unconfirmed (not alerted), and no `sent` claim exists

#### Scenario: ACT-012 tracking lost before 10 minutes, supervision later available
- **WHEN** tracking was lost before 10 minutes (outcome `unconfirmed`) and supervision is available at/after 10 minutes with the unresolved state safely known
- **THEN** an alert may be attempted only under those conditions; if the unresolved state is not safely known, no alert is attempted

### Requirement: Alert send outcomes, ambiguity, and crash safety

The tracker SHALL record alert outcomes as `sent` (endpoint confirmed), `failed` (endpoint rejected), or `may-be-missing` (ambiguous response, or crash after submission before the result was recorded). It SHALL NOT automatically retry an alert whose send outcome is uncertain, and SHALL NOT claim exactly-once delivery across crashes or ambiguous API responses.

#### Scenario: ACT-013 failed alert is recorded and never retried
- **WHEN** the alert endpoint rejects/fails
- **THEN** the request records alert `failed` (or equivalent non-sent state), exactly one attempt was made, and advancing time makes no retry

#### Scenario: ACT-014 ambiguous alert response => may-be-missing, never retried
- **WHEN** the alert endpoint returns an ambiguous/unknown outcome
- **THEN** the request records `may-be-missing`, exactly one attempt was made, and no automatic retry occurs

#### Scenario: ACT-015 crash after alert submit before record => may-be-missing on restart
- **WHEN** the process stops after submitting the alert but before recording its result, then restarts from persisted state
- **THEN** the recovered request records the alert as `may-be-missing` (not `sent`), makes no new alert attempt, and does not claim exactly-once delivery

### Requirement: Restart safety

After restart, the tracker SHALL NOT resume timers as if tracking were still valid, SHALL NOT resubmit/replay any request, and SHALL surface previously-tracked unresolved requests as `unconfirmed` (alert state as recorded above).

#### Scenario: ACT-016 restart marks unresolved unconfirmed, no replay, no resumed refresh
- **WHEN** tracked requests persist across a restart (new tracker instance on the same state)
- **THEN** no indicator refresh resumes automatically, no request is resubmitted, outcomes are `unconfirmed` unless a bound terminal was already recorded, and timers from the old instance do not leak into the new one

### Requirement: Timer hygiene and shutdown

The tracker SHALL NOT leak timers across shutdown, loss of ownership, cancellation/terminal events, transport errors, or restart. `dispose()` SHALL clear all pending timers for its instance.

#### Scenario: ACT-017 no leaked timers after terminal/loss/dispose/transport-error
- **WHEN** requests terminate, lose tracking, encounter indicator transport errors, or the tracker is disposed
- **THEN** the fake scheduler's pending-timer count for finished scopes returns to zero and no further indicator/alert calls occur for finished requests

### Requirement: Failure isolation from normal delivery

Preserve normal message delivery and replies if the indicator or alert cannot be sent. Indicator/alert sink failures SHALL be contained (recorded/diagnosed), not thrown into the reply path, and SHALL NOT automatically resubmit the request.

#### Scenario: ACT-018 indicator/alert failure does not break reply delivery
- **WHEN** `sendIndicator` or `sendAlert` throws/rejects
- **THEN** the tracker's public calls do not throw into the caller, the recorded outcome reflects the failure honestly (`unconfirmed` alert-failure state as applicable), and a normal reply path (separate deliver callback in tests) still succeeds

### Requirement: Documentation of behavior and correlation limits

Operational behavior and remaining correlation limits SHALL be documented: the indicator/ack is not proof of execution/delivery, binding requires bound evidence per `requestId`, alert delivery is at-most-one-attempt with may-be-missing ambiguity, and live activation is a separate decision.

#### Scenario: ACT-019 documentation states limits honestly
- **WHEN** a reader opens the README channel section / docs for this module
- **THEN** it states the not-proof rule, the bound-evidence requirement, the may-be-missing alert semantics, and that no live endpoint is wired by this change
