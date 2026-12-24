# workspace-layouts

## ADDED Requirements

### Requirement: Owner approves a previewed layout
The dashboard SHALL save a layout only when the owner credential, a valid and granted proposal, and the digest of the previewed proposal are all present.

#### Scenario: approved as previewed
- WHEN the owner approves with the digest the preview returned
- THEN the next revision is saved for this workspace

#### Scenario: changed after preview
- WHEN the approved proposal differs from the previewed one
- THEN nothing is saved and the answer is `not-previewed`

#### Scenario: read-only deployment
- WHEN no dashboard token is configured
- THEN the saved layout can be read and every write is refused

### Requirement: Restore only an intact layout in its own workspace
The dashboard SHALL show a saved layout only when it belongs to the configured workspace, still validates, and every data source it names is still granted.

#### Scenario: restart
- WHEN the server restarts with the same store file and workspace
- THEN the approved revision is shown

#### Scenario: another workspace
- WHEN the server reads a different workspace
- THEN no layout is shown

#### Scenario: revoked grant
- WHEN the owner configuration no longer grants a source the layout reads
- THEN the layout is disabled with reason `revoked`

#### Scenario: invalid newest revision
- WHEN the newest saved revision no longer validates
- THEN the previous approved revision is shown

### Requirement: Safe client lifecycle
The page SHALL keep one layout read at a time, drop it on replacement, disable or view switch, ignore late answers, and never send an action on reload.

#### Scenario: feature off
- WHEN `workspaceLayouts` is not configured
- THEN the routes answer 404, the Layout nav stays hidden and built-in views work
