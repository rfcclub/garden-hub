## ADDED Requirements

### Requirement: Honest rate-limit and authentication failure reporting
The server and UI SHALL distinguish GitHub rate limits and authentication failures from generic unavailable states without disclosing credentials, headers, URLs, or upstream error bodies.

#### Scenario: Rate limit reported on GitHub endpoints and UI
- **WHEN** GitHub returns 429, a rate-limit 403, or the server cooldown is active
- **THEN** `/api/github/project`, `/api/github/review`, and `/api/github/milestones` respond with 503 and `reason: "rate-limited"`, partial Reviews include `"rate-limited"` in `incompleteReasons`, and the UI informs the user that GitHub rate limiting is active while retaining any stale cached data.

#### Scenario: Authentication failure reported on GitHub endpoints and UI
- **WHEN** GitHub rejects credentials with 401
- **THEN** `/api/github/project`, `/api/github/review`, and `/api/github/milestones` respond with 503 and `reason: "auth-failed"`, partial Reviews include `"auth-failed"` in `incompleteReasons`, and the UI informs the user that GitHub authentication failed without leaking token values or retrying unauthenticated.

### Requirement: Complete Review truncation, partial-history, and timestamp cues
The Review screen SHALL render per-review timestamps and inline warnings when the PR title, description, or review history is truncated, missing, or partial.

#### Scenario: Partial or truncated Review metadata
- **WHEN** a Review payload reports `titleTruncated`, `bodyMissing`, `bodyTruncated`, `reviewsPartial`, or review `submittedAt` timestamps
- **THEN** the Review view displays inline warnings for each affected section and displays each review's formatted timestamp or `time unknown`.

### Requirement: Empty repository refresh control and lifecycle cleanup
The dashboard SHALL disable GitHub refresh buttons when the configured repository list is empty and clear Project/Review refresh timers on `pagehide`.

#### Scenario: Empty allowlist disables refresh controls
- **WHEN** `/api/github/repos` succeeds with an empty `repositories` array
- **THEN** `#githubProjectRefresh` and `#overview-milestone-refresh` are disabled, whereas a failed `/api/github/repos` load leaves them enabled for retry.

### Requirement: Real-browser Project and Review verification
An automated headless browser check SHALL verify Floor-to-Project navigation, repository switching, Project-to-Review navigation, inert rendering of hostile strings, state updates, and responsive desktop/mobile layout against a real loopback dashboard server.
