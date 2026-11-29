## ADDED Requirements

### Requirement: Opt-in and binding

#### Scenario: Existing behavior
- **WHEN** the drop directory is unset
- **THEN** existing automatic and forced wake selection remains unchanged

#### Scenario: Unknown client
- **WHEN** an unknown auto-mode client supplies a valid configured drop directory
- **THEN** drop is selected without advertising an on-wire wake capability

#### Scenario: Invalid directory or store
- **WHEN** the configured directory or store cannot be validated, is unsafe, or the messages directory is missing
- **THEN** the connection emits one diagnostic, writes no hint, and does not create either directory

### Requirement: No-clobber hint installation

#### Scenario: Eligible message
- **WHEN** an enabled connection reconciles a pending supported-recipient message
- **THEN** it writes only version, recipient and message ID into a private fsynced temp and atomically links a full-tag final hint without replacement

#### Scenario: Existing final entry
- **WHEN** a final name already exists
- **THEN** it is adopted only if it is a matching regular validated envelope, otherwise preserved and reported without claiming success

#### Scenario: Temporary name collision or replacement
- **WHEN** exclusive temp creation fails with EEXIST or the created temp path no longer matches its open descriptor
- **THEN** the existing or replacement entry is preserved and not unlinked

#### Scenario: Cleanup failure
- **WHEN** unlinking this attempt's own temp fails
- **THEN** the connection reports the failure and may leave the temp without removing any other entry

#### Scenario: Concurrent producers
- **WHEN** producers race to install the same final hint
- **THEN** neither replaces it and a losing producer validates the winner before adoption

### Requirement: Bounded connection lifecycle

#### Scenario: Delivered watcher callback
- **WHEN** the binding and watcher are healthy and a delivered callback reconciles an eligible inbox item successfully
- **THEN** exactly one matching final hint exists and repeated reconciliation is idempotent

#### Scenario: Suppressed callbacks
- **WHEN** no watcher callbacks are delivered and no acknowledgement trigger occurs during an interval
- **THEN** no later message hint is installed during that interval and no permanent absence or eventual delivery is implied

#### Scenario: Watcher failure or invalidation
- **WHEN** binding, watcher arm, runtime watcher, bound directory validation or hard-link installation fails
- **THEN** drop disables for the connection, preserves prior hints and ignores later callbacks and acknowledgements until a fresh connection

#### Scenario: Successful acknowledgement
- **WHEN** an enabled connection successfully acknowledges a message
- **THEN** it reconciles the remaining eligible inbox once without deleting any hint

#### Scenario: Soft threshold
- **WHEN** the documented per-store and per-recipient final-hint threshold is reached before installing
- **THEN** the connection stops creating further hints and reports once without deleting files or asserting a concurrent upper bound
