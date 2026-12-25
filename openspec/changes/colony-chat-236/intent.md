# Intent: colony chat (part of #236)

This is one part of #236: the dashboard's local chat surface over the existing mail
store. Registered Hub identity, Mesh transport, authenticated inbound
conversation/reply evidence and native clients are out of this part and listed
under "Remaining integration" in `docs/dashboard.md`.

Garden Hub becomes the chat interface for the whole colony: pick any agent or lane worker from
the view that shows its status and send it a message, read replies in durable threads, and
address a group or the whole colony with a result per recipient.

- No accounts, logins or passwords. Desktop and mobile apps pair by a QR code carrying a
  single-use code that expires in ten minutes; the device exchanges it for its own token. The
  hub stores only digests, each device can be revoked, and wrong codes are rate limited.
- The web view reached over the private network needs no token; every machine that can reach
  the hub's port can then send as the owner, so the private network's access rules decide who.
- Cross-site requests are refused. Messages travel through the existing mail store.
- Each message shows what really happened to it: accepted, delivered, read, answered or
  unavailable. Accepted is not delivered.
- Message text is stored locally with bounded size and retention and never written to logs,
  events or receipts.
- Pairing codes, token revocation, delivery state, rate limits and fan-out are stateful rules,
  proven with gdp-wired in `tools/ghub-chat-rules.ts`.

## Non-Goals

Running commands on an agent, approving issues or pull requests from chat, and
attachments. Also deferred out of this part of #236: the registered Hub identity,
Mesh transport, authenticated inbound conversation/reply evidence, and native
desktop and mobile clients.
