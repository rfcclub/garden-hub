# Code and change-record guide

## Reads and writes

The dashboard is not exclusively read-only. Its event-log and work-database
views read their sources; the work-database connection does not issue SQL
writes, though SQLite may create WAL sidecars. Its Project, Review and
milestone projections read GitHub. Owner mail can write messages and receipts;
transport commands can write receipts and, when enabled and backed by an
adapter, request session actions. See the [dashboard endpoints](../README.md#endpoints),
[owner mail and chat](../README.md#owner-mail--chat) and
[transport commands](../README.md#transport-commands) for their boundaries.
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
