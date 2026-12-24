# Sessions

## Sessions (read-only, slice 1)

`tools/ghub-sessions.mjs` projects agent sessions from the existing append-only
event log, behind a neutral adapter interface (`{ id, read() }`). The dashboard
serves them at `GET /api/sessions`; nothing is started, stopped, answered or
resumed.

Each session reports `id`, `harness`, `workspace`, `state`, `liveness`,
`attention` and `provenance`. A session id is `"<source>:<digest>"`, where the
digest is derived from the source's own identifier so the raw identifier never
crosses the boundary. The event log carries no workspace label, so `workspace`
is `null` rather than a guess.

`state` is derived from two separate facts, each reduced on its own axis:

| axis | question it answers | `observed_at` follows |
| --- | --- | --- |
| `liveness` | is the process working, and when was that last observed | the newest record that stated an outcome (`working`, `done`, `stopped`) |
| `attention` | is the owner being waited on, and since when | `since` is the **first** unresolved block, never rewritten by later activity; a live card reports its own |

A probe declares its wait answer on `sessions[].attention`, and the spelling is
part of the contract: a denial is `{ open: false }`. An absent `attention` key
and `null` both mean the question was not answered, and the row reports
`attention` as unproven rather than as "nobody is waiting" — `null` carries no
evidence of looking, so it cannot rule a wait out (#137).

That gap is a statement about **the row**, not about the declaration, so it is
decided after the merge: when a record for the same session already proves a
wait is open — or the probe's own second declaration for it does — the row
reports that wait and the `attention` gap is gone, while the class and the age
keep their own gaps unless the row itself proved them. So `attention: null`
beside a fresh `BLOCKER_REPORTED` reads `waiting`; an unanswered declaration
never rules a wait out, but neither can it hide one the row can prove.

A denial is an answer about *now*, so it also closes a wait that only a record
opened: a record is evidence that a wait existed at its instant, not that it
still does, and an answered card must not read `waiting` for the life of the
session (#165). An unanswered declaration is not a denial and closes nothing.
When the declaration reports a live wait, its `kind`, `summary` and `since` are
the row's; an older unresolved block may keep the row `waiting` when the probe
said nothing, but it does not lend the live card its age (#167).

`state` is `waiting` whenever an attention item is open, whatever the process is
doing — a session that keeps heartbeating while it waits on its owner is both
working and waiting, and a heartbeat is not an answer. Otherwise `state` is its
liveness. A `done` liveness closes an attention item, and so does the probe's
explicit denial: a session that ended is no longer waiting for anyone, and a
probe that looked and saw no card is answering about now. This split is why the
fields exist: folding both facts into one ordered reduction let a later
heartbeat erase a block, so a
parked session read `working` for as long as it was parked, and a wait older
than the staleness window collapsed to `unknown` — a nine-hour wait was
guaranteed to be shown as a dead session.

Staleness follows the same split, and the two answers are different:

- the row is as fresh as its newest fact of *any* kind (`stale`), so a session
  whose only fact is its own block is a current row rather than a stale one;
- `liveness.stale` speaks only about liveness, and is `true` when no liveness
  was ever reported — a row parked since it started has no liveness to be stale.

Neither lets an open wait expire: the age of a wait is information to display,
not evidence that the fact lapsed.

A session is identified by `(source, instance_id)`, never by `instance_id`
alone. One page may carry records from more than one source, and two harnesses
may each legitimately use `"1"`: those are two sessions, and the row's
`provenance.source` names which one it belongs to. Which sources a page speaks
for is reported at page level as `sources`; a single-source projection is
`[adapterId]`. The page's own adapter id is always declared, so a source that
carries no per-record `source` keeps the single-source behaviour unchanged.

Hosts may pass `sessionSources` to `createDashboardServer` as an array of
independent adapters with unique IDs instead of supplying a single
`sessionSource`. Each adapter owns its records and declarations. The dashboard
waits up to five seconds for each concurrent read. A conflicting source label
is counted as unreadable. A failed adapter does not discard other adapters'
rows. Without either option the dashboard continues to read the event log.
The command-line launcher does not discover or connect external readers.

The result of `read()` can include a top-level `read` flag for the adapter
itself. A successful read, including an empty result, uses `true`. For
compatibility, omitting the flag also counts as success. An explicit `false`
marks the read as failed. Any other value, including `null` or the string
`"false"`, means the adapter's coverage is unknown.

A composite adapter reports each declared child in `source_status: [{ id, read }]`.
A missing, invalid or conflicting child status means unknown. Entries for
undeclared IDs or the adapter's own ID are ignored.

Failed and unknown reads preserve valid session rows but set `complete: false`.
A failed read adds `source-read-failed` to `incomplete_reasons`. An unknown
read adds `source-read-unknown` and appears as `read: null` in the page's
`source_status`. Unavailable responses omit `sources` and `source_status`.

`provenance` carries the `source`, a `kind` of `reported` or `observed`, the
`observed_at` time and whether the observation is `complete`. Honest degradation
is the rule:

- a source whose newest record is older than the staleness window (900 seconds
  by default, `sessionStaleAfterSeconds`) reports `source: "stale"`. Liveness
  that cannot be confirmed as recent becomes `unknown` — a stale `done` is not a
  confirmed `done` — while an open attention item stays `waiting`, because the
  wait is a fact about the owner that activity cannot age out;
- a record with no session identifier is never merged into another session; it
  appears once as an `unknown`, incomplete session with `id: null`;
- a record whose `source` the page never declared is not folded into any other
  session: it keeps its own row, with the state it reported and
  `provenance.reason: "undeclared-source"`, and the page goes `complete: false`.
  Dropping the row would hide the very session that most needs attention, so the
  row is shown and the page refuses to vouch for it. A source label that is not
  a name (a path, a sentence) never crosses the boundary at all;
- a source that cannot be read reports `source: "unavailable"` with an empty
  list and `complete: false` — never a trusted empty list.

The list has a reading order, and the cap follows it. Both used to be decided by
the raw session identifier: the rows were sorted by the source's own key and
then sliced, so the order the owner read was the sort order of a digest and the
cap dropped whichever rows the hash happened to put last — the row that most
needed an answer was exactly as likely to be cut as an idle one.

The order is a total order, so the same page orders the same way on every read:

1. a source the page declares outranks one it never vouched for, so truncation
   can never let an undeclared row displace a trusted one;
2. then `waiting` before `working` before `done`/`stopped` before `unknown`;
3. then the instant the rank is read by — a wait is read by how long it has
   waited, so the **oldest** wait reads first, while every other rank is read
   newest first;
4. then the row id, purely as a tiebreak, never as the order itself.

An instant that was never reported sorts last in both directions: an unknown age
cannot claim to be the oldest wait or the newest sighting.

`limit` (200 by default) caps by that order, and the page reports what it
withheld as `dropped`:

| field | meaning |
| --- | --- |
| `total` | how many rows the cap withheld, exactly |
| `by_state` | how many of them by the `state` each reported |
| `ids` | the withheld rows' opaque ids, up to 50 of them |
| `ids_truncated` | `true` when the 50-name bound withheld names; a withheld row that has no id is counted in `total`/`by_state` and does not raise this |

An untruncated page reports `total: 0` with empty `by_state`/`ids` rather than
omitting the field, so a client never has to guess whether silence means "nothing
was dropped" or "this build does not count drops". `ids` is bounded on purpose: a
source far larger than the cap must not be able to turn attribution into the
largest field on the page, and `total` stays exact past the bound so the loss is
never under-reported. A withheld row is named in the same opaque id a shown row
carries, so a reader can follow it across pages without a raw identifier
crossing the boundary.

Only an allowlisted field set is copied. Event payloads (prompts, transcripts,
paths) are never read, and an unconfigured harness name becomes
`Other harness`.

### Owner attribution (experimental, disabled by default)

Ordinary messages remain unverified. No executor or live owner channel is
enabled. The following interfaces are for an isolated, reviewed host only.

1. Provision a single owner credential out of band. Pin its ID, COSE public
   key, RP ID and HTTPS origin in an independent deployment policy
   (`acceptCredential`). Require audited hardware protection and enrollment
   evidence. User verification and single-device flags alone cannot prove
   this. Synced or backup-eligible credentials are refused.
2. In a protected Hub service, use `createAuthority` in
   `tools/ghub-owner-relay.mjs` with a private persistent SQLite path,
   Hub Ed25519 signing key, audience and receiver public key map. Bootstrap
   with a short-lived SHA-256 digest of a random 32-byte base64url capability.
   Call `enroll` locally once. No replacement or recovery API is exposed.
3. Retain the result of `begin` server-side. Display `confirmation(pending)`
   through `showConfirmation` in `tools/ghub-owner-confirm.mjs` on the pinned
   owner origin. Only pass a successful assertion with the original pending
   record to `issue`. Protect this route against framing, script injection
   and cross-site submissions. Never log assertions, instructions, capabilities,
   tokens or private keys.
4. `listen` exposes only confirmation on ephemeral IPv4 loopback. Pin the
   port via trusted configuration for `transport`. Under a separate receiver
   principal, protect its own Ed25519 key and pin the Hub public key. Inject
   `verifier(client, resolveAction)` as MCP's `ownerAttributionVerifier`.
   Resolve the exact operation from trusted local state independently of the
   sender. A positive result is attribution only. An executor must apply its
   own policy and bind execution to that same immutable operation.

Protect the ledger against deletion and rollback. A restored snapshot may
revive spent grants. Disable verification and rotate trust before recovery.
Lost responses require fresh authorization. Synthetic tests do not establish
real device custody, host isolation or live owner acceptance.

See `docs/owner-attribution-acceptance.md` for the separate hardware acceptance procedure and required evidence.

### Optional local Reasonix session reader

Set all three environment variables on the dashboard process to add one local runtime alongside the event log. Leave all three unset for the event log alone.

- `GHUB_REASONIX_PORT` selects a TCP port on IPv4 loopback.
- `GHUB_REASONIX_RUNTIME_ID` selects one runtime explicitly.
- `GHUB_REASONIX_TOKEN_FILE` names a private regular file (0600 or stricter) containing a separate runtime bearer token. The dashboard also needs its own token. Restart after rotating credentials.

The server reads status and inbox only after dashboard authentication. It rejects redirects. A missing endpoint leaves the other endpoint's evidence visible with incomplete coverage.

## Agent lifecycle signals (#215)

`tools/ghub-agent-signals.mjs` defines version 1 of the report a harness sends
when its state changes: `session_started`, `issue_accepted`, `pr_opened`,
`revision_started`, `revision_pushed`, `pr_merged`, `available`,
`waiting_input`, `resumed`, `completed`, `disconnected` and `heartbeat`.

- A report carries `event_id`, `producer_id`, `agent_id`, `session_id`, `kind`,
  `seq` and `observed_at`. Repo, issue or PR number, `head_sha` (revisions) and
  `merge_sha` (merges) are required where the kind needs them. `order_id` and
  `attempt` are both present or both absent, so a session with no order is valid.
  `actor` is kept apart from `pr_author`. Any other field rejects the report, so
  prompts, transcripts, command arguments and credentials have no place to go.
  A report is at most 1024 bytes; the label is `[a-z_]{1,40}`.
- `signalFromOperation` builds a report only from a confirmed host result
  (`ok: true`). A failed push or merge emits nothing.
- `available` is idle. It never opens a blocker or asks the owner for anything.
  A heartbeat never changes state: it cannot clear a wait or imply work.
- State is kept per producer and session. A repeated `event_id` is a no-op, a
  lower `seq` or an earlier `observed_at` cannot undo newer state, and the start
  of a state is kept while the state stays the same. `observed_at` more than five
  minutes ahead of receipt is clamped to receipt time and flagged.
- The latest snapshot rides on the existing sidecar heartbeat
  (`attachToHeartbeat`). Nothing sends a separate message, wakes an agent or
  adds a timer, and no model is called. A snapshot with no heartbeat for 90
  seconds reads `stale`; its state does not change. After a reconnect only the
  latest snapshot exists; intermediate reports are not replayed.

How a producer opts in: list it in the store's `producers` with the agent ids
it may speak for. A **local** producer is named by the host channel (the socket
owner sets `local: true`). A **remote** producer sets `remote: true`, stores
the SHA-256 hex of its token as `token_sha256`, and sends the token as the
channel credential. A report whose producer or agent does not match is rejected.

## Structured log fallback for non-reporting harnesses (#216)

`tools/ghub-agent-signal-log.mjs` derives activity from logs a harness already
writes, in one format: `ghub-activity-jsonl/1`. Each line is one JSON object
using the #215 field names. `kind` and `observed_at` are required; `session_id`,
`event_id`, `seq`, `order_id` with `attempt`, repo, issue and PR fields are
optional. Any other field drops that record, so chat and raw tool output are
never ingested.

- Only sources the operator lists are read:
  `{ id, producer_id, agent_id, paths: [oldest ... newest] }`. Producer and agent
  come from that config, not from the log. Paths must be absolute regular files.
  Symlinks and directories are refused. Nothing scans directories, checks
  processes or uses file modification time. Files are opened read-only.
- Each file is read from its end, at most `maxBytes` (64 KiB) and `maxRecords`
  (200) per source. A cut first line and an unfinished last line are ignored.
- A repeated event (a second read, or a rotated file that overlaps the live one)
  appears once. Without an `event_id`, one is derived from the line.
- Missing fields stay `null`. `observed_at` is kept as written.
- Coverage per source is `ok`, `incomplete` (missing rotated file, truncation,
  malformed or partial lines), `stale` (newest record older than 10 minutes, or
  no valid records) or `error` (nothing readable). Valid observations are kept in
  every case. An `error` source gives no observations, and `summarizeActivity`
  reports `unknown`, never idle or zero activity.
- Like #215, no caller wires this to the heartbeat yet. Stateful rules: this is a
  stateless reader, so there is no gdp-wired law; the LOG-1 to LOG-10 node tests
  cover it.
