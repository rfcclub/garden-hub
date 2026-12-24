## ADDED Requirements

### Requirement: Artboard composition

#### Scenario: Linked and animated repository visualization
- WHEN configured repositories and a verified running order are observed
- THEN repository names link to their GitHub repository and the repository has a distinct orbit with the confirmed agent identity.

#### Scenario: Work and review layout
- WHEN multiple active review assignments share an assignee
- THEN one reviewer group displays every assigned order, and CLI observations are contained within the Worklane panel.

#### Scenario: Compact review queue and independent refresh
- WHEN review assignments change or sources are independently refreshed
- THEN a maximum of six queued PR references are shown with a total and a "+N more" count, reviewer identity moves between waiting and assigned groups, and work, CLI and GitHub sources refresh independently at 5, 10 and 60 seconds respectively.

#### Scenario: Compact work queue and worker roster
- WHEN the work lane has queued or assigned orders and an observed worker roster
- THEN the queue displays a maximum of six numbered issue or PR references with a "+N more" count, configured workers without visible claims are grouped separately from assignments, and a worker retains its identity when moving groups.
