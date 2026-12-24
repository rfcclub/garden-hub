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

#### Scenario: CLI agents report themselves
- WHEN a configured CLI registration has written an event with its own instance id
- THEN its card shows the newest report's state and activity with the report age, a report older than two hours reads "No report for" instead, an agent without any report reads "Activity unknown", a self report is never labelled as verified running work, and events of a same-named runtime agent are not used.

#### Scenario: Heartbeat activity from the mesh
- WHEN a registration's mesh list entry carries activity
- THEN fresh activity is shown ahead of a written report, a malformed entry is ignored, stale activity reads "No report for" unless a fresh written report exists, and no activity is labelled as verified running work.

#### Scenario: A card at work moves
- WHEN a CLI or remote card is reported working or has verified running work
- THEN it shows a spinner, a sweeping bar and a breathing border, and the motion switch stops all three while the card stays marked.

#### Scenario: A lane names its provider
- WHEN the work lane's log has a session line for a held order
- THEN that lane card shows the provider name under its content, a card without one shows nothing, and only the order id, provider and model are read from the log.

#### Scenario: Leaving the dashboard keeps the view
- WHEN the owner opens a link that leaves the dashboard, such as an approval request
- THEN it opens in a new tab and the dashboard keeps its state; a link to a place on the same page stays in the tab.

#### Scenario: Compact and full views
- WHEN the owner switches the view button
- THEN the floor changes between the compact layout (the default) and the full one, the choice is remembered on that device, and narrow screens stay usable in both.

#### Scenario: The whole lane card opens its pull request
- WHEN the owner clicks anywhere on a worklane or queue card that has a pull request or issue link
- THEN it opens in a new tab.

#### Scenario: Worklane size follows the lane
- WHEN the work lane reports its slot layout
- THEN the worklane draws one square per slot; when the layout is unknown it draws eight.
