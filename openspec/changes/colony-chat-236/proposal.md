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

The desktop client runs on Windows and macOS from one source and the Android app
is a first-class client, both sharing one client page and one shell bridge that
keeps the device token in operating-system secure storage. Offline/busy agent
queueing once the Mesh supports it remains; see "Still remaining from #236" in
`docs/dashboard.md`.

The decision rules are proven with gdp-wired in `tools/ghub-chat-rules.ts`,
`tools/ghub-mesh-rules.ts` and `tools/ghub-client-rules.ts`, with broken variants
refused in `tests/fixtures/gdp/broken-chat-rules.ts`,
`tests/fixtures/gdp/broken-mesh-rules.ts` and
`tests/fixtures/gdp/broken-client-rules.ts`.
