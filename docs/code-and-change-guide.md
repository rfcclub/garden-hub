# Code and change-record guide

## Reads and writes

The dashboard is not exclusively read-only. Its event-log and work-database
views read their sources; the work-database connection does not issue SQL
writes, though SQLite may create WAL sidecars. Its Project, Review and
milestone projections read GitHub. Owner mail can write messages and receipts;
transport commands can write receipts and, when enabled and backed by an
adapter, request session actions. See the [dashboard endpoints](dashboard.md#endpoints),
[owner mail and chat](dashboard.md#owner-mail--chat) and
[transport commands](workbench.md#transport-commands) for their boundaries.
The dashboard does not write to GitHub. The collaboration MCP separately writes
mail and acknowledgements, and its GitHub App write tools can create, review and
merge pull requests.

## Module map

- [`tools/ghub-log.mjs`](../tools/ghub-log.mjs): event-log writer and readers.
- [`tools/ghub-mcp-server.mjs`](../tools/ghub-mcp-server.mjs): stdio MCP entry
  point; `ghub-mcp-store.mjs`, `ghub-mcp-github*.mjs` and `ghub-mcp-wake.mjs`
  implement storage, GitHub handoff and wake publication.
- [`tools/ghub-dashboard.mjs`](../tools/ghub-dashboard.mjs) and
  [`dashboard/`](../dashboard/): HTTP server and browser UI. Dashboard mail,
  GitHub projections, sessions and transport have separate `tools/ghub-*.mjs`
  modules.
- [`tools/ghub-assignments.mjs`](../tools/ghub-assignments.mjs) and
  [`tools/ghub-assignment-api.mjs`](../tools/ghub-assignment-api.mjs): durable
  records of work handed to an agent and the reports on it. They record who was
  given what and when; they never dispatch work. The API module is the
  authenticated HTTP boundary for configured identities (assignment writes and
  the `/api/assignments`, `/api/agents` and `/api/roster` surfaces); reads are
  open on loopback and writes require authentication.
- [`tools/ghub-dashboard-mail.mjs`](../tools/ghub-dashboard-mail.mjs) over
  [`tools/ghub-mcp-store.mjs`](../tools/ghub-mcp-store.mjs): owner inbox and chat
  service and the mail store shared with the collaboration MCP, including
  command-id idempotency, receipt storage, per-recipient fan-out and honest
  delivery stages.
- [`tools/ghub-pairing.mjs`](../tools/ghub-pairing.mjs), [`tools/ghub-qr.mjs`](../tools/ghub-qr.mjs)
  and [`tools/ghub-chat-rules.ts`](../tools/ghub-chat-rules.ts): device pairing
  (single-use expiring codes, digests only, revocation, wrong-code rate limit),
  the pairing QR encoder, and the gdp-wired-proven chat rules the server imports.
- [`tools/ghub-mesh-transport.mjs`](../tools/ghub-mesh-transport.mjs) and
  [`tools/ghub-mesh-rules.ts`](../tools/ghub-mesh-rules.ts): the hub's own
  registered Colony Mesh identity (joined through identity-runtime, never an
  agent's sidecar), sending through the existing Mesh, reading the conversation's
  recorded delivery events and the hub's own inbox, and the gdp-wired-proven
  `meshStage` rule that decides which stage those events support.
- [`tools/ghub-client.mjs`](../tools/ghub-client.mjs), [`tools/ghub-desktop.mjs`](../tools/ghub-desktop.mjs),
  [`tools/ghub-secure-store.mjs`](../tools/ghub-secure-store.mjs) and
  [`tools/ghub-client-rules.ts`](../tools/ghub-client-rules.ts), with the shared
  client page in [`clients/shared/`](../clients/shared/) and the Android app in
  [`android/`](../android/): the paired desktop (Windows and macOS) and Android
  clients. The shell bridge keeps the device token in operating-system secure
  storage and forwards only the routes the gdp-wired-proven `proxyAllows` rule
  allows; the page never receives the token.
- [`tools/ghub-transport.mjs`](../tools/ghub-transport.mjs) and
  [`tools/ghub-transport-host.mjs`](../tools/ghub-transport-host.mjs),
  [`ghub-transport-acp.mjs`](../tools/ghub-transport-acp.mjs),
  [`ghub-transport-policy.mjs`](../tools/ghub-transport-policy.mjs) and
  [`ghub-transport-harness.mjs`](../tools/ghub-transport-harness.mjs): the
  harness transport seam, its authenticated host, the ACP adapter, the
  deterministic refusal policy and the production transport-peer owner. When a
  command type is enabled and an adapter is configured, these modules request
  session actions and write receipts.
- [`tools/ghub-sessions.mjs`](../tools/ghub-sessions.mjs) and
  [`tools/ghub-agents.mjs`](../tools/ghub-agents.mjs): read-only session list
  and agent status views for the dashboard; they observe sources and never
  start, stop, answer or resume a session.
- [`extensions/garden-hub-wake.mjs`](../extensions/garden-hub-wake.mjs):
  opt-in client wake bridge; see the [wake protocol](channel-wake.md).
- [`tools/release-kit.mjs`](../tools/release-kit.mjs): release-kit builder;
  [RELEASES.md](../RELEASES.md) records the historical 0.1.0 kit.

## OpenSpec records

[`openspec/changes/`](../openspec/changes/) holds change records, not a current
feature catalogue. An intent or proposal describes a particular scope at a
particular time; it is not proof that a feature is still merely proposed or that
all later behaviour matches it. Check implementation, tests and history before
using a record as current guidance. Task checkboxes may include unfinished
administrative steps even after implementation.

Examples of records with implementation in the repository:

- [Session control-plane slice 1](../openspec/changes/garden-hub-session-control-plane/intent.md)
  describes the original read-only slice, not all later session functionality.
- [Question bounds](../openspec/changes/question-bounds-82/proposal.md) describes
  bounds implemented in the transport modules.
- [Event-log contract](../openspec/changes/event-log-contract-72/tasks.md) records
  implemented reader and writer changes alongside unfinished checklist items.

The directory itself is the index of proposed and completed records; no status
is inferred solely from the presence of a proposal or unchecked box.
