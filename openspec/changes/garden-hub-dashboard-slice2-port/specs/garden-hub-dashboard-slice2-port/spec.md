## ADDED Requirements

### Requirement: Configured GitHub scope
The server SHALL accept GitHub reads only for an explicit valid repository
allowlist and SHALL not invoke a shell.

#### Scenario: Empty repository scope
- **WHEN** the dashboard starts without a configured repository
- **THEN** existing views start normally and GitHub scope reports empty or unavailable without running GitHub.

#### Scenario: Non-allowlisted repository
- **WHEN** a Project or Review request names an invalid or non-allowlisted repository
- **THEN** the server returns 400 or 403 and does not invoke the GitHub runner.

#### Scenario: Forbidden request
- **WHEN** a request uses a non-GET method or an untrusted Host or Origin
- **THEN** the server returns 405 or 403 before invoking the GitHub runner.

### Requirement: Redirect-safe GitHub transport
The server SHALL make only GET requests to the canonical GitHub API host for
validated, configured repositories and SHALL not follow HTTP redirects.

#### Scenario: Redirect from a configured repository
- **WHEN** any Project or Review request receives an HTTP 3xx response, including a redirect to the same repository, a different repository or another host
- **THEN** the affected data is unavailable or incomplete and no request is sent to the redirect destination.

#### Scenario: GitHub token supplied by the operator
- **WHEN** `GH_TOKEN` or `GITHUB_TOKEN` is supplied to the dashboard process
- **THEN** the selected token is used only for requests to the canonical API host and is never included in a URL, response, or diagnostic.

#### Scenario: GitHub rejects the supplied token
- **WHEN** GitHub rejects a request using the supplied token as unauthorized
- **THEN** the affected data is unavailable and the request is not retried without the token.

#### Scenario: No supplied GitHub token
- **WHEN** neither token is supplied
- **THEN** the server may read public data without authentication and reports private or rate-limited data unavailable or stale; it does not read the gh credential store or invoke an authentication command. Public reads share an IP quota.

#### Scenario: GitHub rate-limit response
- **WHEN** a GitHub GET returns 429, or 403 with `x-ratelimit-remaining: 0` or a `retry-after` header
- **THEN** the affected data is unavailable or stale and new GETs from all clients of that server process are refused during a bounded cooldown. Repeated limits increase the fallback wait from one minute to at most one hour; a server deadline is honored up to a documented 24-hour maximum. The counter resets after a successful complete GET. No automatic retry occurs.

#### Scenario: Non-rate-limit failures
- **WHEN** a GitHub GET returns a permission-related 403 without either rate-limit indicator, a 404, or a 5xx response
- **THEN** the affected data is unavailable or stale, but that failure alone does not start a process-wide rate-limit cooldown.

#### Scenario: Quota reserve is reached
- **WHEN** a complete successful GitHub response reports at most six requests remaining and a reset time
- **THEN** the response may be used, but further GETs from that server process are deferred until the reset, subject to the documented bounded deadline policy. A Review already in progress marks the deferred parts incomplete; if even the selected PR identity cannot be established, it reports unavailable. Missing or invalid quota headers are not presented as proof of a remaining allowance.

#### Scenario: Abnormal or repeated rate-limit deadlines
- **WHEN** rate-limit headers contain an expired, malformed, extremely large or non-finite deadline, or limits repeat
- **THEN** arithmetic remains finite, the process cannot enter a permanent or immediate-retry cooldown, and the result observes the documented minimum and maximum waits. A successful complete GET resets the repeated-limit counter.

#### Scenario: GitHub refresh cadence
- **WHEN** a Project or Review view stays open without user interaction
- **THEN** that selection refreshes at most once every ten minutes by default, whether a token is configured or not. Manual refresh is available no more often than once per minute for the same selection. Unauthenticated GitHub quota is shared with other processes on the IP, so public access remains best-effort.

#### Scenario: Client waits for a GitHub projection
- **WHEN** a browser request for Project or Review takes longer than 70 seconds or the local server stops responding
- **THEN** the client abandons that request, clears its in-flight state, and displays unavailable or the previous data as stale; a late response cannot replace the current selection.

#### Scenario: GitHub projections are saturated
- **WHEN** four Project or Review projections are already in flight
- **THEN** an additional projection reports unavailable without starting another GitHub request.

#### Scenario: Untrusted TLS certificate
- **WHEN** the canonical API certificate cannot be verified, including when a process environment attempts to disable default verification
- **THEN** the request fails closed and the response reports unavailable without exposing sensitive details.

#### Scenario: Unsupported response encoding
- **WHEN** GitHub sends a compressed or otherwise unsupported Content-Encoding despite the identity request
- **THEN** the affected data is unavailable or incomplete before the body is parsed.

