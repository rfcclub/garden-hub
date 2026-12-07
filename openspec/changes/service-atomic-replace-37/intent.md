# Intent: service-atomic-replace-37

## Raw Request

Address items 1, 2 and 3 of issue #37 (follow-up to the launchd service PR #15).

## Problem

- **Item 1.** `install` opened the destination for rewriting and truncated it before writing. When a write failed partway (a full disk, for example) the installed plist was left incomplete, and the only copy of the previous bytes lived in a private directory under `TMPDIR`, which can be cleaned before the operator notices.
- **Item 2.** The destination checks (existing file, link count, identity) and the later write or unlink were separate steps, so a second `install` or `uninstall` running at the same time could replace or remove a plist the first had just checked.
- **Item 3.** `uninstall` and `status` recognised an absent job only for exit status 113 *and* one exact `launchctl` message string. Any change in that message wording made a correctly absent job unreadable, and the operator had to patch the script.

## Desired Outcome

- A failed write leaves the installed plist exactly as it was, with no recovery copy needed.
- Two cooperating runs of this script cannot interleave their checks with each other's replacement.
- An absence message is read for what it asserts (this job, this domain, this status), not compared to a recorded string.

## Users / Actors

- The operator who installs and removes the dashboard agent on a macOS host.
- Future maintainers who must not reopen the same defects.

## Current Context

Item 4 (a time-of-check gap between `launchctl print` and `bootout`) and item 5 (no real-launchd round trip) stay as known limits: this change is confined to one host with no real login session, and claiming a round trip that was never run would be worse than leaving the item open. Item 4's window is now inside the lock but the launchd job can still change under it, which the README states.

## Scope

- `tools/service/ghub-service.sh`, `tools/ghub-service.test.mjs`, `README.md`, and this change directory.

## Non-Goals

- Items 4 and 5 of #37.
- Changing the plist contents, the port behaviour, or the `--force` contract.
- Live installation, deployment, or publication.

## Constraints

- `/bin/bash` 3.2 must still run the script: no bash 4 features. Locking uses the system kernel-lock utility: `/usr/bin/lockf` on macOS and `/usr/bin/flock` from util-linux on Linux. If the required utility or lock is unavailable, fail closed.
- Do not use PID files or `mkdir` ownership for locking. The kernel lock is advisory on the opened agent-directory descriptor; it remains held while any process retains an inherited copy of that descriptor.
- The destination is never opened for writing.
- No new package dependency; the platform lock utility above must already be available.

## Success Criteria

- A write that fails after a partial `write(2)` leaves the destination's bytes, mode and inode unchanged.
- A held lock makes a second run fail closed without touching the plist; after all descriptors holding the kernel lock are closed, another run can acquire it.
- An 113 message naming this label and this gui domain is accepted whatever its prefix or spacing; a message naming another label or another uid is not.
- `npm test`, `npm run test:orca` and `npm run test:wake` pass.

## Risks

- The lock is advisory: it serialises this script, not an editor or another tool.
  - Mitigation: the identity checks before the rename stay in place, and the README says the lock is advisory.
- A rename changes the inode, so anything holding an open descriptor to the old plist keeps the old file.
  - Mitigation: launchd is booted out and bootstrapped from the path after the rename, and the README states it.
