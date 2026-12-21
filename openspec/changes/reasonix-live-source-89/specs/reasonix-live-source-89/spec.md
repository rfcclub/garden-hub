## ADDED Requirements
### Requirement: Single-runtime Reasonix source
The source SHALL fetch status and inbox independently using a host-injected client and preserve partial observations.
#### Scenario: Independent reads
- WHEN inbox fails and status succeeds
- THEN retain the status observation and report incomplete coverage.
#### Scenario: Safe configuration
- WHEN unsafe configuration or timeout is supplied
- THEN reject it; the maximum timeout is 4000 ms.
#### Scenario: Schema failure
- WHEN endpoint schema is invalid
- THEN report incomplete coverage while retaining independent evidence.
#### Scenario: Bounded payloads
- WHEN inbox exceeds 1000 items and status exceeds 100 decisions
- THEN mark both reads incomplete before validating or mapping the excess.
#### Scenario: Partial projection
- WHEN a source read is partial
- THEN retain the row and mark the projection incomplete.
