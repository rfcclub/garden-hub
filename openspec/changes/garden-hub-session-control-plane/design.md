# Design: session control-plane backend (slice 1)

## Approval and baseline

This record implements only the slice-1 scope agreed on issue #56. It reads an
existing local source, adds one authenticated `GET` route and a separate
projection module, and changes no running agent. Later slices are separate
intents and pull requests. No reused code is copied from the reference projects
below; only their public ideas are named, and their MIT licence is checked
before any code is adopted (none is in this change).

## Reference map

| Capability | Reference idea used | What is deliberately not copied |
| --- | --- | --- |
| Session list and state with provenance | reflex: agents keep running in their own terminal, the product observes and never wraps them in an SDK; heddlework: the harness stays authoritative for its own state and the workspace projects it | No `reflexd` daemon, no terminal multiplexer integration, no session migration between machines, no phone pairing. |
| Pending questions and permission prompts | reflex: a waiting-question inbox answered from an edge rail or phone | Not implemented in slice 1. No inbox, no answering route, no policy park. |
| Interrupt and resume | reflex: sessions can move and be controlled from a rail | Not implemented in slice 1. No signal is sent to any process. |
| Changes view | reflex/Rex: a terminal front end beside the work | Not implemented in slice 1. No workspace is read or diffed. |
| Terminal attach | Rex: a GUI terminal on Ghostty; reflex: the real terminal UI is the product | Not implemented in slice 1. No PTY, no stream, no input. |
| Deterministic policy layer | reflex: a thin policy layer blocks a fixed list of destructive commands deterministically before any model sees them | Not implemented in slice 1. No command passes through this host yet, so there is nothing to refuse. |
| Authenticated host, loopback, exact origin | heddlework: a loopback-by-default web host with pairing tokens and an origin allowlist; #23: idempotent command ids with receipts | The foundation from #23 is not yet merged. Slice 1 ships its own bearer-token check on the one new route; it does **not** claim command receipts or the shared transport seam, and the loopback `Host`/`Origin` pattern check is explicitly **not** authentication. |

Rex was read only as a landing page and is treated as a pointer, not a source of
fact. Nothing above was run or measured for this change.

## Slice-1 architecture

`tools/ghub-sessions.mjs` is a projection module; `tools/ghub-dashboard.mjs`
calls it from one `GET /api/sessions` route after the existing checks.

- **One neutral adapter.** `createEventLogSessionSource({ dir })` wraps the
  existing append-only JSONL event log. The interface is `{ id, read() }`, where
  `read()` resolves to `{ observedAt, records }` or rejects when the source is
  disconnected. A different harness-backed source can implement the same shape
  without touching the projection or the route.
- **Stable, namespaced ids.** A session id is `"<source>:<digest>"`, where the
  digest is the first 32 hex characters of the SHA-256 of the source's own
  identifier. The source identifier never crosses the boundary, and the same
  session keeps the same id across reads.
- **Provenance on every state.** Each session carries `provenance: { source,
  kind, observed_at, complete, reason }`. `kind` is `reported` when a record
  stated the state and `observed` otherwise. `observed_at` is the instant of the
  last record applied. `complete` is false whenever the state cannot be trusted
  (stale, no usable time, no identifier).
- **Honest degradation.** A source whose newest applicable record is older than
  the staleness window reports `source: "stale"` and every session state becomes
  `unknown` — a stale `done` is not a confirmed `done`. A record with no
  `instance_id` is never folded into another session; it is surfaced as one
  `unknown`, incomplete session with `id: null`. A read that throws, or an
  answer missing `records`, reports `source: "unavailable"` with an empty list
  and `complete: false`; that is not a trusted empty list.
- **Ordering.** Records are ordered by their own `ts`, ties broken by the stable
  `event_id`, so an out-of-order write cannot regress a state. A record stamped
  more than a minute in the future is ignored as evidence about the present.
- **No sensitive data.** The projection copies only an allowlisted field set.
  The event payload (where prompts, transcripts and paths live) is never read,
  and an unconfigured harness name is replaced with the neutral label
  `Other harness`. Agent names do not cross this route at all.

## Authentication (slice 1)

The route reads a bearer token from the `Authorization` header and compares it in
constant time against a token configured out of band (`GHUB_DASHBOARD_TOKEN`, or
a test-injected option). Missing or wrong token is `401`. When no token is
configured the route answers `503` with the unsupported-capability list, because
there is no authenticated host yet; it never serves sessions unauthenticated.

An `Origin`, when present, must be loopback **and** carry the same port as the
request `Host`, so `http://127.0.0.1:9999` against a `Host` on `:7000` is
rejected. This is origin discipline, not authentication. The shared host and
receipt contract from #23 remains the intended foundation and is not replaced
here; this route is designed to be removed or re-based onto it when #23 lands.

## Unsupported disclosure

`GET /api/sessions` always includes an `unsupported` array naming `answer`,
`interrupt`, `changes` and `terminal` with `status: "unsupported"`, so a client
shows them as unsupported rather than silently absent.

## Tests

`tools/ghub-sessions.test.mjs` speaks HTTP over a Unix socket in a temporary
directory (the existing dashboard pattern; it needs no TCP port). It covers:
two sessions of the same agent, a missing identifier, a stale source,
out-of-order events, a disconnecting source, an unconfigured harness name,
payload/path non-disclosure, the unsupported list, missing and wrong tokens, no
configured token, an origin with the wrong port, a non-loopback origin, the
GET-only rule, and that unrelated routes are unchanged. These were written RED
first; without the module the suite fails 11 of 13.

The DOM/browser walkthrough acceptance criterion is **not** satisfied by this
change: this sandbox has neither the `jsdom` dev dependency (no network to
install it) nor a headless browser that can start (its socket directory cannot
be created). The browser walkthrough against controlled data must be performed
where that toolchain is available before slice 1 is called complete.

## Rollback

The change adds one module and one route and changes no data. Removing the
route, the module and its test from a built artifact restores the previous
dashboard exactly; the event log is only read.
