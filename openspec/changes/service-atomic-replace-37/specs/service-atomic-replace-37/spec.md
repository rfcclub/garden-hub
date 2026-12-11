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
- **WHEN** the lock's recorded process no longer exists
- **THEN** the command clears the stale lock, proceeds, and releases the lock it took

#### Scenario: The command finishes or is refused
- **WHEN** a run completes successfully, or exits through a refusal
- **THEN** it has released its lock

### Requirement: Detect an absent job by meaning, not by exact wording

The `uninstall` and `status` commands SHALL treat exit status 113 with a message naming this label in this user's gui domain as evidence that the job is absent, independently of the surrounding message text.

#### Scenario: The absence message is worded differently
- **WHEN** launchctl exits 113 with a message that names the label and the uid but with a different prefix, a trailing newline, or different spacing
- **THEN** `status` reports `job: not loaded` and `uninstall` removes a leftover plist

#### Scenario: The message names another domain
- **WHEN** the message names the label but a different uid
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails

#### Scenario: The message names another job
- **WHEN** the message names a different label that contains this one as a prefix
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails

#### Scenario: The status is not 113
- **WHEN** launchctl exits with any other status
- **THEN** `status` reports `job: unknown` and `uninstall` keeps the plist and fails
