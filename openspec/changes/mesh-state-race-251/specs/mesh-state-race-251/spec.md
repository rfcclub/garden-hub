## ADDED Requirements

### Requirement: Mesh state consistency
The mail service SHALL preserve concurrent send records and serialize overlapping syncs.

#### Scenario: Send during sync
- **WHEN** an inbox poll is suspended and a send completes
- **THEN** the send's conversation link remains present after sync completes.

#### Scenario: Overlapping syncs
- **WHEN** a stage lookup is suspended and another sync and send are requested
- **THEN** the sync waits and both send records survive.
