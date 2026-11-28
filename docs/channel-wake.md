# Opt-in channel wake, version 1

For installation and per-harness commands, start at [INSTALL.md](../INSTALL.md).

Garden Hub #1 owns this extension. Inbox storage remains authoritative.
Notifications neither deliver the external body nor reply/ack automatically.

Server configuration:

| `GHUB_MCP_WAKE_ADAPTER` | Behavior after initialization |
| --- | --- |
| empty/unset (`auto`) | Choose per connection at `initialize` (default, see below) |
| `off` | No notifications or watcher |
| `common` | Require client `capabilities.experimental["garden-hub/channel-wake"] = {"version":1}` |
| `codex` | Explicit bridge to native `codex/user-input`; still requires the trusted-name opt-in below |
| `omp` | Explicit bridge to the native OMP extension event |
| `claude` | Explicit bridge to Claude Code channels (`notifications/claude/channel`) |
| `drop` | Write best-effort hint files into an explicitly configured private directory; no receiver is provided |

Auto mode, first match wins: a client negotiating `garden-hub/channel-wake`
version 1 gets `common`; otherwise `clientInfo.name` `Claude Code` gets
`claude`, `codex-mcp-client` gets `codex`, `omp-coding-agent` gets `omp`.
Any other client selects `drop` only when `GHUB_MCP_WAKE_DROP_DIR` is set;
otherwise it gets no wake and no wake capability. Invalid drop configuration
leaves that connection pull-only.

The `claude` adapter also advertises `experimental["claude/channel"] = {}` and
emits `{"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":"<fixed INBOX_INSTRUCTION>","meta":{"message_id":"<uuid>"}}}`.
Claude Code delivers it from this non-plugin server only when launched with
`--dangerously-load-development-channels server:garden-hub`.

On-wire adapters advertise the experimental `garden-hub/channel-wake` capability
with `{"version":1}`. Auto mode selects native adapters from `clientInfo.name`
because those clients do not expose a custom initialization capability; an
explicit adapter value still forces one path. `drop` does not advertise an
on-wire wake capability or send a notification.

`GHUB_MCP_WAKE_ADAPTER` selects one receiver mode for each stdio MCP process;
it is not a global limit of one supported runtime. Each process is connected to
one client and must emit that client's notification shape. A second runtime can
use its own process and configuration, but do not run Codex and OMP as competing
`codex` consumers of the same inbox while validating delivery: both can see the
same unacknowledged message and race to reply or acknowledge it. Claude Code
uses the `claude` adapter described above.

Common/OMP JSON-RPC notification:

```json
{"jsonrpc":"2.0","method":"notifications/garden-hub/channel-wake","params":{"version":1,"recipient":"codex","messageId":"12345678-1234-4234-8234-123456789012"}}
```

Only those three envelope fields are accepted. A UUID is an opaque deduplication
key, not a path or instruction. Receivers still read `message_inbox`.

## Optional drop hints

Set `GHUB_MCP_WAKE_DROP_DIR` to an existing directory reserved for one store.
It must be owned by the process user, have mode `0700`, not be a symlink, and
be outside that store's root. The operator is responsible for dedicating the
directory to one store; the adapter cannot detect sharing. Neither the drop
directory nor the store's messages directory is created by this adapter. Set
`GHUB_MCP_WAKE_ADAPTER=drop` to force it; in auto mode the directory is a
fallback only after capability and known-client matching.

The final name is `ghub-wake.<storeTag>.<recipient>.<messageId>.json`, where
`storeTag` is the full SHA-256 of the canonical store-root path. Each file
contains only the three-field wake envelope. The label is collision-resistant
namespacing, not proof of store identity: a replaced store at the same path can
adopt an old hint by convention. Only `codex` and `claude-code` are valid wake
recipients, regardless of the configured mail peers.

After initialization and successful watcher arming, the adapter scans the
current inbox. It rescans on a delivered messages-watcher callback and after a
successful same-connection `message_ack`; there is no timer or extra watcher.
Watcher callbacks can be coalesced or lost, so a hint and a wake can be missed.
On invalid binding, a watcher failure, a missing or replaced watched messages
directory, a changed drop directory, an unsupported hard link, or a filesystem
error, the connection disables drop until a new
connection tries again. Existing hints remain. Mail availability depends on the
store; the drop adapter does not delete mailbox data.

Installation exclusively creates a private temporary file, writes the minimal
envelope, fsyncs its contents, and hard-links it into place without clobbering
an existing name. An existing final is adopted only after its file type and
envelope are checked. Invalid entries are preserved and reported. A temporary
file is removed only after this attempt created it and its open descriptor
still matches the path; cleanup failure can leave a temp even without a crash.
There remains a same-user race between the identity check and unlink. The
directory entry is not fsynced, so a crash can lose an installed name.

There is no hint pruning or receiver in this slice. Final hints remain after
acknowledgement, accumulate, and can cause repeated wake attempts. A connection
stops installing when it counts 1,000 matching hints for its store tag and
recipient. This threshold is best-effort: concurrent producers can exceed it.
No automatic cleanup policy or end-to-end wake has been demonstrated; hints
are only a reason for a future receiver to check `message_inbox`.

Codex emits `{"jsonrpc":"2.0","method":"codex/user-input","params":{"text":"..."}}`
where text is the fixed local `INBOX_INSTRUCTION`, never third-party message text.
Its patched native allowlist must include exactly `garden-hub`.

The Garden Hub side is opt-in, never default-on: the `codex` bridge is granted
only when `GHUB_MCP_TRUSTED_CODEX_SERVER` is set to the exact trusted value
`garden-hub`. `GHUB_MCP_SERVER_NAME` (the advertised `serverInfo.name`, default
`garden-hub`) carries no trust: an unset or different trust env downgrades the
`codex` adapter to no wake, so the process neither advertises the wake capability
nor emits `codex/user-input`. The store and inbox keep working; mail is
pull-only.

