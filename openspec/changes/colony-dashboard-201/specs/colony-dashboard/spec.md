## ADDED Requirements

### Requirement: Colony operations floor

#### Scenario: Navigation and missing data
- WHEN the default dashboard loads
- THEN the Colony floor shows its operational sections, labels missing evidence unknown, and Track progress remains separately accessible.

#### Scenario: Current execution
- WHEN work orders include verified, reserved, stale, and closed attempts
- THEN only current open active running attempts appear as verified work; cards retain identity across updates.

#### Scenario: Repository coverage
- WHEN repository data is partial or unavailable
- THEN repository counts are explicitly partial or unknown and no fictional work or agents appear.

#### Scenario: Conflicting attempt
- WHEN the attempt holder conflicts with the work order
- THEN execution is unknown and registry presence alone does not imply active or idle work.
