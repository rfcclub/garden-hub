## Architecture

`install` renders the plist first, then takes the advisory lock, then checks the destination, then writes.

The replacement is one step from the filesystem's point of view: a new file is created in the destination's own directory with `O_CREAT|O_EXCL|O_NOFOLLOW` and mode 0644, the whole plist is written through its descriptor, the descriptor is `fchmod`-ed and `fsync`-ed, and the file is renamed over the destination. `rename(2)` within one directory is atomic, so a reader sees either the old plist or the new one. A `write(2)` that fails partway damages only the temporary file, which is unlinked, and the destination still holds the previous bytes with its previous mode and inode. This is what removes the need for a durable preimage on a failed write: the old behaviour had to keep one because truncation had already happened.

The destination is checked before the rename, not after: `lstat` refuses a symbolic link or a non-regular file, a read-only descriptor opened with `O_NOFOLLOW` gives the link count, and a file with more than one link is refused because rewriting it would rewrite whatever shares its inode. The no-`--force` content comparison and the `--force` contract are unchanged in meaning; the comparison now reads the destination instead of the descriptor it is about to write through.

A private directory under `TMPDIR` still holds the preimage, but only so that a failed `launchctl bootstrap` can put the previous plist back. Restore verifies that the path still is the file this run wrote (same device and inode, one link, mode 0644, same digest) and then renames a restored copy into place. If anything about the path changed, restore refuses and the backup is retained for the operator. Restoring the previous plist does not restart a job that was already stopped before the install, and the README says so.

Both commands open the agent directory and take a non-blocking kernel advisory lock on that open descriptor. On macOS the script uses the system `lockf` utility's descriptor mode; on Linux it uses `flock` for isolated test runs. The kernel releases the lock when the descriptor and any copies inherited by children have all closed, including after the holding process is killed. A surviving child can therefore hold the lock until it exits. If the directory cannot be opened or the lock cannot be acquired, the command fails closed. No PID file or stale-directory takeover is involved. This serialises cooperating runs using the same directory inode; an editor, an unrelated tool, an older version using a different lock, or replacement of the directory itself is outside that guarantee. Destination identity checks remain necessary.

Absence detection is a matcher, not a string comparison. `job_is_confirmed_absent` requires exit status 113 and a single statement naming the quoted label and this uid as a whole number in the user's gui domain. It must not combine a label or uid from a different diagnostic line. Everything else, including a different status and a message naming another label or another uid, fails closed. The matcher does not use a pipeline, so `pipefail` and an early `grep` exit cannot change the result.

`uninstall` takes the same lock before it reads the job state and removes the plist, so it cannot remove a plist that an `install` is still deciding about. `status` takes no lock: it only reads.

## Components

- `tools/service/ghub-service.sh`: descriptor-based `acquire_lock`, `job_is_confirmed_absent`, the rewritten `cmd_install` (temporary-file write, rename, restore), `cmd_uninstall`, `cmd_status`.
- `tools/ghub-service.test.mjs`: `SVC-ATOMIC-1..4`, `SVC-LOCK-1..9`, `SVC-ABSENT-1..5`; `SVC-BOOTSTRAP-6` rewritten to assert the new, stronger guarantee.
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
| SVC-LOCK-2 | tools/ghub-service.test.mjs | isolated: the lock is released after a holder without surviving children dies |
| SVC-LOCK-3 | tools/ghub-service.test.mjs | isolated: the lock is released on success and on refusal |
| SVC-LOCK-4 | tools/ghub-service.test.mjs | isolated: uninstall honours a held lock |
| SVC-LOCK-5 | tools/ghub-service.test.mjs | isolated: install creates the agent directory on a fresh home |
| SVC-LOCK-6..9 | tools/ghub-service.test.mjs | isolated: fresh-home uninstall, concurrent contenders, process death, and an inherited descriptor |
| SVC-ABSENT-1 | tools/ghub-service.test.mjs | isolated: 113 with different wording is still evidence |
| SVC-ABSENT-2 | tools/ghub-service.test.mjs | isolated: a message naming another uid is not evidence |
| SVC-ABSENT-3 | tools/ghub-service.test.mjs | isolated: a message naming another label is not evidence |
| SVC-ABSENT-4 | tools/ghub-service.test.mjs | isolated: unrelated diagnostic lines and nonmatching label punctuation fail closed |
| SVC-ABSENT-5 | tools/ghub-service.test.mjs | isolated: a matching absence message with a different exit status fails closed |

The fixture has its own temporary home, dashboard stub, fake `launchctl` and temporary `TMPDIR`. No test installs, unloads, or contacts a real launchd job. Both the focused test and the full suite are required, because the write path is shared by every install case.

## Dependencies

The existing Node executable and bash, plus the system `lockf` utility on macOS (`flock` on Linux for tests).

## Migration

None. An installation made by the previous version keeps working: the plist contents are identical, and the next `install` or `uninstall` uses the new path.

## Rollback plan

No database, stored schema, or plist migration needs to be reversed. Before
changing versions, prevent new `install` and `uninstall` invocations and
confirm that existing invocations and their children have exited: the old and
new helpers use different locks and must not run concurrently. Restore the
previously deployed helper from a verified backup, or revert the release commit
in the deployment checkout; verify that the restored file matches the selected
previous revision before allowing helper invocations again. This code rollback
does not itself unload the job or rewrite the installed plist.

Reverting only the lock fix restores the earlier PID-directory lock and its
known concurrent stale-takeover race. Until a corrected helper is deployed,
run the old helper only one operation at a time. Reverting the entire atomic
replacement change also restores the previous write behavior and its risk of a
partially written plist on failure. A retained backup must be checked before any
manual plist recovery; this plan does not claim that a live rollback was tested.
