# Implementation Plan: service-uninstall-recheck-37

Item 4 of issue #37. Base: main at `71a4f9a`.

Item 5 of #37 (a real install/uninstall round trip on a live login session) stays
open: `launchctl bootstrap` fails closed with an I/O error in this work
environment even for a bare probe job, so no round trip can be recorded here.

## Tasks

### Task 1: Re-read the job state after a failed bootout

**Files:**
- Modify: `tools/service/ghub-service.sh`
- Test: `tools/ghub-service.test.mjs`

- [x] **Step 1: RED** Add SVC-UNINSTALL-9 (a job that vanished before bootout is
  confirmed absent, not a failure), SVC-UNINSTALL-10 (a bootout that fails while
  the job remains keeps the plist) and SVC-UNINSTALL-11 (an unreadable second
  read is not absence). The fixture gains `bootoutUnloads` so a failing
  `bootout` can model a job that did stop anyway, and the `laterPrint*` options
  with a `bootoutSeen` marker so the reads after a bootout attempt can answer
  differently. SVC-UNINSTALL-9 failed with
  `launchctl bootout failed; plist not removed`.
- [x] **Step 2: GREEN** In `cmd_uninstall`, capture the bootout status instead of
  dying on it; on failure re-read `launchctl print` and accept only a confirmed
  absence. Everything else keeps the previous refusal.
- [x] **Step 3: Verify** `bash -n`, the focused `SVC-UNINSTALL` cases, and the
  full service test file.

## Verification

- [x] `bash -n tools/service/ghub-service.sh` reports no syntax error.
- [x] `node --test --test-name-pattern='SVC-UNINSTALL' tools/ghub-service.test.mjs`:
  14 pass, 0 fail.
- [x] `node --test tools/ghub-service.test.mjs`: 78 pass, 0 fail.
- [ ] A real install/uninstall round trip on macOS (item 5 of #37). Not run here:
  `launchctl bootstrap` fails closed in this environment.
- [ ] Orca verify, gate-plan and gate-code. Not run here: those tools are not on
  this host.

## Coverage

- SVC-UNINSTALL-9: a failed bootout whose job is now gone removes the plist.
- SVC-UNINSTALL-10: a failed bootout whose job is still loaded keeps the plist.
- SVC-UNINSTALL-11: an unreadable second read is not accepted as absence.
- SVC-UNINSTALL-1, -3, -7, -8 keep every previous refusal unchanged.
