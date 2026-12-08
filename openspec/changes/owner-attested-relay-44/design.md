## Architecture

The existing stdio collaboration server binds a configured actor name to a
process. That binding is not proof of owner authorship or of a remote caller's
identity. The new authority is a separate, opt-in service: it never treats an
MCP actor name, an issue label, a text claim, or a caller-supplied receiver name
as authentication.

The owner signs a versioned, domain-separated authorization outside the relay.
It names an authorization ID, a SHA-256 digest of the exact instruction bytes,
the intended receiver key ID and an expiry. The authority verifies the owner
signature against a pinned public key, records the authorization atomically,
and signs a token containing the same bindings plus a random nonce. Reusing an
authorization ID cannot produce a second token.

The receiver sends the token, the instruction bytes, a fresh unpredictable
challenge and a receiver signature over the request. The authority validates
the Hub token signature, owner-approved bindings, receiver signature and expiry
before atomically consuming the nonce. It returns a Hub-signed confirmation
bound to the token digest, instruction digest, receiver and challenge. The
receiver verifies the signature and all bindings before attributing the message
to the owner. Canonical encodings are versioned and domain separated; no text
normalization, trimming or implicit conversion changes the hashed bytes.

The authority's owner-key registry, receiver-key registry, signing key and
ledger are trusted inputs. In a real installation the relay must not be able to
modify those inputs or access the owner's or Hub's private keys. This requires
an independently protected service principal and owner-controlled signing
environment, or an equivalent verified boundary; same-user file permissions do
not establish isolation from other agents with that user's privileges. This
repository does not currently establish that boundary. The implementation is
disabled by default and the operator must establish it before any live use.
The authority cannot infer host isolation merely from configuration strings.

## Components

- `tools/ghub-owner-relay.mjs`: strict versioned encodings, owner and receiver
  signature checks, attestation issuance, and signed online confirmations.
- `tools/ghub-owner-relay-store.mjs`: a dedicated SQLite ledger with unique
  authorization IDs and token nonces; issuance and consumption use atomic
  transactions and durable commits. A database error denies confirmation.
- `tools/ghub-owner-relay-server.mjs`: bounded request parsing and a private
  opt-in local endpoint. It loads trusted configuration explicitly and does
  not use the collaboration server's caller-supplied actor as identity.
- `tools/ghub-owner-relay.test.mjs`: real cryptographic and isolated persistence
  tests, including separate-process contention and restart.
- A receiver helper verifies a signed response and fresh challenge; a timeout,
  untrusted server, or lost response returns an unverified result.

The exact owner-facing channel and independently isolated deployment are not
yet present in the current server. The owner-signed authorization is the
interface for a verified owner action; a production channel must protect the
private key and prove it signs the owner's exact request. No channel may be
described as verified until that integration is independently tested.

## Data Model

The dedicated ledger stores the authorization ID, token nonce, instruction
digest, receiver key ID, expiry and consumption state. It never stores the raw
instruction or private keys. Unique constraints and a transaction ensure a
second process cannot issue the same authorization or consume a nonce twice.
The ledger and signing key must remain durable and isolated together; restoring
an old ledger while retaining its signing key can revive previously consumed
tokens, so rollback requires retiring the old signing key and expiring all old
tokens. A lost response after commit leaves the client unverified and the
nonce spent; this is at-most-once confirmation, not exactly-once execution.

## Test Strategy

| Scenario | Test |
|----------|------|
| Owner signature, binding, duplicate authorization | `tools/ghub-owner-relay.test.mjs` with generated keys and isolated ledger |
| Receiver proof, exact bytes, expiry, forgery | The same test against the real authority and client helpers |
| Restart, races, persistence errors and lost response | Separate processes and a temporary ledger; a fault-injected storage boundary |
| Unreachable Hub, forged response, ordinary messages, logging | The real client boundary with local transport and synthetic data |

Tests must assert observable outcomes; a setup failure, skipped test or timeout
is not RED evidence. No test uses live keys, the running Hub, or real messages.

## Dependencies

Use Node's built-in crypto and SQLite APIs supported by the repository's CI
runtime. No third-party production dependency is planned.

## Migration

There is no migration of existing messages and no automatic installation or
restart. The new authority has its own opt-in state. Key provisioning, owner
channel integration, principal isolation and rollback are operator prerequisites
and require separate live validation before anyone relies on attestations.
