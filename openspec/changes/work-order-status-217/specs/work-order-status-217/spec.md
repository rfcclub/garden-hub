## ADDED Requirements

### Requirement: Read-only lane evidence
The reader SHALL report unavailable queries separately from successful empty results and SHALL restrict rows to explicitly allowed repositories. It SHALL preserve order and attempt identity independently of sessions.

#### Scenario: Missing and empty views
- WHEN the view is missing or a query fails
- THEN counts are unavailable without exposing the error.
- WHEN a query succeeds with no rows
- THEN counts are zero.

#### Scenario: Current execution and expiry
- WHEN a current running attempt has an execution start and a lease strictly later than now
- THEN it counts as active.
- WHEN the lease expires at or before now
- THEN the evidence is stale.
- WHEN the deadline is absent
- THEN liveness is unknown.
- WHEN an attempt is claimed, terminal, or not current
- THEN it does not count as running.

#### Scenario: Invalid lease deadline
- WHEN a claimed or running attempt has an invalid lease deadline
- THEN the deadline is normalized to null, liveness is unknown, and it does not count as running.
- AND other valid rows remain available and count normally.
