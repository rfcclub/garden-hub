# Intent: Owner-attested relay

## Raw Request

Issue #44 requests a way to verify that an instruction relayed by an agent was
authorized by the owner, without treating the relay's own assertion as proof.

## Problem

A receiver cannot distinguish an owner instruction from a relayer's incorrect
or fabricated claim. A reusable bearer credential or a caller-supplied sender
name would allow impersonation, substitution, or replay.

## Desired Outcome

A receiver can obtain an online, single-use confirmation for the exact
instruction and intended receiver, based on an owner-verified action. An
invalid, missing, expired, already-used, unverifiable, or unavailable
attestation never establishes owner attribution.

## Users / Actors

- The owner, who authorizes the exact instruction.
- A relay, which can forward an attestation but cannot create or alter one.
- The intended receiver, which verifies the attestation with the Hub.
- The Hub, which verifies owner authorization and enforces single use.

## Current Context

The collaboration server binds an actor to a configured process and stores
messages on disk. It does not provide an owner-authenticated instruction
issuance path or proof that a network caller is a particular receiver.

## Proposed Direction

Use WebAuthn passkeys for owner confirmation of high-impact commands and
independently authenticated receiver identities, a Hub-held signing key, and a
durable atomic single-use record. The Hub is the intended primary channel for
owner instructions and approvals after the product is complete and passes live
acceptance; this change does not retire an existing channel. Define the
integration and trust boundary before adding code. Treat the existing message
transport as transport, not as owner authentication.

## Scope

- Issuing an attestation only from a verified owner authorization.
- Binding it to exact instruction bytes, a receiver, an expiry, and a nonce.
- Online verification, authenticated receiver binding, and durable single use.
- Owner passkey enrollment, a trusted confirmation ceremony for high-impact
  commands, and explicit secure-deployment prerequisites.
- Isolated end-to-end and concurrency tests and operator-facing documentation.

## Non-Goals

- Changing who can approve issues, reviews, merges, or deployments.
- A general-purpose secret manager or an automatic production deployment.
- Treating ordinary messages as signed or requiring a passkey for every message.
- Retiring any existing owner channel before Hub completion and live acceptance.
- Claiming an existing transport authenticates an owner without evidence.

## Constraints

- The relay cannot mint, extend, alter, or reuse an attestation.
- The Hub signing key and the owner's private authorization key are unavailable
  to the relay. The production trust boundary must state how that is enforced.
- The Hub stores the owner's WebAuthn public credential, not its private key.
  The requested live credential is device-bound and hardware-protected. A
  passkey provider may synchronize credentials, and a Touch ID prompt alone
  does not prove that requirement; verify the actual authenticator before use.
- The recipient identity is authenticated, not accepted from caller input.
- Do not log or publish real instructions, tokens, signing keys, or credentials.
- Failure or interruption of verification cannot be reported as confirmation.

## Success Criteria

- A verified owner action produces an attestation that can be confirmed at most
  once for the matching instruction and authenticated intended receiver before
  expiry. A lost response after consumption remains unconfirmed to the client.
- Forgery, unauthorized issuance, altered text, wrong receiver, expiry, and
  replay are rejected, including concurrent attempts and a service restart.
- Missing or unreachable verification yields unverified attribution; ordinary
  relayed messages remain ordinary messages.
- High-impact commands require an owner-confirmed, instruction-bound passkey
  ceremony. This initial flow does not claim proof for unsigned normal messages.
- The executor cannot treat an operation as low-impact solely because a relay
  labels it that way; an unrecognized operation cannot bypass confirmation.
- First enrollment, device acceptance and real-action authorization stay
  unavailable until their independent owner-controlled trust boundaries and
  acceptance evidence are established.
- Tests exercise the real verification and persistence boundary with synthetic
  keys and isolated state; documentation identifies deployment prerequisites.

## Risks

- If owner or receiver identity is only a caller-supplied string, an agent can
  impersonate that identity. The design must use independently verified proof.
- If the signing key or ledger is writable by the relay, it can forge approval.
  The deployment must isolate both from the relay and fail closed otherwise.

## Ambiguities

### Blocking

- Establish an owner-controlled out-of-band bootstrap, device-bound hardware
  evidence, a protected confirmation UI, an independently authenticated
  receiver, and a named executor with a strict action schema before live use.

### Non-Blocking

- The concrete private transport may vary by deployment if it preserves the
  same authenticated request, response, and single-use guarantees.

## Assumptions

- A verified owner action is bound to the instruction and intended receiver;
  an unrelated issue label or an agent's assertion is not sufficient.

## Spec Seeds

- WHEN an authenticated receiver presents a matching, unused, unexpired
  attestation, THEN the Hub confirms it once and prevents reuse.
- WHEN owner proof, receiver proof, or Hub verification is absent or invalid,
  THEN the receiver does not treat the instruction as owner-verified.

## Intent Approval

Status: DRAFT

Approved by:
Date:
