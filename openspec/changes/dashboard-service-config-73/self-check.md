# Self-Check

## Claims
- `tools/service/ghub-service.sh` `print` and `install` now accept `GHUB_WORK_DB` and
  `GHUB_DASHBOARD_TOKEN_FILE` from the calling environment and render them into the
  launchd plist as `EnvironmentVariables` entries, so a deployed dashboard can read the
  work database and authenticate instead of reporting those surfaces unavailable.
- A configured value is used or refused, never replaced by a default: a relative, missing,
  non-regular or unreadable work database, and a token file that is relative, missing, a
  directory, a symlink, group/other-readable, empty or whitespace-bearing is refused before
  anything is written, with nothing on stdout and no secret echoed.
- The token itself never enters the plist (launchd installs it 0644 and `print` writes it
  to stdout). A raw `GHUB_DASHBOARD_TOKEN` is refused with a pointer to the token file; the
  plist names the `0600` file path only.
- Unset variables leave the plist byte-identical to the previous renderer's output.
- README documents the deployed-service recipe, refused shapes, no-secret rule and rollback;
  INSTALL.md no longer says the installer cannot add a token.

## Evidence
```json
[
  { "type": "command", "command": "node --test --test-name-pattern=SVC-CONFIG tools/ghub-service.test.mjs", "exit_code": 0, "output": "16 pass 0 fail" },
  { "type": "command", "command": "node --test tools/ghub-service.test.mjs", "exit_code": 0, "output": "103 pass 0 fail (87 before this change)" },
  { "type": "command", "command": "bash -n tools/service/ghub-service.sh", "exit_code": 0, "output": "no syntax error" },
  { "type": "command", "command": "plutil -lint <rendered configured plist>", "exit_code": 0, "output": "OK; EnvironmentVariables holds GHUB_WORK_DB and GHUB_DASHBOARD_TOKEN_FILE, no token value" },
  { "type": "command", "command": "diff <HEAD render> <new render, variables unset>", "exit_code": 0, "output": "identical" },
  { "type": "command", "command": "diff <(npm test failing titles at HEAD) <(npm test failing titles at stashed base)", "exit_code": 0, "output": "identical: 125 failing lines at HEAD and at base, so no failure is caused by this change; HEAD passes 480, base passes 464, and this change adds 16 passing SVC-CONFIG cases" }
]
```

## Known Limitations
- Vitest and jsdom are absent in this environment and cannot be fetched (no network), so
  `npm run test:orca`, `npm run test:wake` and the browser walkthrough were not run here.
- Orca `verify` runs but reports 0/9 in degraded mode for the same missing-Vitest reason;
  `gate-plan` refuses because the intent has no approval record; `gate-code` was not reached.
- No live `launchctl install`/`uninstall` round trip: every installer test uses a temporary
  HOME and a fake `launchctl`, and no real launchd job is contacted.
- Linux is still supervised by the operator; the launchd installer stays macOS only.

## Unresolved Assumptions
- The operator creates the `0600` token file before running `install`; the recipe documents
  this. A token file moved after installation makes the agent fail to start until `install
  --force` is re-run, which the rollback text covers.
