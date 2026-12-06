# Operational overview

## ADDED Requirements

### Requirement: Bounded observed work

The dashboard SHALL present bounded, explicitly scoped observations of work.

#### Scenario: Available configured work
- GIVEN a readable work database and an allowlist of repositories
- WHEN the Floor requests an overview
- THEN it shows recorded non-terminal work grouped by state, active repositories, and issue numbers in review states, with an observation time
- AND it describes stored states as observations, not live worker presence.

#### Scenario: Data outside scope or beyond the cap
- GIVEN work from configured and other repositories, including mixed-case names
- WHEN the overview is requested
- THEN only case-insensitive allowlist matches are returned and the cap applies after filtering; results exceeding the cap are labelled incomplete.

#### Scenario: No readable work source
- GIVEN an absent or unreadable work source
- WHEN the overview is requested
- THEN the UI says the source is unavailable and does not claim an empty lane.

#### Scenario: Work response across navigation
- GIVEN a work observation is in flight when Floor is left
- WHEN the response succeeds or fails and the visitor returns
- THEN the result or unavailable state is shown without starting a duplicate request or rendering the result while away.

### Requirement: Milestone progress

The dashboard SHALL present bounded milestone progress for an allowed repository.

#### Scenario: Available milestones
- GIVEN a selected allowed repository and a successful bounded GitHub response
- WHEN its milestones are displayed
- THEN each uses GitHub's open and closed item counts and the progress is closed / (open + closed); a zero total is shown as having no items.

#### Scenario: Unavailable or incomplete milestones
- GIVEN missing scope, an inaccessible repository, a malformed response or quota cooldown
- WHEN milestones are requested
- THEN the UI says unavailable; a capped or paginated result is incomplete.
- AND a forbidden repository never reaches GitHub.

#### Scenario: Milestone response across navigation
- GIVEN a milestone read is in flight when Floor is left or the page is hidden
- WHEN the response completes and the visitor returns
- THEN the cached result is shown without a duplicate request or rendering while hidden.

### Requirement: Existing read-only boundaries

The dashboard SHALL preserve its existing read-only and content safety boundaries.

#### Scenario: External content
- GIVEN hostile issue or milestone text
- WHEN the overview renders
- THEN it remains inert text and links are built only from configured scope.

#### Scenario: Existing dashboard
- GIVEN the owner queue, event feed, Project and Review views
- WHEN the overview is added
- THEN existing endpoints, pagination, security headers and GET-only policy remain in force.
