# Tasks

This change is the Mesh-connected chat surface of #236: the dashboard's chat
over the existing mail store, and over the existing Colony Mesh under the hub's
own registered identity. Native desktop (Windows and macOS) and mobile (Android)
clients, and offline/busy agent queueing, remain; see "Still remaining from
#236" in `docs/dashboard.md`.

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
- [x] The hub's own registered Mesh identity (`tools/ghub-mesh-transport.mjs`); messages travel through the existing Mesh as the hub, never an agent's sidecar or credential.
- [x] Authenticated inbound conversation/reply evidence from the hub's own Mesh inbox and the conversation's recorded events; the proven `meshStage` rule decides the stage (`tools/ghub-mesh-rules.ts`), with a broken negative control.
- [x] Tests in `tools/ghub-mesh.test.mjs`.
- [ ] Still remaining from #236: native desktop (Windows and macOS) and mobile (Android) clients; offline/busy agent queueing once the Mesh supports it.
