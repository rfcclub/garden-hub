## Why

An agent cannot establish that a relayed instruction came from the owner just
by saying so. Receivers need confirmation for the exact instruction without
turning a relayer-controlled actor name or a reusable bearer token into proof.

## What Changes

- Add an opt-in Hub authority that verifies an owner WebAuthn passkey ceremony
  for a high-impact instruction and issues a short-lived, single-use
  attestation for its exact bytes and intended receiver.
- Require an authenticated receiver request and online Hub confirmation, with
  durable atomic replay protection and an authenticated response.
- Keep ordinary relay messages unchanged. An absent, unavailable or invalid
  confirmation means the owner attribution is unverified.
- Design the owner flow for Hub as the future primary instruction and approval
  channel; channel cutover requires separate completion and live acceptance.
- Document the required independent key custody and service isolation; this
  change does not install a service or establish those properties itself.

## Capabilities

### New Capabilities
- `owner-attested-relay-44`: owner-authorized, receiver-bound online relay
  confirmation.

### Modified Capabilities
- None. Existing collaboration messages retain their current meaning.

## Impact

The proposed implementation adds an isolated attestation authority, a
passkey confirmation interface, client helpers, tests, and operator
documentation. It introduces private persisted challenge and nonce state and
an opt-in protocol; it does not migrate the existing Hub message store,
change issue approvals, retire another channel, or enable a live authority.
