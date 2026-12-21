## ADDED Requirements
### Requirement: Adapter coverage
The projection SHALL preserve failed and unknown adapter reads.
#### Scenario: Partial read
- WHEN an adapter returns read false with valid records
- THEN keep the rows and mark the page incomplete.
