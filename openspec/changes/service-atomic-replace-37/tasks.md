# Implementation Plan: service-atomic-replace-37

Addresses items 1, 2 and 3 of issue #37. Base: main at `2eb8ec22`.

Items 4 and 5 of #37 are deliberately out of scope here: item 4's window is narrowed by the lock but not closed (the launchd job can still change under it), and item 5 needs a real login session that this host does not have.

Item 4 was taken up afterwards in `openspec/changes/service-uninstall-recheck-37`, which re-reads the job state after a failed `bootout` so a job that stopped on its own is not reported as a failure. Item 5 stays open: `launchctl bootstrap` fails closed in this work environment, so no real round trip has been recorded.

## Tasks

### Task 1: Replace the plist atomically

**Files:**
- Modify: `tools/service/ghub-service.sh`
- Test: `tools/ghub-service.test.mjs`

- [x] **Step 1: RED** Add SVC-ATOMIC-1 (partial and immediate write failure), SVC-ATOMIC-2 (failed fresh install), SVC-ATOMIC-3 (replacement swaps the inode) and SVC-ATOMIC-4 (failed preimage write). SVC-ATOMIC-1 failed by showing the destination truncated to 10 bytes; SVC-ATOMIC-3 failed because the destination was rewritten in place.
- [x] **Step 2: GREEN** Write the whole plist to a temporary file in the destination's directory, `fchmod`, `fsync` and rename it into place; open the destination read-only with `O_NOFOLLOW` for the identity and content checks; keep the private preimage only for a failed bootstrap and restore it by rename after verifying the path is still the file this run wrote.
- [x] **Step 3: Verify** `node --test tools/ghub-service.test.mjs` and the full `npm test`.

### Task 2: Serialise cooperating runs

**Files:**
- Modify: `tools/service/ghub-service.sh`
- Test: `tools/ghub-service.test.mjs`

- [x] **Step 1: RED** Add SVC-LOCK-1 (held lock), SVC-LOCK-2 (stale lock), SVC-LOCK-3 (release on success and on refusal) and SVC-LOCK-4 (uninstall honours the lock). Three of four failed for the missing lock.
- [x] **Step 2: GREEN** Take a pid-bearing lock directory beside the plist before the destination checks and before the uninstall's job query; take over a lock whose pid is gone; release it from an `EXIT` trap.
- [x] **Step 3: Verify** Re-run the focused cases and the full suite.

### Task 3: Read the absence message by meaning

**Files:**
- Modify: `tools/service/ghub-service.sh`
- Test: `tools/ghub-service.test.mjs`

- [x] **Step 1: RED** Add SVC-ABSENT-1 (different wording accepted), SVC-ABSENT-2 (another uid refused) and SVC-ABSENT-3 (another label refused). SVC-ABSENT-1 failed against the exact-string comparison; the two refusals already passed and are kept as controls.
- [x] **Step 2: GREEN** Replace the recorded string with `job_is_confirmed_absent` (status 113, "could not find service", the quoted label, this uid as the whole number after the domain), matched with `case` patterns so `pipefail` and `SIGPIPE` cannot change the answer.
- [x] **Step 3: Verify** Re-run the focused cases and the full suite.

## Verification

- [x] `node --test tools/ghub-service.test.mjs`: 74 pass, 0 fail.
- [x] `npm test`: 480 pass, 0 fail (468 before the change, 12 new).
- [x] `npm run test:orca`: 15 pass; `npm run test:wake`: 58 pass.
- [x] `bash -n tools/service/ghub-service.sh` reports no syntax error.
- [ ] A real install/uninstall round trip on macOS (item 5 of #37). Not run here: this host has no login session.
- [ ] Orca verify, gate-plan and gate-code. Not run here: those tools are not on this host.

## Coverage

- SVC-ATOMIC-1: partial and immediate write failure.
- SVC-ATOMIC-2: failed fresh install.
- SVC-ATOMIC-3: successful replacement.
- SVC-ATOMIC-4: failed preimage write.
- SVC-LOCK-1 to SVC-LOCK-4: held, stale, released, and uninstall.
- SVC-ABSENT-1 to SVC-ABSENT-3: different wording, another uid, another label.
- SVC-BOOTSTRAP-6 is rewritten: the partial-write case now asserts the destination is whole rather than retained for manual recovery.
- Every pre-existing SVC-* case still passes unchanged, including the symlink, hard-link, port, bootstrap-rollback and uninstall cases.
