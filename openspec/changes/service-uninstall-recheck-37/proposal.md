## Why

`uninstall` reads the job state once and then unloads a job it believed loaded.
If the job stops on its own in between, `launchctl bootout` fails with "no such
process" and the command reports a failure for an outcome that already happened,
keeping a plist whose job is gone.

## What Changes

- After a failed `bootout`, `uninstall` asks for the job state a second time and
  treats a confirmed absence as success: the plist is removed and the command
  reports `removed`.
- A job that is still loaded after the failed `bootout` keeps the plist and the
  command still fails, naming `bootout`.
- The second read goes through the existing `job_is_confirmed_absent` matcher,
  so status 113 with this label in this uid's gui domain remains the only
  accepted evidence of absence.

## Capabilities

### Modified Capabilities

- `service-uninstall-recheck-37`: a failed `bootout` is re-read instead of
  assumed to mean the job is still loaded.

## Impact

`tools/service/ghub-service.sh`, its test file, and the README. No plist content
change, no new dependency, no live installation. Item 5 of #37 remains open.
