# Implementation Plan: owner-attested-relay-44

## Preparation

- [ ] Confirm the approved issue, owner action interface and deployment trust
  boundary; keep local intent approval truthful and record the real gate result.
- [ ] Bind each spec scenario to an executable assertion in traceability.
- [ ] Publish an early draft for review after the public-content guard check.

## Tasks

### Task 1: Owner authorization and issuance

**Files:** `tools/ghub-owner-relay.mjs`, `tools/ghub-owner-relay-store.mjs`,
`tools/ghub-owner-relay.test.mjs`.

- [ ] Add tests generating independent owner, Hub and receiver Ed25519 keys.
  Assert valid issuance binds the exact instruction and receiver; reject a
  missing or forged owner signature and duplicate authorization IDs, including
  concurrent issuance and restart. Run the new tests against the base and save
  the failing assertion output before implementation.
- [ ] Implement the versioned canonical authorization and token encodings,
  pinned-key checks, bounded expiry and transactional unique issuance.
- [ ] Run the targeted tests and retain the passing output.

### Task 2: Online confirmation and replay protection

**Files:** `tools/ghub-owner-relay.mjs`, `tools/ghub-owner-relay-store.mjs`,
`tools/ghub-owner-relay-server.mjs`, `tools/ghub-owner-relay.test.mjs`.

- [ ] Add failing tests for authenticated receiver proof, exact instruction
  bytes, expiry, forged tokens, replay, restart and simultaneous separate-process
  verification. Confirm invalid requests do not consume a valid nonce.
- [ ] Implement strict request validation, signature verification, a durable
  atomic consume and challenge-bound signed confirmation.
- [ ] Run the targeted tests; check exactly one process obtains confirmation.

### Task 3: Fail-closed client and operator boundary

**Files:** `tools/ghub-owner-relay.mjs`, `tools/ghub-owner-relay-server.mjs`,
`tools/ghub-owner-relay.test.mjs`, `README.md`, `package.json`.

- [ ] Add failing tests for missing token, missing keys, unreachable authority,
  storage failure, lost response, stale or forged confirmation and sensitive
  output. Exercise the real client/authority boundary with synthetic inputs.
- [ ] Implement bounded online verification and safe diagnostics. Document
  independent owner/Hub/receiver key custody, the service-principal boundary,
  ledger rollback, and that no live owner-channel integration is yet proven.
- [ ] Add the test file to the normal test command and provide traceability
  adapters without claiming an adapter is an independent test suite.

## Verification

- [ ] Run actual targeted tests, the normal suite and the applicable build.
- [ ] Run `orca gate-plan`, `orca gate-code`, and `orca verify`; report the
  recorded outcome and any missing approval or state enforcement accurately.
- [ ] Run the public-content guard before publishing, review on the draft PR,
  and do not install or enable the service as part of this change.
