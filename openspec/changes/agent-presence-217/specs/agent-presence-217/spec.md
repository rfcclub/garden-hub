## ADDED Requirements

### Requirement: Registry presence is independent of activity

#### Scenario: Presence without activity
- WHEN a configured local socket supplies online and offline registrations
- THEN read only GET /list, preserve registrations, show online reachability with unknown activity unless explicitly supplied, and leave absent heartbeat timestamps unknown.

#### Scenario: Unavailable registry
- WHEN a socket cannot be read or returns malformed entries
- THEN report incomplete coverage while retaining other sources, without exposing socket details.

#### Scenario: Authenticated presence API
- WHEN an authenticated dashboard reads an operator-configured registry socket
- THEN preserve the existing authentication boundary.

#### Scenario: Independent display
- WHEN the Colony view receives presence and activity evidence
- THEN visibly label reachability independently of activity.

#### Scenario: Conflicting presence
- WHEN the runtime and the live mesh registry disagree on reachability for the same registration
- THEN prefer mesh reachability and do not infer current activity from conflicting evidence.

#### Scenario: Matching registration identity
- WHEN the same registration has an explicit session in one source and no session in another
- THEN merge by registration id before grouping session history.

#### Scenario: Bounded response
- WHEN the response exceeds the agent limit
- THEN retain online registrations first and report truncation.
