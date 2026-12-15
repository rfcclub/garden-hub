# Design: re-read the job state after a failed bootout (item 4 of #37)

## The window

`uninstall` has always had two launchd calls in sequence:

1. `launchctl print gui/<uid>/<label>` — is the job loaded?
2. `launchctl bootout gui/<uid>/<label>` — if so, unload it.

The job can change between them. If it stops on its own, `bootout` fails with
"no such process" and the old code treated that as a failed uninstall: it kept
the plist and told the operator to verify state by hand, even though the end
state they asked for was already true.

## The change

When `bootout` exits non-zero the code asks `launchctl print` once more and
accepts the result only if `job_is_confirmed_absent` says the job is gone for
this label in this uid's gui domain. That helper already exists for item 3, so
the second read reuses the same wording-independent matcher: the recheck is
exactly as strict as the initial absence check.

Nothing else about the ordering changes. A `bootout` that succeeds is not
re-checked — it is the operator's request already fulfilled, and a second call
would only widen the window. A `bootout` that fails while the job is still
loaded keeps the plist and still fails, so the refusal is unchanged for the case
it was written for.

## What this does not close

The state can still change between the second `print` and the unlink, and
between the first `print` and the `bootout`. Removing the plist and unloading
the job are two different subsystems and no single launchd call does both. The
lock serialises this script's own runs, not launchd, so the remaining window is
narrowed, not closed, and the README says so.

Item 5 of #37 (a real install/uninstall round trip on a live login session)
stays open: `launchctl bootstrap` fails with `Input/output error` in this
environment even for a bare probe job, so a round trip cannot be recorded here.
Claiming one would be worse than leaving it open.

## Components

- `tools/service/ghub-service.sh`: `cmd_uninstall` re-reads the state through
  `job_is_confirmed_absent` when `bootout` fails.
- `tools/ghub-service.test.mjs`: `SVC-UNINSTALL-9` (a job that vanished before
  bootout is confirmed absent), `SVC-UNINSTALL-10` (a job that is still loaded
  is still a failure) and `SVC-UNINSTALL-11` (an unreadable second read is not
  absence). The fixture gains `bootoutUnloads` so a fake `bootout` can report
  failure while having done the unload, and `laterPrint*` so a job state that
  changed after the first query can be modelled.
- `README.md`: what the recheck does and what remains open.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| SVC-UNINSTALL-9 | tools/ghub-service.test.mjs | isolated: bootout fails after the job vanished → plist removed, exit 0 |
| SVC-UNINSTALL-10 | tools/ghub-service.test.mjs | isolated: bootout fails with the job still loaded → plist kept, non-zero |
| SVC-UNINSTALL-11 | tools/ghub-service.test.mjs | isolated: the second read is unreadable → plist kept, non-zero |

`SVC-UNINSTALL-9` fails on the unchanged script (exit 1 with "bootout failed")
and passes after the recheck; `SVC-UNINSTALL-10` passes both before and after and
guards the refusal the change must not weaken.

## Dependencies

The existing Node executable and bash; no new dependency, no bash 4 feature.
