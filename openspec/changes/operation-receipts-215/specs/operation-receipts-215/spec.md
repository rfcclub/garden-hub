# Confirmed repository operations

## ADDED Requirements

### Requirement: Report confirmed operations
#### Scenario: Created PR receipt
- **WHEN** an authenticated PR creation returns a canonical reference in the requested repository
- **THEN** the session sidecar receives one bounded PR-opened observation.

#### Scenario: Repository-confirmed merge
- **WHEN** a successful guarded merge is corroborated by the repository API for the same PR and head with a valid merge SHA
- **THEN** the sidecar receives one merged observation; absent or mismatched evidence produces none.

#### Scenario: Optional local delivery
- **WHEN** the configured session socket is absent or rejects a report
- **THEN** the operation result stays unchanged and no other endpoint is contacted.
