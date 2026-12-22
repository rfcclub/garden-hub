## ADDED Requirements

### Requirement: File identity
The reader SHALL invalidate the cached month when the device or inode changes.

#### Scenario: Atomic replacement
- WHEN a new file replaces a cached log with equal size and modification time
- THEN the existing source returns the same sessions as a fresh source and drops the previous session.