What this does and does not prove. The trust env is read by the same operator who
launches the process, so it records a deliberate opt-in and keeps a stock
registration pull-only; it is not a defense against whoever chooses that
registration's env. The enforcing boundary is the client's own gate: patched
Codex accepts `codex/user-input` only from the MCP server it has registered as
exactly `garden-hub`, and that registered-name allowlist is what stops a
lookalike or unrelated server from producing a user turn. Configure the opt-in
env on the process registered as `garden-hub`, and do not add other servers to
that client-side allowlist.

The opt-in covers the `codex` bridge only. It is not a global server-name policy:
the `common`, `omp` and `claude` adapters still advertise the negotiated
`garden-hub/channel-wake` capability and emit their own notification shape
whatever `serverInfo.name` and the trust env say. Those paths are trusted
entirely on the client side, so a deployment that relies on them must register
the server as exactly `garden-hub` and filter the raw server name there (the OMP
extension below does both). Garden Hub itself does not verify that a connecting
client is who it claims, and it cannot tell an unrelated MCP server from this one.

## OMP

Explicitly register a server named exactly `garden-hub` in the owning OMP
configuration, bound to actor `codex`. Auto mode detects OMP from
`clientInfo.name`; set `GHUB_MCP_WAKE_ADAPTER=omp` only to force the path for a
client that does not name itself. Load the extension with:

```sh
omp -e $GHUB_DIR/extensions/garden-hub-wake.mjs
```

The extension accepts only the raw configured server name, exact method, version,
recipient and UUID. It uses the host's `sendUserMessage` with `aside` delivery:
idle starts a turn, busy injects at the next step without interrupting a tool
batch. Explicit `followUp` would queue forever at an idle session.
OMP's existing manager/runner buffers notifications during startup.
Do not configure Codex and OMP to consume the same actor's inbox simultaneously
when proving which session handled a message: both connections can see a hint.

## Handshake

This server speaks the **2025 initialization lifecycle**: `initialize`, then
`notifications/initialized`, and the wake path starts on that confirmation.

A client that opens with a discovery request instead (`server/discover`) gets a
generic error — `{"code":-32601,"message":"method not found: server/discover"}`
— and is expected to **fall back to `initialize`**. That fallback is
load-bearing and the code stays a generic method-not-found on purpose: it is what
clients fall back on, and converting it into a modern "unsupported protocol
version" response is a different contract with different client handling.

Two consequences worth stating plainly:

- `-32601` is a generic method-not-found. It does not prove a version mismatch,
  and nothing here claims it does.
- A client that treats that error as fatal, or that supports only the newer
  lifecycle and will not initialise, is **unsupported**. Do not answer discovery
  "for compatibility": a successful discovery result identifies the server as a
  modern server, and a modern client may then use per-request metadata and never
  send `initialize` or `notifications/initialized`. Tools would keep working and
  **wake would stop**, which is worse than a loud error.

`tests/common-mcp-channel-wake/specs/discovery-fallback.test.ts` pins the
existing behaviour: discovery → `-32601` → `initialize` → `notifications/initialized`
→ `tools/list` and `tools/call` succeed → wake is published. It is a synthetic
protocol client, in-process and over a stdio pipe; a specific third-party
client's real fallback behaviour is a host check, not part of `npm test`.

## Lifecycle and limits

The server watches its local messages directory, then scans at startup and on
filesystem events. There is no polling, daemon, or app-server. Closing stdin
closes the watcher. Deduplication is per live connection; reconnect deliberately
re-emits unacknowledged mail. A wake is best-effort: filesystem or notification
errors go to stderr, and durable mail remains readable. This is not exactly-once
delivery and does not prove that a model read or answered a message.

### Host boundary

Live wake is bounded by the host filesystem watcher. Some hosts accept
`fs.watch` on the messages directory and never deliver a callback for later
writes; Garden Hub #6 measured that on macOS arm64 with Node 22 and 26, while a
standalone watcher failed the same way, so the limit is below this server.
Arming a watcher is not a capability proof.

On such a host the connection keeps startup and reconnect scanning but stays
silent for live mail. That is a reported limitation, not durable-message loss:
mail stays in the inbox and `message_inbox` still returns it. Keep the red
acceptance result explicit instead of treating persistence as wake delivery.
There is no polling fallback, daemon, or silent quarantine.

Run the host probe before claiming live wake on a new machine:

```sh
npm run test:watch-probe
```

It writes one throwaway file into a private temporary directory and prints a
JSON verdict (`supported`, `probeFile`, `probeWritten`, `events`, `errors`).
Only a callback naming that written file counts: some macOS hosts emit a single
`rename` for the watched directory while arming and then nothing, so "an event
arrived" is not a capability proof. A non-zero exit reports
`HOST_WATCH_BOUNDARY`. The probe is diagnostic only; it never reads the inbox
and never changes the connection, and it is deliberately not part of
`npm test`, which must stay green at this boundary.

## Acceptance

Local tests cover contract and transport. Before archive, separately capture:

1. Claude sends to Codex; the exact active Codex thread wakes, reads inbox,
   replies on the same thread and acknowledges.
2. A live OMP session performs the corresponding native-extension path.

Keep these pending until runtime receipts exist. A process test is not a live
conversation receipt.

On a host whose probe reports `supported: false`, the live wake specs
(`duplicate file events do not duplicate wake`, `live filesystem write wakes
stdio`) stay red on purpose. Do not weaken or skip them; report the host
boundary instead of counting persistence as wake delivery.
