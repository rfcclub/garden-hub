## ADDED Requirements

### Requirement: A production owner constructs the transport peer

The product SHALL construct one ACP peer from an operator-named harness and pass
its adapter to the dashboard server, so a transport command is reachable
outside a test.

#### Scenario: Harness named
- **WHEN** `GHUB_TRANSPORT_HARNESS_CMD` names a program
- **THEN** the hub starts that program once, speaks ACP over its stdin/stdout,
  and serves the resulting adapter as the transport peer

#### Scenario: No harness named
- **WHEN** `GHUB_TRANSPORT_HARNESS_CMD` is unset or blank
- **THEN** no peer is constructed, and that is a supported state rather than a
  start-up error

#### Scenario: Harness cannot start
- **WHEN** the named program cannot be started
- **THEN** the entry point prints one line, prints no URL, exits 1, and does not
  echo the command line or a stack trace

### Requirement: The disclosure distinguishes unreachable from disabled from available

The transport host SHALL report every command type with a state that tells "no
peer exists" apart from "the peer exists but the type is disabled" and from
"available".

#### Scenario: No peer
- **WHEN** the host is unconfigured or has no adapter
- **THEN** `commands` reports `session-prompt`, `session-cancel` and
  `session-answer` as `unsupported`

#### Scenario: Peer configured, type disabled
- **WHEN** a peer is configured and a command type is not enabled
- **THEN** `commands` reports that type as `available-but-disabled`

#### Scenario: Peer configured, type enabled
- **WHEN** a peer is configured and a command type is enabled
- **THEN** `commands` reports that type as `available`

#### Scenario: Answer agrees with the answer command
- **WHEN** the capability payload is read in any state
- **THEN** `answer` equals `commands["session-answer"]`

### Requirement: A command with no component behind it names the missing component

A transport command SHALL fail with an error that names the absent component
rather than a message that reads like a transient fault.

#### Scenario: No peer
- **WHEN** a command is executed and no adapter is configured
- **THEN** the response status is 503 and its error names the missing peer

#### Scenario: Peer without an answer surface
- **WHEN** `session-answer` is executed and the adapter has no `answerQuestion`
- **THEN** the response status is 503 and its error names the missing answer
  surface

### Requirement: A dropped harness is reported and its requests are refused

The stdio peer SHALL report a lost harness once and refuse every outstanding
request instead of leaving it pending.

#### Scenario: Harness exits
- **WHEN** the harness process exits with a request outstanding
- **THEN** that request is rejected and `onClose` handlers run once

#### Scenario: Unparsable or over-bound line
- **WHEN** the harness writes a line the peer cannot parse, or a line longer
  than the bound
- **THEN** the peer closes and its outstanding requests are refused
