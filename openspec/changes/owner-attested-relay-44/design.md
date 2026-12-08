## Architecture

The existing stdio collaboration server binds a configured actor name to a
process. That binding is not proof of owner authorship or of a remote caller's
identity. The new authority is a separate, opt-in service: it never treats an
MCP actor name, an issue label, a text claim, or a caller-supplied receiver name
as authentication.

The owner confirms high-impact commands (merge, deploy, grant privileges, or
delete) in a trusted Hub interface using an enrolled WebAuthn passkey. Hub
generates a fresh random, short-lived challenge and records it against a
versioned authorization ID, a SHA-256 digest of the exact instruction bytes,
the action, intended receiver key ID and expiry. The interface displays the
same command and recipient associated with that challenge. Hub verifies the
authenticator's assertion against the pinned public credential, expected
challenge, exact origin and relying-party ID, requiring user verification.
Only then does it atomically consume the challenge and sign a token carrying
the approved bindings and a random nonce. A reused challenge or authorization
ID cannot produce a second token. WebAuthn signs a challenge, not a readable
command; the protected interface and server-side binding are necessary to show
and preserve what the owner is confirming. A trusted UI cannot be assumed if a
relay can alter the served page or the authority's state.

High-impact authorization must be enforced at the action executor as well as
at issuance: the relay cannot select a low-impact label to authorize a
different operation. The executor must bind the checked action and parameters
to what it actually executes, and reject an unknown or mismatched operation
when it would require owner authorization. Free-form shell text cannot safely
be classified as harmless merely by a keyword scan: indirect operations and
delegated side effects remain outside any such simple classifier. This change
does not grant permission to execute an operation or replace an existing
approval policy. Until an executor provides this boundary, the relay protocol
alone does not enforce approval of that executor's actions.

The receiver sends the token, the instruction bytes, a fresh unpredictable
challenge and a receiver signature over the request. The authority validates
the Hub token signature, owner-approved bindings, receiver signature and expiry
before atomically consuming the nonce. It returns a Hub-signed confirmation
bound to the token digest, instruction digest, receiver and challenge. The
receiver verifies the signature and all bindings before attributing the message
to the owner. Canonical encodings are versioned and domain separated; no text
normalization, trimming or implicit conversion changes the hashed bytes.

The authority's owner-credential registry, receiver-key registry, signing key and
ledger are trusted inputs. In a real installation the relay must not be able to
modify those inputs or access the owner's or Hub's private keys. This requires
an independently protected service principal and owner-controlled signing
environment, or an equivalent verified boundary; same-user file permissions do
not establish isolation from other agents with that user's privileges. This
repository does not currently establish that boundary. The implementation is
disabled by default and the operator must establish it before any live use.
The authority cannot infer host isolation merely from configuration strings.

Hub is the intended primary owner instruction and approval channel after it is
complete and passes live acceptance. This draft does not switch channels or
retire an existing channel. Passkey confirmation is required for high-impact
commands, not every message. An ordinary unsigned message through the current
relay is not owner-verified by this protocol; a future independently
authenticated Hub session may support ordinary owner messaging but must not be
assumed from the existing process actor name.

## Components

- `tools/ghub-owner-relay.mjs`: strict versioned encodings, verified owner
  ceremony and receiver proof checks, attestation issuance, and signed online
  confirmations.
- An owner-facing WebAuthn registration and confirmation interface, integrated
  only with a protected Hub origin. Trusted first-passkey enrollment, recovery,
  replacement, and revocation must be specified and verified before live use.
- `tools/ghub-owner-relay-store.mjs`: a dedicated SQLite ledger with unique
  authorization IDs and token nonces; issuance and consumption use atomic
  transactions and durable commits. A database error denies confirmation.
- `tools/ghub-owner-relay-server.mjs`: bounded request parsing and a private
  opt-in local endpoint. It loads trusted configuration explicitly and does
  not use the collaboration server's caller-supplied actor as identity.
- `tools/ghub-mcp-server.mjs`: expose `owner_attribution_verify` to the
  receiver. It returns an unverified result when proof is absent and delegates
  verification to the online client when proof is present. A relayer cannot
  set an owner-verification field in an ordinary message.
- `tools/ghub-owner-relay.test.mjs`: real cryptographic and isolated persistence
  tests, including separate-process contention and restart.
- A receiver helper verifies a signed response and fresh challenge; a timeout,
  untrusted server, or lost response returns an unverified result.

The current server does not provide an authenticated owner interface or an
independently isolated deployment. A WebAuthn assertion alone does not prove
that the displayed command matched the authorized record or that registration
was performed by the owner; those are separate boundaries. Hub retains only
the credential's public verification material. Authenticator and credential
provider behavior determines private-key custody: syncable passkeys can be
synchronized, and a biometric prompt alone is not hardware attestation. The
requested live credential must be device-bound and hardware-protected; do not
enable this flow until that property is established for the chosen
authenticator, or the owner explicitly changes the requirement. No live trust
claim is made until the selected device and deployment are tested.

## Data Model

The dedicated ledger stores each random challenge and its authorization ID,
action, token nonce, instruction digest, receiver key ID, expiry and
consumption state, plus public credential data and authenticator counters as
needed for WebAuthn. Raw instructions and private keys are not persisted in
the ledger. Unique constraints and transactions ensure a second process
cannot issue the same authorization or consume a nonce twice.
The ledger and signing key must remain durable and isolated together; restoring
an old ledger while retaining its signing key can revive previously consumed
tokens, so rollback requires retiring the old signing key and expiring all old
tokens. A lost response after commit leaves the client unverified and the
nonce spent; this is at-most-once confirmation, not exactly-once execution.

## Test Strategy

| Scenario | Test |
|----------|------|
| Passkey ceremony, exact binding, duplicate challenge | Real WebAuthn verification with synthetic authenticators, a trusted test origin and an isolated ledger |
| Receiver proof, exact bytes, expiry, forgery | The same test against the real authority and client helpers |
| Restart, races, persistence errors and lost response | Separate processes and a temporary ledger; a fault-injected storage boundary |
| Unreachable Hub, forged response, ordinary messages, logging | The real client boundary with local transport and synthetic data |

Tests must assert observable outcomes; a setup failure, skipped test or timeout
is not RED evidence. No test uses live keys, the running Hub, or real messages.

## Dependencies

Use a maintained WebAuthn implementation instead of a custom verifier. The
candidate is `@simplewebauthn/server` with its browser companion; review the
exact version, license, transitive dependencies, CI compatibility and lockfile
before adoption. Use Node's built-in crypto and SQLite APIs for the Hub token,
receiver proof and ledger. An HTTPS origin is required outside the browser's
local secure-context exception, and the relying-party ID and origin must be
explicitly configured and verified. Neither a phone flow nor a physical device
has been validated by this draft.

## Migration

There is no migration of existing messages and no automatic installation or
restart. The new authority has its own opt-in state. Key provisioning, owner
channel integration, principal isolation and rollback are operator prerequisites
and require separate live validation before anyone relies on attestations.
Credential recovery and device replacement need an owner-controlled procedure;
loss of the passkey must not silently authorize a new one.