#### Scenario: Required GitHub request headers
- **WHEN** the server requests an allowlisted GitHub endpoint
- **THEN** it sends a stable application User-Agent without private data and an Accept header appropriate to JSON or diff.

#### Scenario: GitHub list has a Link header
- **WHEN** the Project listing, review listing or changed-file listing includes a Link header, including a malformed or previous-page-only header
- **THEN** no follow-up page is fetched; Project is partial for both its issue and pull-request projections, review results are partial, and an intent cannot be claimed from that changed-file listing.

#### Scenario: Unsolicited partial or prematurely closed response
- **WHEN** a response has a status other than 200, includes Content-Range, aborts, or closes before a complete response ends
- **THEN** the affected data is unavailable or incomplete, even if its prefix is valid JSON or a recognizable diff.

#### Scenario: GitHub request exceeds its absolute deadline
- **WHEN** any combination of DNS, connection, TLS, response headers and body streaming exceeds the request deadline
- **THEN** the request is destroyed, resources are released and the affected data is unavailable; received bytes do not reset the deadline and a late callback cannot replace the result.

### Requirement: Bounded current Project
The server SHALL project current issue and pull-request data using bounded
execution, result counts and byte limits.

#### Scenario: Project load succeeds
- **WHEN** a configured repository returns issue and pull-request rows
- **THEN** the HTTP response identifies the repository and refresh time and includes bounded projected issues and pull requests.

#### Scenario: Project fetch fails
- **WHEN** a GitHub command fails, times out or yields invalid output
- **THEN** the response or screen reports unavailable or stale without exposing command stderr, credentials or local paths.

#### Scenario: Project result exceeds a bound
- **WHEN** more rows or bytes exist than the allowed result limit
- **THEN** the response or screen discloses partial or unavailable data rather than calling it complete.

### Requirement: Review provenance and completeness
The Review projection SHALL identify the selected pull request and commit
provenance, report the availability of reviewable intent context, and SHALL
not claim that a displayed diff is a review.

#### Scenario: Intent context available
- **WHEN** one supported intent source is unambiguously identified in the PR and can be read within bounds at the selected head
- **THEN** Review exposes the intent context with its source path and selected head and identifies any truncation.

#### Scenario: Intent context unavailable
- **WHEN** an intent source cannot be identified unambiguously or cannot be read at the selected head
- **THEN** Review marks intent context unavailable and does not present the PR description as a proven intent.

#### Scenario: Changed-file listing reaches its bound
- **WHEN** the changed-file listing is requested with `per_page=100` and has a Link header or contains 100 or more rows
- **THEN** Review marks intent context unavailable because the listing cannot prove that the source is unique.

#### Scenario: Review matches head
- **WHEN** reviews contain commit identities
- **THEN** the response identifies each review's commit and whether it matches the PR head or is unknown.

#### Scenario: Diff unavailable or changed head
- **WHEN** the diff is unavailable, exceeds its limit, or the head changes during retrieval
- **THEN** Review says it is incomplete and does not claim complete review context.

### Requirement: Honest restored interface
The dashboard SHALL preserve the selected layout while rendering untrusted
content safely and reporting data state accurately.

#### Scenario: Remote hostile text
- **WHEN** remote issue, pull-request, review or diff text contains HTML or script-like content
- **THEN** it appears only as inert text and does not execute.

#### Scenario: Failed refresh with earlier data
- **WHEN** a refresh fails after a successful load
- **THEN** the view marks retained data stale and reports the failure.

#### Scenario: Snapshot disclosure
- **WHEN** Meeting or Shift is displayed
- **THEN** it is visibly labeled Prototype snapshot and no simulated action claims a live write.

#### Scenario: Selection changes while requests are in flight
- **WHEN** a response returns after its repository or pull-request selection changed
- **THEN** it does not replace the current selection's view.

### Requirement: Current dashboard compatibility
The change SHALL preserve the current needs-the-owner queue, events and works
views, paging and security.

#### Scenario: Existing owner queue
- **WHEN** the dashboard refreshes the needs-the-owner queue
- **THEN** it preserves the existing rule-based status, safe links, refresh and
  timeout behavior, and does not silently present stale or incomplete data as
  a complete empty queue.

#### Scenario: Existing pages and API
- **WHEN** a client loads events or blocked work using valid current cursors
- **THEN** the existing response shape and keyset pagination remain usable.

#### Scenario: Existing security
- **WHEN** the server serves current or new routes
- **THEN** it retains loopback Host and Origin validation, GET-only behavior,
  no-store and the current content security policy.

#### Scenario: Screenshot evidence
- **WHEN** the port is presented for implementation review
- **THEN** separately captured isolated-browser screenshots show both running
  views against permitted data and do not treat archive screenshots as port evidence.
