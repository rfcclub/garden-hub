## ADDED Requirements

### Requirement: A failed bootout is resolved by re-reading the job state

`uninstall` SHALL distinguish a job that is genuinely still loaded from one that
stopped between the state query and the unload, and SHALL keep the plist unless
the job is confirmed gone or confirmed unloaded.

#### Scenario: The job stopped before bootout
- **WHEN** `launchctl print` reports the job loaded and `launchctl bootout` then
  fails because the job no longer exists
- **THEN** `uninstall` re-reads the job state, accepts a confirmed absence, removes
  the leftover plist, and exits zero

#### Scenario: The job is still loaded after a failed bootout
- **WHEN** `launchctl bootout` fails and the job is still loaded
- **THEN** `uninstall` keeps the plist, does not claim it removed anything, and
  exits non-zero naming the failed bootout

#### Scenario: The job state cannot be established on the second read
- **WHEN** the second `launchctl print` neither succeeds nor confirms absence
- **THEN** `uninstall` keeps the plist and exits non-zero, as it did before
