# Spec: session-workbench-94

Issue: #94. The five surfaces #47 named and no issue delivered.

Each requirement states what the surface does in this build, or that it was
re-scoped with a reason. The disclosure on both surfaces (`unsupportedCapabilities()`
and the dashboard footnote) must match this document when it lands.

## ADDED Requirements

### Requirement: Start work

The transport host SHALL admit a `session-start` command type that delegates to
the adapter's `session/new` request, and SHALL refuse it honestly when no peer is
wired. The refusal is a `503` that names the missing component (`No transport
peer configured`), the same fail-closed answer every command type gives (#86);
no receipt is recorded because nothing was attempted.

#### Scenario: SWB-1 start is refused honestly without a peer
- **WHEN** `session-start` is enabled and executed with no transport adapter wired
- **THEN** the command fails closed with a `TransportHostError` of status 503 and message `No transport peer configured`, not a receipt

#### Scenario: SWB-2 start delegates to the adapter
- **WHEN** an adapter is wired and `session-start` executes with params
- **THEN** the adapter receives `session/new` with those params and the receipt records its result

### Requirement: Interrupt and resume

Interrupt SHALL record that a cancellation was requested, never that it happened.
Resume SHALL exist as a `session-resume` command that delegates to the adapter's
`session/load`, and a resume the harness cannot honour MUST be reported unknown,
never as resumed.

#### Scenario: SWB-3 interrupt records a request, not an outcome
- **WHEN** `session-cancel` executes against a wired adapter
- **THEN** the receipt outcome is `{ requested: true }` (never `cancelled: true`), because the confirmation is the prompt turn's own stopReason

#### Scenario: SWB-4 resume the harness cannot honour is unknown
- **WHEN** `session-resume` executes and the adapter cannot load the session
- **THEN** the receipt outcome status is `unknown` with reason `not-found`, never a resumed session

#### Scenario: SWB-5 resume with no session id is refused before the adapter
- **WHEN** `session-resume` executes with an empty or missing `sessionId`
- **THEN** the request is refused with 400 and the adapter is not called

### Requirement: Changes view

A changes view SHALL read one session workspace with git and carry provenance and
truncation state. An unreadable diff MUST never be rendered as an empty one.

#### Scenario: SWB-6 a changed workspace reports status, path and counts
- **WHEN** the configured workspace has modified and untracked files
- **THEN** the page reports `source: "available"` with each file's status, path and line counts

#### Scenario: SWB-7 an unreadable workspace is unavailable, not empty
- **WHEN** git cannot read the configured workspace
- **THEN** the page reports `source: "unavailable"` with a stated `reason` and never an empty-but-available list

#### Scenario: SWB-8 a bounded read reports what it withheld
- **WHEN** the workspace has more changed files than the cap
- **THEN** `truncated` is true and `dropped.total` is the exact count withheld

#### Scenario: SWB-9 the request cannot choose a directory to read
- **WHEN** a changes request carries a `workspace` query parameter
- **THEN** it is ignored: the workspace comes from the operator's configuration

### Requirement: Terminal attach

Terminal attach SHALL be re-scoped rather than delivered, with a stated reason in
the disclosure: no pty or scrollback reader exists, and the ACP adapter never
reads a harness's terminal screen.

#### Scenario: SWB-10 terminal attach is the only unsupported surface
- **WHEN** the session projection reports unsupported capabilities
- **THEN** `terminal` is present with a stated `detail` and every other named surface has moved to its owning route

### Requirement: Deterministic policy layer

A policy layer SHALL refuse a fixed, documented list of destructive commands
before an adapter sees the command, and SHALL state its scope: only the commands
the host actually controls.

#### Scenario: SWB-11 a documented destructive command is refused
- **WHEN** a command's `label` or `command` matches a documented rule
- **THEN** the host refuses it with 422 naming the rule id and its prose label, never the pattern

#### Scenario: SWB-12 an ordinary instruction is not refused
- **WHEN** a command's fields match none of the documented rules
- **THEN** the host admits it

#### Scenario: SWB-13 the scope is the two fields the host forwards
- **WHEN** a destructive-looking string appears somewhere the host does not forward
- **THEN** it is not inspected, because it is not a command this layer controls

### Requirement: Disclosure matches reality

The session projection's unsupported list and the dashboard footnote SHALL match
where each surface actually lives. Host-derived surfaces are reported by the
authenticated transport host, not by the session projection.

#### Scenario: SWB-14 host-derived surfaces follow configuration
- **WHEN** the transport host reports capabilities
- **THEN** `start`, `resume`, `interrupt`, `policy` and `answer` are each `unsupported`, `available-but-disabled` or `available` from host configuration, and `changes`/`terminal` are not in that report at all
