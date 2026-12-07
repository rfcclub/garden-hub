## ADDED Requirements

### Requirement: Replace the plist without an incomplete state

The installer SHALL replace the destination with a complete file in one step and SHALL never leave a partially written destination.

#### Scenario: A write fails partway
- **WHEN** writing the rendered plist fails after a partial `write(2)`, for example on a full disk
- **THEN** the command exits non-zero, the destination's bytes, mode and inode are unchanged, no temporary file is left beside it, and launchd is not contacted

#### Scenario: A fresh install fails partway
- **WHEN** the first install fails while writing
- **THEN** no plist appears at the destination and the agent directory holds no leftover file

#### Scenario: A replacement succeeds
- **WHEN** the plist is written and renamed over an existing one
- **THEN** the destination is a regular file with mode 0644 and one link, and no temporary file remains

### Requirement: Serialise cooperating runs

The installer and the uninstaller SHALL hold an exclusive lock for the interval in which they read the destination and replace or remove it.

#### Scenario: Another run holds the lock
- **WHEN** a lock taken by a running process exists
- **THEN** the second command exits non-zero naming the reason, the plist is unchanged, launchd is not contacted, and the held lock is not removed

#### Scenario: A lock was left by a dead process
- **WHEN** the process holding the kernel lock dies and no child retains its descriptor
- **THEN** the kernel releases its lock, and a later command can proceed

#### Scenario: A child inherits the lock descriptor
- **WHEN** the holding process dies but a child still has the descriptor open
- **THEN** another command fails closed until the inherited descriptor closes

#### Scenario: Two contenders start together
- **WHEN** two cooperating processes attempt the operation at the same time
- **THEN** at most one enters the protected interval, including when a stale marker from an older implementation exists

#### Scenario: Uninstall on a fresh home
- **WHEN** uninstall is run with no agent directory and launchctl confirms the job is absent
- **THEN** it creates and retains the agent directory to acquire the shared lock, and reports that the plist is not installed without a lock error

#### Scenario: Platform detection fails
- **WHEN** the platform detection command fails before a lock can be acquired
- **THEN** the operation fails closed without contacting launchctl or modifying the existing plist

#### Scenario: The command finishes or is refused
- **WHEN** a run completes successfully, or exits through a refusal
- **THEN** it has released its lock

### Requirement: Detect an absent job by meaning, not by exact wording

The `uninstall` and `status` commands SHALL treat exit status 113 with a message naming this label in this user's gui domain as evidence that the job is absent, independently of the surrounding message text.

#### Scenario: The absence message is worded differently
- **WHEN** launchctl exits 113 with a message that names the label and the uid but with a different prefix, a trailing newline, or different spacing, including no space after `gui:`
- **THEN** `status` reports `job: not loaded` and `uninstall` removes a leftover plist

#### Scenario: The message names another domain
- **WHEN** the message names the label but a different uid
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails

#### Scenario: The message names another job
- **WHEN** the message names a different label that contains this one as a prefix
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails

#### Scenario: Conflicting output names the target on a separate line
- **WHEN** the missing-service statement names a different job or uid and a different diagnostic line mentions the target
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails

#### Scenario: The status is not 113
- **WHEN** launchctl exits with any other non-zero status
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails
