# Colony chat (#236)

Make Garden Hub the chat interface for the whole colony: address any agent or lane worker
from the view that shows its status, read durable threads, message several at once with a
result per recipient, and show honest delivery states. Messages travel through the existing
Colony Mesh under the hub's own registered identity (never an agent's sidecar or
credential), and delivery evidence comes from the conversation's recorded events and the
hub's own authenticated inbox. Desktop and mobile clients pair by a single-use QR code that
expires in ten minutes; the hub keeps only digests, each device can be revoked, and wrong
codes are rate limited. No accounts, logins or passwords. The private-network web view needs
no token (owner's decision); cross-site requests are refused.

Native desktop (Windows and macOS) and mobile (Android) clients, and offline/busy agent
queueing once the Mesh supports it, remain; see "Still remaining from #236" in
`docs/dashboard.md`.

The decision rules are proven with gdp-wired in `tools/ghub-chat-rules.ts` and
`tools/ghub-mesh-rules.ts`, with broken variants refused in
`tests/fixtures/gdp/broken-chat-rules.ts` and `tests/fixtures/gdp/broken-mesh-rules.ts`.
