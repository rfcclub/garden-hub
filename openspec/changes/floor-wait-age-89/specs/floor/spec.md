# Floor
### Requirement: Waiting age
#### Scenario: Heartbeat during wait
- WHEN an open wait predates the latest heartbeat
- THEN show elapsed time from the wait start to the snapshot and preserve the observation time. Invalid or future starts must not imply a duration.
