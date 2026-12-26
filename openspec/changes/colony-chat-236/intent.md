# Intent: colony chat (#236)

The dashboard's chat surface over the existing mail store, over the existing
Colony Mesh under the hub's own registered identity, and the paired desktop
(Windows and macOS) and Android clients. Offline/busy agent queueing once the
Mesh supports it remains and is listed under "Still remaining from #236" in
`docs/dashboard.md`.

Garden Hub becomes the chat interface for the whole colony: pick any agent or lane worker from
the view that shows its status and send it a message, read replies in durable threads, and
address a group or the whole colony with a result per recipient.

- No accounts, logins or passwords. Desktop and mobile apps pair by a QR code carrying a
  single-use code that expires in ten minutes; the device exchanges it for its own token. The
  hub stores only digests, each device can be revoked, and wrong codes are rate limited.
- The web view reached over the private network needs no token; every machine that can reach
  the hub's port can then send as the owner, so the private network's access rules decide who.
- Cross-site requests are refused. Messages travel through the existing Colony Mesh, sent by
  the hub under its own registered identity, never an agent's sidecar or credential.
- Each message shows what really happened to it: accepted, delivered, read, answered or
  unavailable. Accepted is not delivered: delivered, read and answered come only from the
  conversation's recorded Mesh events, and inbound evidence only from Mesh's verified sender
  line.
- Message text is stored locally with bounded size and retention and never written to logs,
  events or receipts.
- Pairing codes, token revocation, delivery state, rate limits, fan-out and the Mesh delivery
  stage are stateful rules, proven with gdp-wired in `tools/ghub-chat-rules.ts` and
  `tools/ghub-mesh-rules.ts`.

## Non-Goals

Running commands on an agent, approving pull requests from chat, and
attachments. Approving waiting issues from a paired client is now allowed (#265). Also remaining out of this change: offline/busy agent queueing.
