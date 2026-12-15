# Intent: service-uninstall-recheck-37

## Raw Request

Item 4 of issue #37 (follow-up to the launchd service PR #15): a time-of-check
gap between `launchctl print` and the removal in `uninstall`.

## Problem

`uninstall` read the job state once, then unloaded a job it believed loaded. The
job state can change between those two calls: the job may stop on its own (a
crash loop that ends, an operator using `launchctl` directly, a logout). When it
does, `launchctl bootout` fails with "no such process" — status 3 — for a state
the operator already asked for. The command then reported a failure and kept the
plist, even though the job was gone and the only remaining work was removing the
file.

This is the residual of item 4 that is actionable without a real login session.
It is not the whole item: the launchd job can still change between any read and
the later removal, and no amount of re-reading closes that window. What it does
close is reporting a failure for an outcome that has already happened.

## Desired Outcome

- A `bootout` that fails because the job had already gone is treated as the
  absence it is: the plist is removed and the command succeeds.
- A `bootout` that fails while the job is still loaded still keeps the plist and
  fails closed, naming `bootout`.
- The remaining window is stated in the README rather than implied to be closed.

## Users / Actors

- The operator who removes the dashboard agent on a macOS host.
- Future maintainers who must not reopen the same defect.

## Current Context

Items 1, 2 and 3 of #37 landed in `main` at `0f4e34d` (#51). Item 5 (a real
install/uninstall round trip on a real login session) stays open: this host
cannot bootstrap any job at all — `launchctl bootstrap` fails with
`Bootstrap failed: 5: Input/output error` even for a minimal probe plist — so a
round trip cannot be run or recorded here. Claiming one that was never run would
be worse than leaving the item open.

## Scope

- `tools/service/ghub-service.sh`, `tools/ghub-service.test.mjs`, `README.md`,
  and this change directory.

## Non-Goals

- Item 5 of #37.
- Making the read-then-act sequence atomic against an unrelated `launchctl`
  user: the lock is advisory and serialises this script only.
- Changing the plist contents, the port behaviour, the `--force` contract, or
  the absence matcher added for item 3.

## Constraints

- `/bin/bash` 3.2 must still run the script.
- No new dependency.
- The second read must use the same `job_is_confirmed_absent` matcher as every
  other absence decision, so item 3's guarantees are not weakened.

## Success Criteria

- A `bootout` that fails while the job has gone removes the plist and reports
  `removed`.
- A `bootout` that fails while the job remains keeps the plist unchanged and
  fails, saying `bootout`.
- Any other `bootout` failure keeps the plist and fails, unchanged from before.
- The focused service tests and `npm test` pass for every file this change
  touches.

## Risks

- A second read costs one extra `launchctl print` on the failure path only.
  - Mitigation: it runs only after a failed `bootout`, never on the success path,
    so the ordinary uninstall is unchanged.
- A confirmation from the second read is still a point-in-time answer.
  - Mitigation: the README states that the window is narrowed, not closed.
