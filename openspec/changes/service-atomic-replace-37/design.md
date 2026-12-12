## Architecture

`install` renders the plist first, then takes the advisory lock, then checks the destination, then writes.

The replacement is one step from the filesystem's point of view: a new file is created in the destination's own directory with `O_CREAT|O_EXCL|O_NOFOLLOW` and mode 0644, the whole plist is written through its descriptor, the descriptor is `fchmod`-ed and `fsync`-ed, and the file is renamed over the destination. `rename(2)` within one directory is atomic, so a reader sees either the old plist or the new one. A `write(2)` that fails partway damages only the temporary file, which is unlinked, and the destination still holds the previous bytes with its previous mode and inode. This is what removes the need for a durable preimage on a failed write: the old behaviour had to keep one because truncation had already happened.

The destination is checked before the rename, not after: `lstat` refuses a symbolic link or a non-regular file, a read-only descriptor opened with `O_NOFOLLOW` gives the link count, and a file with more than one link is refused because rewriting it would rewrite whatever shares its inode. The no-`--force` content comparison and the `--force` contract are unchanged in meaning; the comparison now reads the destination instead of the descriptor it is about to write through.

A private directory under `TMPDIR` still holds the preimage, but only so that a failed `launchctl bootstrap` can put the previous plist back. Restore verifies that the path still is the file this run wrote (same device and inode, one link, mode 0644, same digest) and then renames a restored copy into place. If anything about the path changed, restore refuses and the backup is retained for the operator. Restoring the previous plist does not restart a job that was already stopped before the install, and the README says so.

The lock is a directory beside the plist (`.ghub-service.lock`) containing the holder's pid. `mkdir` is atomic on every filesystem this script can meet and bash 3.2 has no portable `flock`, so the directory is the primitive. A lock whose pid is gone, or a lock with no pid after a short grace period, is stale and is taken over; anything else fails closed with the holder's pid in the message. `trap ... EXIT` releases the lock on every exit path, including `die`. The lock is advisory: it excludes another run of this script, not an editor or an unrelated tool, and the identity checks before the rename remain the defence there.

Absence detection is a matcher, not a string comparison. `job_is_confirmed_absent` requires exit status 113, a statement that the service could not be found, the quoted label, and this uid as the whole number following `domain for user gui: `. The match is done with `case` patterns rather than a `grep` pipeline, because under `pipefail` a `grep -q` that exits early can fail the pipeline on `SIGPIPE` and turn a correct message into a refusal. Everything else, including a different status and a message naming another label or another uid, still fails closed.

`uninstall` takes the same lock before it reads the job state and removes the plist, so it cannot remove a plist that an `install` is still deciding about. `status` takes no lock: it only reads.

## Components

- `tools/service/ghub-service.sh`: `acquire_lock`, `release_lock`, `lock_is_stale`, `job_is_confirmed_absent`, the rewritten `cmd_install` (temporary-file write, rename, restore), `cmd_uninstall`, `cmd_status`.
- `tools/ghub-service.test.mjs`: `SVC-ATOMIC-1..4`, `SVC-LOCK-1..4`, `SVC-ABSENT-1..3`; `SVC-BOOTSTRAP-6` rewritten to assert the new, stronger guarantee.
- `README.md`: the replacement, the lock, the absence matcher, and what is still not atomic.

## Data Model

No database or configuration schema changes. The plist's contents and mode are unchanged.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| SVC-ATOMIC-1 | tools/ghub-service.test.mjs | isolated: partial and immediate write failure leave bytes, mode and inode unchanged |
| SVC-ATOMIC-2 | tools/ghub-service.test.mjs | isolated: a failed fresh install leaves no destination and no leftovers |
| SVC-ATOMIC-3 | tools/ghub-service.test.mjs | isolated: a replacement swaps the whole file (new inode, one link, mode 0644) |
| SVC-ATOMIC-4 | tools/ghub-service.test.mjs | isolated: a failed preimage write aborts before the destination is touched |
| SVC-LOCK-1 | tools/ghub-service.test.mjs | isolated: a held lock makes install fail closed |
| SVC-LOCK-2 | tools/ghub-service.test.mjs | isolated: a lock left by a dead process is taken over |
| SVC-LOCK-3 | tools/ghub-service.test.mjs | isolated: the lock is released on success and on refusal |
| SVC-LOCK-4 | tools/ghub-service.test.mjs | isolated: uninstall honours a held lock |
| SVC-ABSENT-1 | tools/ghub-service.test.mjs | isolated: 113 with different wording is still evidence |
| SVC-ABSENT-2 | tools/ghub-service.test.mjs | isolated: a message naming another uid is not evidence |
| SVC-ABSENT-3 | tools/ghub-service.test.mjs | isolated: a message naming another label is not evidence |

The fixture has its own temporary home, dashboard stub, fake `launchctl` and temporary `TMPDIR`. No test installs, unloads, or contacts a real launchd job. Both the focused test and the full suite are required, because the write path is shared by every install case.

## Dependencies

The existing Node executable and bash; no new dependency.

## Migration

None. An installation made by the previous version keeps working: the plist contents are identical, and the next `install` or `uninstall` uses the new path.
