# Design: dashboard-service-config-73

## Architecture

`render` in `tools/service/ghub-service.sh` already resolves every value before
anything is written and substitutes each placeholder by literal replacement.
Two optional values are added on the same path:

1. `resolve_work_db` reads `GHUB_WORK_DB`. Unset means absent. A set value must
   be an absolute path to a readable regular file; anything else is refused.
2. `resolve_token_file` first refuses a raw `GHUB_DASHBOARD_TOKEN` (installing
   it would put the secret in a 0644 plist and on `print`'s stdout), then checks
   `GHUB_DASHBOARD_TOKEN_FILE` with the *same node binary that will run the
   agent*, applying the rules `readTokenFile` in `tools/ghub-dashboard.mjs`
   already applies at start-up: regular file, no symlink, mode `0600` or
   stricter, non-empty, no internal whitespace. The token text is never printed,
   not even in a refusal.

The template carries one placeholder line per optional value
(`@WORK_DB_ENTRY@`, `@TOKEN_FILE_ENTRY@`). The awk renderer replaces a whole
line with the two-line plist fragment when the value is set and drops the line
entirely when it is not, so an unconfigured render is byte-identical to the
plist before this change. The values go through the same `xesc` as every other
string, so a path containing `&`, `<` or `>` is escaped once.

`render` still checks that every placeholder is present in the template and
that none survives substitution; the two new placeholders join both lists.

## Components

- `tools/service/ghub-service.sh`: `resolve_work_db`, `resolve_token_file`, the
  extended `render`, and the template's two new placeholders.
- `tools/service/com.anima.garden-hub-dashboard.plist.template`: the two
  optional fragment lines.
- `tools/ghub-service.test.mjs`: `SVC-CONFIG-1` through `SVC-CONFIG-7`.
- `README.md`, `INSTALL.md`: the deployed-service recipe, refused shapes and
  rollback.

## Data Model

No schema change. The plist gains at most two `EnvironmentVariables` entries.
The token is referenced by path, never stored.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| SVC-CONFIG-1 | tools/ghub-service.test.mjs | isolated: unset renders the previous plist |
| SVC-CONFIG-2 | tools/ghub-service.test.mjs | isolated: configured work database is installed |
| SVC-CONFIG-3 | tools/ghub-service.test.mjs | isolated: token file installed, token never in plist |
| SVC-CONFIG-4 | tools/ghub-service.test.mjs | isolated: path values are XML-escaped |
| SVC-CONFIG-5 | tools/ghub-service.test.mjs | isolated: each unusable value is refused, nothing on stdout |
| SVC-CONFIG-6 | tools/ghub-service.test.mjs | isolated: a symlinked token file is refused |
| SVC-CONFIG-7 | tools/ghub-service.test.mjs | isolated: a configured install writes the plist and bootstraps once |

The fixture keeps its own temporary HOME, dashboard stub and fake `launchctl`;
no test installs, unloads or contacts a real launchd job.

## Dependencies

The Node executable the agent runs and bash; no new dependency.

## Migration

An existing installation keeps working: with the variables unset, `install`
renders the same plist and the `--force` comparison is unchanged. To add the
work database or token, re-run `install --force` with them set.
