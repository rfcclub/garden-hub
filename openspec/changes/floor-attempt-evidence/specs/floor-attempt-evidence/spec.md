## ADDED Requirements

### Requirement: Current lane attempt evidence

#### Scenario: Available attempt evidence
- WHEN the workload endpoint reads a configured status view
- THEN it exposes current permitted attempt rows and running counts for each lane without historical attempts.

#### Scenario: Unavailable evidence
- WHEN the view is missing or the repository allowlist is empty
- THEN attempt counts are unknown and the legacy workload remains visible.

#### Scenario: Floor execution labels
- WHEN work orders have current attempt evidence
- THEN the Floor shows running counts separately from order totals, and distinguishes running, reserved, stale and unknown execution evidence.
