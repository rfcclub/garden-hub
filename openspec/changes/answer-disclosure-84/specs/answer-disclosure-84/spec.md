## ADDED Requirements

### Requirement: Host-derived answer capability

The transport host SHALL report answer capability from its configuration and
adapter, without asserting availability for an unconfigured host.

#### Scenario: Unsupported
- **WHEN** the host is unconfigured, has no adapter, the adapter lacks
  `answerQuestion` or `pendingQuestions`, or it does not declare
  `capabilities.methods['session-answer'] = true`
- **THEN** `answer` = `unsupported`

An absent declaration is not a claim: duck-typing a function beside a silent
adapter SHALL NOT produce `available`, and neither SHALL an explicit `false`.

#### Scenario: Disabled
- **WHEN** the host is configured, the adapter declares `session-answer = true`
  and has both `answerQuestion` and `pendingQuestions`, but `session-answer` is
  disabled
- **THEN** `answer` = `available-but-disabled`

#### Scenario: Enabled
- **WHEN** the host is configured, the adapter declares `session-answer = true`
  and has both `answerQuestion` and `pendingQuestions`, and `session-answer` is
  enabled
- **THEN** `answer` = `available`

### Requirement: Provenance on the capability read

The capability read SHALL report `source` alongside `answer`, using the same
vocabulary as every other transport read: `source` answers "was this read
available", `answer` answers "can this host act".

#### Scenario: Unreadable host
- **WHEN** the host is unconfigured or has no adapter
- **THEN** `source` = `unavailable`

#### Scenario: Readable host
- **WHEN** the host is configured with an adapter
- **THEN** `source` = `available`, whatever `answer` reports

### Requirement: Authenticated disclosure

The capabilities route SHALL use the existing transport read authentication and
origin checks. An unconfigured transport host SHALL return 503.

#### Scenario: Unauthorized read
- **WHEN** a configured host receives a read without the correct bearer token
- **THEN** the response status = 401

### Requirement: Session and dashboard disclosure

The session unsupported list SHALL contain `interrupt`, `changes` and
`terminal`, not `answer`. The dashboard SHALL state that answer capability is
not reported there and SHALL NOT receive a bearer token for this disclosure.

#### Scenario: Static list
- **WHEN** session capabilities are requested
- **THEN** unsupported ids = [`changes`, `interrupt`, `terminal`]
