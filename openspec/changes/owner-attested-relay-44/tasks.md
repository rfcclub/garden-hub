# Implementation Plan: owner-attested-relay-44

## Preparation

- [ ] Confirm the approved issue, owner-controlled enrollment, passkey
  interface and deployment trust boundary; keep local intent approval truthful
  and record the real gate result.
- [ ] Review a maintained WebAuthn library, its locked dependency graph and
  compatible CI runtimes before selecting an exact version.
- [ ] Verify that the selected authenticator meets the requested device-bound,
  hardware-protected credential property before live use; ordinary synchronized
  passkeys and a biometric prompt alone do not establish that property.
- [ ] Bind each spec scenario to an executable assertion in traceability.
- [ ] Publish an early draft for review after the public-content guard check.

## Tasks

### Task 1: Owner authorization and issuance

**Files:** `tools/ghub-owner-relay.mjs`, `tools/ghub-owner-relay-store.mjs`,
`tools/ghub-owner-relay.test.mjs`, the new owner-facing interface and
`package.json`/lockfile as needed.

- [ ] Add tests using a synthetic WebAuthn authenticator with the real verifier
  and independent Hub and receiver keys. Reject an unenrolled credential,
  missing user verification, wrong origin, RP ID or challenge, changed command,
  duplicate challenge and concurrent or post-restart reuse. Save assertion RED
  on the base before implementing each behavior.
- [ ] Implement challenge creation and atomic consumption, versioned command
  binding, WebAuthn verification and the owner confirmation interface. Specify
  a protected bootstrap, credential replacement and recovery boundary.
- [ ] Identify and test the executor-owned action policy and exact parameter
  binding. If no executor can enforce it, keep the feature unavailable for
  real actions and document that boundary instead of trusting a relay label.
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
`tools/ghub-mcp-server.mjs`, `tools/ghub-owner-relay.test.mjs`, `README.md`,
`package.json`.

- [ ] Add failing tests for missing token, missing keys, unreachable authority,
  storage failure, lost response, stale or forged confirmation and sensitive
  output. Exercise the real client/authority boundary with synthetic inputs.
- [ ] Implement bounded online verification and safe diagnostics. Document
  WebAuthn credential custody and possible synchronization, independent
  Hub/receiver key custody, the service-principal boundary, ledger rollback,
  and that no live owner-channel integration is yet proven.
- [ ] Expose receiver-side `owner_attribution_verify` through the MCP server;
  no token returns `{ "verified": false }` without trusting the relayer.
- [ ] Add the test file to the normal test command and provide traceability
  adapters without claiming an adapter is an independent test suite.

## Verification

- [ ] Run actual targeted tests, the normal suite and the applicable build.
- [ ] Run `orca gate-plan`, `orca gate-code`, and `orca verify`; report the
  recorded outcome and any missing approval or state enforcement accurately.
- [ ] Run the public-content guard before publishing, review on the draft PR,
  and do not install or enable the service as part of this change.
