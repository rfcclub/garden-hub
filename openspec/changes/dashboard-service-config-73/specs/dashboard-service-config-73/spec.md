## ADDED Requirements

### Requirement: Installer accepts the work database and an access token

The launchd installer SHALL install `GHUB_WORK_DB` and `GHUB_DASHBOARD_TOKEN_FILE` into the agent's environment when the operator sets them, and SHALL leave both unset when they are not set, so the default deployment is unchanged.

#### Scenario: Unset configuration renders the previous plist
- **WHEN** `print` runs without `GHUB_WORK_DB` or `GHUB_DASHBOARD_TOKEN_FILE`
- **THEN** the plist contains no `GHUB_WORK_DB` key and no `GHUB_DASHBOARD_TOKEN_FILE` key, and every template placeholder is substituted

#### Scenario: Configured work database
- **WHEN** `GHUB_WORK_DB` names an absolute, readable regular file
- **THEN** the plist holds `<key>GHUB_WORK_DB</key>` with that path, and `GHUB_EVENTS_DIR` remains this checkout's `events/`

#### Scenario: Configured token file
- **WHEN** `GHUB_DASHBOARD_TOKEN_FILE` names a `0600` regular file holding a token
- **THEN** the plist holds `<key>GHUB_DASHBOARD_TOKEN_FILE</key>` with that path and does not contain the token value

#### Scenario: Path values are XML-escaped
- **WHEN** a configured path contains `&`, `<` or `>`
- **THEN** the plist string contains the escaped entity, decoded by a plist reader back to the original path

### Requirement: The token itself never enters the plist

`install` and `print` SHALL refuse a raw `GHUB_DASHBOARD_TOKEN` in the environment and SHALL never write the token value into the plist, which launchd installs mode 0644 and which `print` writes to stdout.

#### Scenario: Raw token in the environment
- **WHEN** `GHUB_DASHBOARD_TOKEN` is set when `print` runs
- **THEN** the command exits non-zero, writes nothing to stdout, and names `GHUB_DASHBOARD_TOKEN_FILE` in the refusal

#### Scenario: Installed plist has no secret
- **WHEN** the configured token file is installed
- **THEN** the installed plist does not contain the token value and has no `GHUB_DASHBOARD_TOKEN` key

### Requirement: A configured path is used or refused, never defaulted

The installer SHALL fail closed before writing anything when a configured path is unusable, rather than substituting a default or a partial value. Refusals SHALL name the offending variable and SHALL not echo a secret.

#### Scenario: Unusable work database
- **WHEN** `GHUB_WORK_DB` is relative, missing, a directory, or unreadable
- **THEN** `print` and `install` exit non-zero, write nothing to stdout, and no plist is created

#### Scenario: Unusable token file
- **WHEN** `GHUB_DASHBOARD_TOKEN_FILE` is relative, missing, a directory, a symbolic link, readable by group or others, empty, or contains internal whitespace
- **THEN** `print` and `install` exit non-zero, write nothing to stdout, and the refusal does not contain the token text

#### Scenario: Configured install proceeds
- **WHEN** both values are valid
- **THEN** `install` writes the plist with the values and calls `launchctl bootstrap` exactly once
