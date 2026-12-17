# Intent: Deploy the dashboard as a configured service (slice 1 of #73)

## Raw Request

Issue rfcclub/garden-hub#73, slice 1: "Deploy the dashboard as a service from a
clean checkout, with the event log and work database configured. The installer
should accept the work database path and the access token instead of leaving
them unset."

## Problem

`tools/service/ghub-service.sh install` renders a launchd plist that sets
`GHUB_EVENTS_DIR` and the port but leaves `GHUB_WORK_DB` and the access token
unset. A deployed dashboard therefore reports `/api/works` and the owner queue
as `unavailable`, and no authenticated route works, so the service cannot stand
in for the foreground process the operator runs by hand. An operator who needs
those surfaces has to edit the installed plist, which `install` refuses to
replace without `--force`.

## Desired Outcome

`install` and `print` accept the work database path and an access-token file
from the operator's environment and install them into the plist, or refuse a
value they cannot safely install. The token never enters the plist. Unset, the
plist is exactly what it was before.

## Users / Actors

- The owner/operator deploying the dashboard on macOS.
- The dashboard process the agent starts.

## Current Context

The transport host, the authenticated session cookie and the remote allowlist
(#74) already read `GHUB_DASHBOARD_TOKEN_FILE` and `GHUB_WORK_DB`. The installer
does not pass them. `readTokenFile` in `tools/ghub-dashboard.mjs` already
enforces the token file's shape at start-up.

## Proposed Direction

Resolve both values in the installer with the same rules the dashboard applies
at start-up, render one optional plist fragment per value, and leak neither a
token nor a secret-bearing message.

## Scope

- `tools/service/ghub-service.sh`, its plist template and test file.
- `README.md` and `INSTALL.md` deployment and rollback text.

## Non-Goals

- Remote access, chat, decisions or notifications (slices 2-7 of #73).
- Linux supervisord units; the launchd installer stays macOS only.
- Any live launchd operation or secret handling outside the plist.

## Constraints

- Installer tests keep their temporary HOME and fake `launchctl`; no real
  launchd operation.
- Node built-ins and bash 3.2 only; no new dependency.
- An unset value must render exactly the previous plist.

## Success Criteria

- `print`/`install` with `GHUB_WORK_DB` and `GHUB_DASHBOARD_TOKEN_FILE` set
  render both into the plist, escaped like every other value.
- The token never appears in the plist, stdout or stderr.
- A relative, missing, non-regular or unreadable work database, or a token file
  that is a link, not a regular file, group/other-readable, empty or containing
  whitespace, makes `print`/`install` exit non-zero with nothing on stdout.
- Without the variables, the rendered plist is byte-identical to before.

## Risks

- A configured token file moved after installation makes the agent fail to
  start; the README rollback says to re-run `install --force` without it.

## Ambiguities

### Blocking

- None.

### Non-Blocking

- `GHUB_DASHBOARD_CONFIG` is not installed by this slice.

## Assumptions

- The operator places the token in a `0600` file before installing.
