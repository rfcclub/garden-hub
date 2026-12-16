## ADDED Requirements

### Requirement: Permission-request receipt is disclosed separately from answering

The transport host SHALL report whether the configured adapter can receive
agent-initiated permission requests independently of whether it can answer
questions.

#### Scenario: Answer-only peer

- **WHEN** the host is configured, the adapter has `answerQuestion`, and the
  adapter does not declare the `session-request-permission` transport method
- **THEN** `answer` keeps its normal state and `permissionRequests` is
  `unsupported`

#### Scenario: Request-capable peer

- **WHEN** the host is configured and the adapter declares
  `session-request-permission: true`
- **THEN** `permissionRequests` is `available`

#### Scenario: Unconfigured host or no adapter

- **WHEN** the host is unconfigured or no adapter is configured
- **THEN** `permissionRequests` is `unsupported`

### Requirement: ACP declares permission-request support only for a peer that has it

The ACP adapter SHALL declare `session-request-permission: true` only when its
peer exposes an `onRequest` function.

#### Scenario: Peer without onRequest

- **WHEN** the adapter is built over a peer with no `onRequest`
- **THEN** `adapter.capabilities.methods['session-request-permission']` is
  absent and `diagnostics().capabilities` reports the same

#### Scenario: Peer with onRequest

- **WHEN** the adapter is built over a peer whose `onRequest` is a function
- **THEN** `adapter.capabilities.methods['session-request-permission']` is
  `true`

### Requirement: The new fact does not widen the neighboring fixes

The unconfigured-host behavior (#97) and the declaration/adapter-shape
validation (#100) SHALL remain unchanged.

#### Scenario: Existing answer states

- **WHEN** a caller reads `capabilities().answer`
- **THEN** it observes the same `unsupported`, `available-but-disabled`, and
  `available` states defined by `answer-disclosure-84`
