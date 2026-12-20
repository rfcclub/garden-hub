# Owner attribution: hardware acceptance procedure

Owner attribution (`tools/ghub-owner-relay.mjs`) is disabled by default and
stays disabled in this repository. The automated tests use synthetic
credentials and a controlled host fixture only. They do not prove real device
custody, host isolation or live owner acceptance. Enable real hardware only
after every item below is recorded and reviewed outside this repository.

## Executable coverage (synthetic, runs in `npm test`)

All tests are in `tools/ghub-owner-relay.test.mjs` and are linked from
`openspec/changes/owner-attested-relay-44/.traceability.yaml`.

| Scenario | Test name |
| --- | --- |
| Owner cancels or the prompt fails | `owner cancellation or a failed prompt yields no assertion and no token` |
| Credential policy missing, false or throwing | `an unavailable or non-affirmative credential policy never confirms or issues`, `missing deployment evidence disables issuance even with a valid assertion` |
| Action downgrade or redirection | `a token cannot be downgraded or redirected to a weaker action`, `receiver requires an independently resolved matching operation` |
| Diagnostic redaction | `failure paths return no detail and print no secrets` |
| Single use, replay, races, restart | `owner assertion binds the displayed command and is consumed once`, `two processes racing to redeem a token have one winner`, `receiver proof covers every field and a replay fails after restart` |

## Evidence required before enabling real hardware

Keep each item in the deployment record. Do not commit credential IDs, keys,
tokens, assertions or local paths.

1. Authenticator model and firmware, with proof it is a single-device,
   non-synced credential (no backup eligibility or backup state).
2. Enrollment record: who enrolled, when, on which isolated host, with the
   one-time capability digest and its expiry. Confirm `enroll` succeeded once
   and a second attempt was refused.
3. The `acceptCredential` policy source, its review, and a check that it
   pins the credential ID, public key, RP ID and HTTPS origin.
4. Owner origin hardening: HTTPS only, anti-framing headers, no script
   injection, cross-site submissions refused.
5. Ledger protection: private path, backups excluded or controlled, rollback
   and deletion detection, and the disable-and-rotate recovery plan.
6. Key custody for the Hub and receiver Ed25519 keys, and the pinned Hub
   public key on the receiver.
7. Receiver `resolveAction` reads trusted local state, never sender input,
   and the executor applies its own policy to that same operation.
8. Log review showing no assertions, instructions, capabilities, tokens or
   private keys are written anywhere.
9. A dry run on the target host: cancel path, expired grant, wrong action,
   replay, and one successful confirmation, each with the observed result.
10. Sign-off by a person other than the one who enrolled the credential.

Until every item is recorded, `acceptCredential` must not return `true` for a
real credential and no live owner channel or executor is wired.
