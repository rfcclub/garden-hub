## ADDED Requirements

### Requirement: Verified owner authorization

For a high-impact command, the authority MUST verify an enrolled owner
WebAuthn credential with required user verification before issuing a token.
A fresh, short-lived, one-use challenge MUST be bound by trusted server state to
the exact instruction bytes, action, intended receiver, expiry and unique
authorization ID. The trusted confirmation interface MUST display the same
instruction, receiver, resolved action and complete parameters before the
owner approves. Ordinary messages do not require a passkey and are not
authenticated by this relay protocol alone.

#### Scenario: Verified owner authorization issues one token
- **WHEN** the authority receives a valid owner passkey assertion for the displayed high-impact instruction and receiver before expiry
- **THEN** it returns a signed token whose instruction digest, action digest, receiver, expiry and nonce match the recorded authorization

#### Scenario: Unauthenticated or forged authorization is rejected
- **WHEN** the passkey assertion is absent, malformed, forged, lacks user verification, uses the wrong origin or relying-party ID, or is made by an unenrolled credential
- **THEN** issuance fails and no token is returned

#### Scenario: Challenge cannot authorize altered command
- **WHEN** an assertion for a pending challenge is presented with changed instruction bytes, action, or receiver
- **THEN** issuance fails and no token is returned

#### Scenario: Authorization cannot be minted twice
- **WHEN** a valid owner authorization ID or challenge is presented again, including after a restart or concurrently
- **THEN** at most one issuance succeeds

#### Scenario: First credential enrollment is protected
- **WHEN** a caller without independently provisioned, single-use bootstrap authority attempts first enrollment, including against an empty registry
- **THEN** enrollment is rejected and the registry remains empty

#### Scenario: First enrollment has at most one winner
- **WHEN** authorized and unauthorized callers race to initialize an empty registry using a valid synthetic bootstrap capability and healthy storage
- **THEN** the authorized enrollment succeeds once, every unauthorized attempt fails, and subsequent enrollment cannot replace it

#### Scenario: Replacement and recovery are protected
- **WHEN** a caller without the approved owner-controlled authority attempts to replace or recover an enrolled credential
- **THEN** the operation is rejected and the trusted credential state is unchanged

#### Scenario: Unproven authenticator remains unavailable
- **WHEN** independently reviewed evidence for the selected authenticator and deployment cannot establish the required device-bound, hardware-protected credential
- **THEN** the live flow remains disabled, even if synthetic WebAuthn tests pass

### Requirement: Executor enforces the authorized action

An executor MUST independently enforce its owner-approval policy on the
operation it will perform. It MUST NOT use an untrusted relay's action label to
decide that a high-impact or unknown operation requires no confirmation. If the
executor cannot bind the verified action and parameters to an operation
submitted under this protocol, it MUST reject that operation. No real-action
authorization is available until a specific executor and strict per-action
schema meet the design's independent binding and acceptance requirements.

#### Scenario: Relay cannot downgrade a high-impact operation
- **WHEN** a relay labels a high-impact operation as ordinary or changes its action parameters after owner confirmation
- **THEN** the executor rejects the operation rather than treating it as confirmed

#### Scenario: Approved action cannot authorize a different operation
- **WHEN** a valid approval for action A is used for action B, or any resolved parameter of A differs from the approved action
- **THEN** the executor rejects the operation without executing it

#### Scenario: Unknown executor or action is unavailable
- **WHEN** no independently verified executor and strict action schema are configured for an operation
- **THEN** real-action authorization is unavailable and the operation is not executed under this protocol

### Requirement: Online receiver-bound verification

The Hub MUST confirm a token online only for the matching instruction and an
authenticated intended receiver. Confirmation MUST be authenticated and bound
to a fresh request challenge.

#### Scenario: Matching receiver obtains confirmation
- **WHEN** the intended receiver presents a valid unused token and matching instruction before expiry
- **THEN** the Hub consumes the nonce and returns a signed confirmation for that request challenge

#### Scenario: Altered instruction or receiver is rejected
- **WHEN** the instruction bytes differ, the receiver differs, or the receiver proof is invalid
- **THEN** verification fails without consuming the token

#### Scenario: Receiver proof binds the complete request
- **WHEN** any field of the versioned receiver-signed transcript is changed, including the token digest, instruction digest, action digest, receiver key, challenge, expiry, or audience
- **THEN** verification fails without consuming the token

#### Scenario: Expired or forged token is rejected
- **WHEN** a token is expired, malformed, modified or signed by an untrusted key
- **THEN** verification fails without confirming owner attribution

#### Scenario: Used nonce is rejected across restart
- **WHEN** a token was confirmed and is presented again, including after the authority restarts
- **THEN** verification fails as already used

#### Scenario: Concurrent use has at most one winner
- **WHEN** separate callers concurrently verify the same valid token
- **THEN** at most one confirmation succeeds and all other attempts fail

#### Scenario: Forged or stale confirmation is rejected
- **WHEN** a confirmation has a bad Hub signature or does not match the receiver's fresh challenge and token
- **THEN** the receiver treats the attribution as unverified

### Requirement: Fail closed and protect evidence

The integration MUST leave owner attribution unverified when confirmation is
unavailable or cannot be proven. It MUST NOT publish or log private token,
instruction, credential, or key material.

#### Scenario: Hub or ledger failure is unverified
- **WHEN** the Hub is unreachable, times out, or fails to durably commit nonce consumption
- **THEN** the receiver does not confirm owner attribution

#### Scenario: Lost confirmation is not success
- **WHEN** nonce consumption commits but the response is lost
- **THEN** the receiver treats attribution as unverified and a replay cannot obtain a second confirmation

#### Scenario: Ordinary message stays ordinary
- **WHEN** a relay supplies no verifiable token
- **THEN** the message remains content from the relay and does not establish owner attribution

#### Scenario: Secrets are not logged
- **WHEN** issuance or verification fails on synthetic private inputs
- **THEN** captured diagnostics contain no instruction text, token, private key, or credential

#### Scenario: Secure deployment is explicit
- **WHEN** required owner, receiver, Hub key or ledger configuration is absent
- **THEN** the authority remains unavailable and no request is treated as verified
