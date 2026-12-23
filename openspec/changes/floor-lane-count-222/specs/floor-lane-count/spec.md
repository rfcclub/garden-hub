## ADDED Requirements

### Requirement: Lane count scope

#### Scenario: Open verified orders
- WHEN a closed order retains an active attempt and an open order has withheld repository identity
- THEN the lane counts only open verified running orders and discloses withheld coverage, while waiting orders are labeled waiting.
