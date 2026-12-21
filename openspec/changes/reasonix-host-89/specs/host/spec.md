# Host
### Requirement: Local reader
#### Scenario: Explicit runtime
- WHEN the operator selects a local runtime
- THEN read both sources using independent credentials and retain partial evidence.
#### Scenario: Invalid configuration
- WHEN configuration is partial or conflicts with an injected reader
- THEN reject it before listening.
