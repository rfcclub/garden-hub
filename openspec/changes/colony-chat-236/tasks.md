# Tasks

This change is **Part of #236**; the remaining integration (registered Hub
identity, Mesh transport, authenticated inbound evidence, native clients) is
tracked in `docs/dashboard.md` under "Remaining integration".

- [x] Pairing store with single-use expiring codes, digests only, revocation and rate limit.
- [x] Proven rules in `tools/ghub-chat-rules.ts` with a broken negative control.
- [x] Fan-out to a group or the whole colony with a result per recipient.
- [x] Honest delivery stages: accepted is not delivered.
- [x] Bounded, retained local message text.
- [x] Pairing, chat and recipient routes on the dashboard server.
- [x] Mail view: recipient picker, group/colony addressing, per-recipient results, pairing panel.
- [x] QR encoder for the pairing payload.
- [x] Tests in `tools/ghub-chat.test.mjs`.
- [x] Chat access rule (`chatAccess`) and command-level fan-out snapshot (`fanoutCommand`) proven and enforced.
- [ ] Remaining integration: registered Hub identity, Mesh transport, authenticated inbound conversation/reply evidence, native clients.
