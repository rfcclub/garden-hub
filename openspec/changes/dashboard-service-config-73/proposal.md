# Proposal: dashboard-service-config-73

Issue: rfcclub/garden-hub#73, slice 1 (deploy the dashboard as a service).

## Why

The launchd installer renders a plist that configures only the event log and
port. `GHUB_WORK_DB` and the access token stay unset, so a deployed dashboard
reports `/api/works` and the owner queue as `unavailable` and no authenticated
route works. The operator has to hand-edit the installed plist, which `install`
refuses to replace without `--force` — so the deployed service cannot stand in
for the hand-run foreground process.

## What Changes

- `print` and `install` accept `GHUB_WORK_DB` and `GHUB_DASHBOARD_TOKEN_FILE`
  from the calling environment and install them into the plist.
- A configured value is used or refused, never replaced by a default: relative,
  missing, non-regular, unreadable work databases and symlinked, world-readable,
  empty or whitespace-bearing token files are refused before anything is written.
- The token itself never enters the plist (installed mode 0644 and written to
  stdout by `print`); the plist names a `0600` token file the dashboard reads at
  start-up. A raw `GHUB_DASHBOARD_TOKEN` is refused with a pointer to the file.
- Unset variables leave the plist byte-identical to the previous behaviour.
- The work database and token file are validated with the same Node binary that
  will run the agent, so the checks match the dashboard's own rules.
- README documents the deployed-service recipe, the refused shapes and the
  rollback; INSTALL.md no longer says the installer cannot add a token.

## Capabilities

### New Capabilities
- `dashboard-service-config-73`: the installer installs the work database and a
  token file that it validated, and never installs the token itself.

### Modified Capabilities
- None: the dashboard's own configuration and routes are unchanged.

## Impact

`tools/service/ghub-service.sh`, `tools/service/com.anima.garden-hub-dashboard.plist.template`,
`tools/ghub-service.test.mjs`, `README.md`, `INSTALL.md`, and this record.
Read-only mode stays the default and this slice adds no write action. No new
dependency, no live installation.
