## ADDED Requirements
### Requirement: Adapter coverage
The projection SHALL preserve failed and unknown adapter reads.
#### Scenario: Partial read
- WHEN an adapter returns read false with valid records
- THEN keep the rows and mark the page incomplete.
#### Scenario: Wrapped partial read
- WHEN an event-log or Antigravity reader reports incomplete coverage
- THEN retain valid rows and preserve failed or unknown coverage.
