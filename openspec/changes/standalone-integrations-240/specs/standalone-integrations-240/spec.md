## ADDED Requirements

### Requirement: Optional integrations
The dashboard SHALL serve GitHub project data independently of companion tools.

#### Scenario: Custom and disabled approval labels
- WHEN approval labels are configured
- THEN the issue projection uses those labels, with existing labels as defaults.
- WHEN approval integration is disabled
- THEN approval evidence is absent and approval panels are hidden.

#### Scenario: Configured intent path
- WHEN a repository-relative intent path is configured
- THEN only a unique changed matching file at the selected head is read.
- WHEN intent context is disabled
- THEN no intent file lookup is attempted.

#### Scenario: Configured HTTPS intent transport
- WHEN the configured intent path matches a changed file
- THEN the fixed-origin HTTPS transport accepts that path at the selected head.

#### Scenario: Missing lane source
- WHEN no work database path is configured
- THEN lane panels are hidden while repository and independent agent status remain accessible.
