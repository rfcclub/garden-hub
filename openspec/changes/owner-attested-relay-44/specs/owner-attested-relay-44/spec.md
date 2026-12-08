## ADDED Requirements

### Requirement: Verified owner authorization

The authority MUST validate an owner-signed authorization against the pinned
owner public key before issuing a token. The authorization MUST bind the exact
instruction bytes, intended receiver, expiry, and unique authorization ID.

#### Scenario: Verified owner authorization issues one token
- **WHEN** the authority receives a valid authorization for an instruction and receiver before expiry
- **THEN** it returns a signed token whose instruction digest, receiver, expiry and nonce match the recorded authorization

#### Scenario: Unauthenticated or forged authorization is rejected
- **WHEN** the owner signature is absent, malformed, forged or made by an unpinned key
- **THEN** issuance fails and no token is returned

#### Scenario: Authorization cannot be minted twice
- **WHEN** a valid owner authorization ID is presented again, including after a restart or concurrently
- **THEN** at most one issuance succeeds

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
