# Colony chat (part of #236)

This change is **Part of #236**, not the whole of it: it is the dashboard's local
chat surface over the existing mail store. The registered Hub identity, Mesh
transport, authenticated inbound conversation/reply evidence and native clients
are not here; see "Remaining integration" in `docs/dashboard.md`. Nothing here
is an operational colony chat on the mesh.

Make Garden Hub the chat interface for the whole colony: address any agent or lane worker
from the view that shows its status, read durable threads, message several at once with a
result per recipient, and show honest delivery states. Desktop and mobile clients pair by a
single-use QR code that expires in ten minutes; the hub keeps only digests, each device can
be revoked, and wrong codes are rate limited. No accounts, logins or passwords. The
private-network web view needs no token (owner's decision); cross-site requests are refused.

The decision rules are proven with gdp-wired in `tools/ghub-chat-rules.ts`, with a broken
variant refused in `tests/fixtures/gdp/broken-chat-rules.ts`.
