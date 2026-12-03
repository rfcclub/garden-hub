## ADDED Requirements

### Requirement: Explicit classification
The queue SHALL include blocked work only when an explicit ownerActionable rule matches and its repository and issue are valid.

#### Scenario: Missing classification rule
- **WHEN** no ownerActionable rule is configured
- **THEN** the category status equals `rule-missing`, complete equals false, and items is empty.

#### Scenario: Allowlist casing
- **WHEN** a row's repository differs from a configured repository only in case and its reason matches a rule
- **THEN** the row appears with the configured repository label and only a validated issue or pull-request link.

### Requirement: Honest source status
The queue SHALL distinguish unavailable, stale, unknown and truncated results from complete observations.
The local staleness threshold defaults to 3,600 seconds and can be configured.

#### Scenario: Unavailable database
- **WHEN** the configured works database cannot be read
- **THEN** the category status equals `unavailable` and complete equals false.

#### Scenario: Old source
- **WHEN** the latest local work timestamp and the database and WAL file activity observed by the reader are older than the configured threshold
- **THEN** the category is not reported as `ok`, and complete equals false even if there are no matches.

#### Scenario: No synchronization proof
- **WHEN** the projection has no authoritative recent synchronization checkpoint
- **THEN** the category status is `unknown` or `stale` and complete equals false; recent file activity alone does not prove synchronization.

### Requirement: Truncate after matching and ordering
The queue SHALL apply its cap to matching items after triage ordering.
Unknown or future source-update times sort first, followed by valid source-update times oldest first; rowid breaks ties.

#### Scenario: Matching row after unrelated rows
- **WHEN** more than the cap of newer rows do not match and one older allowlisted row matches
- **THEN** the matching row is included.

#### Scenario: More matching rows than the cap
- **WHEN** matching rows exceed the cap
- **THEN** the first triage-ordered items are returned, truncated equals true, and complete equals false.

#### Scenario: Distinct rows sharing an issue
- **WHEN** two matching rows have the same issue and repository regardless of repository casing
- **THEN** each row remains independently visible with a distinct identifier.

### Requirement: Stable works pages
The works API SHALL retain keyset paging and SHALL signal when another page exists.

#### Scenario: Insert between pages
- **WHEN** a new row is inserted ahead of the first page before requesting the next cursor
- **THEN** the second page does not repeat a row merely because the new row was inserted.

#### Scenario: More than one hundred rows
- **WHEN** more than one hundred blocked rows are requested across pages
- **THEN** the response supplies a next cursor while more rows remain and the later rows are reachable.

### Requirement: Refresh without falsely resolving
The client SHALL refresh the queue at the declared interval and SHALL cancel its timer when unmounted.

#### Scenario: Changed source
- **WHEN** a refresh returns a changed list
- **THEN** the displayed list is replaced and source uncertainty remains visible.

#### Scenario: Unmount
- **WHEN** the dashboard is unloaded or unmounted
- **THEN** its scheduled queue refresh is cancelled.

#### Scenario: Nonresponsive source
- **WHEN** a queue request does not finish within ten seconds
- **THEN** the client reports unavailable or out-of-date data, retries, and ignores a late response from the expired request.

### Requirement: Safe output
The dashboard SHALL render only configured or neutral reason labels, allowlisted links, and text content.

#### Scenario: Unsafe stored content
- **WHEN** a stored reason or link is not explicitly approved by configuration
- **THEN** raw reason text and the unsafe URL do not appear in the response or rendered link.
