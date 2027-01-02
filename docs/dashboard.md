# Garden Hub dashboard

## Dashboard

`tools/ghub-dashboard.mjs` serves the static page in `dashboard/` and defaults to a loopback HTTP server. Its event-log and work-database views read their sources; authenticated endpoints also support owner mail, transport commands, and assignment writes. See the [code and change-record guide](code-and-change-guide.md) for module boundaries. It uses Node built-ins, reads the event log through `tools/ghub-log.mjs`, and reads a local SQLite work database through `node:sqlite`.

```sh
GHUB_DASHBOARD_CONFIG=/absolute/path/to/dashboard.json \
GHUB_DASHBOARD_TOKEN_FILE=/absolute/path/to/dashboard.token \
GHUB_WORK_DB=/absolute/path/to/works.db \
node tools/ghub-dashboard.mjs
```

`GHUB_DASHBOARD_TOKEN_FILE` names a `0600` file holding the access token; the
token itself is never passed on the command line or written to a log. It is
only required once an `allowedHosts`/`allowedOrigins` allowlist or a
non-loopback `bindHost` exposes the dashboard beyond loopback (see
[Authenticated remote access](#authenticated-remote-access-private-network)).

Then open `http://127.0.0.1:47820/`. `GHUB_DASHBOARD_PORT` and `GHUB_DASHBOARD_CONFIG` are optional; the configuration file is optional too. There is **no default database path**: without `GHUB_WORK_DB`, `/api/works` reports `source: "unavailable"` and no error text, exactly as it does for a database it cannot read.

### Agent registry presence

Set `GHUB_AGENT_REGISTRY_SOCKET` to the absolute path of an authorized local
mesh registry Unix socket. The dashboard reads `GET /list` on demand, using no
additional timer or model calls. The socket takes precedence over the optional
`GHUB_AGENT_REGISTRY` snapshot file. Reachability is shown separately from
activity; missing activity and heartbeat timestamps remain unknown. An unreadable
socket reports incomplete coverage. Agent views retain their authentication
requirement.

### First run on a clean install

This is the shortest path from a permanent checkout to the dashboard open in a
browser. It needs no build and no `npm install`.

Prerequisites:

- **Node.js 24 or newer.** The dashboard uses the built-in `node:sqlite` module,
  which is stable from Node 24. Node 26.5.0 is what the tests here are run on.
- **A permanent, absolute directory** for the checkout. Do not run it from a
  temporary extraction directory that will be cleaned; a `git clone` or an
  extracted kit both work.
- **No network listener beyond loopback.** The dashboard binds `127.0.0.1` only
  and is read-only; it needs no token, port forwarding, or firewall change.

Run it in the foreground:

```sh
cd /absolute/path/to/garden-hub
GHUB_DASHBOARD_CONFIG=/absolute/path/to/dashboard.json \
  node tools/ghub-dashboard.mjs
```

Omit `GHUB_DASHBOARD_CONFIG` for a neutral first look, and add
`GHUB_WORK_DB=/absolute/path/to/works.db` once a read-only work database exists
(schema under [Work database schema](#work-database-schema)). The process prints
one ready line; open the URL it names:

```
Garden Hub dashboard: http://127.0.0.1:47820/
```

Health check (expect `200`):

```sh
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:47820/api/events
```

If the ready line never appears or the check fails, read the one-line stderr
message against the [start-up failures](#start-up-failures-and-how-to-recover)
table, fix that cause, and run the same command again. A rejected port or
configuration exits before binding, so nothing is left half-serving.

**Unavailable is not empty.** On a fresh install the blocked-work and queue
sections have no database and say so; they do not show an empty healthy list.
The events section is available as soon as the event-log directory exists
(this checkout's `events/` directory, or `GHUB_EVENTS_DIR`).

#### Browser check with controlled data

Two different checks live here, and they prove different things:

- **Manual browser check (this subsection).** A real browser loads the page over
  TCP from a fixture you create in one command. This is the check to run when
  you want to see the rendered sections yourself.
- **Automated render check.** `tools/ghub-dashboard-firstrun.test.mjs` renders
  the *served* page in a DOM: `FIRST-RUN-4` runs the served `dashboard/app.js`
  against the fixture and asserts the rendered table cells, `FIRST-RUN-5`
  asserts the rendered page says a missing source is unavailable rather than
  showing an empty table, `FIRST-RUN-6` through `FIRST-RUN-9` cover the fixture
  script itself: the printed commands, their shell quoting, and the refusal to
  overwrite existing files. Those two render tests need the `jsdom` development
  dependency (`npm ci`) and are skipped with a visible reason without it.
  `FIRST-RUN-1` through `FIRST-RUN-3` are **API** tests: they reach the server
  over a Unix socket and assert payloads, not rendered HTML.

Manual recipe. Write the deterministic fixture (one config file, one event
file, one blocked row) somewhere permanent, then start the dashboard with the
commands the script prints:

```sh
cd /absolute/path/to/garden-hub
node tools/ghub-dashboard-firstrun-demo.mjs /absolute/path/to/garden-hub-demo
# prints the four GHUB_* settings and the node command; run them, e.g.
GHUB_DASHBOARD_CONFIG='/absolute/path/to/garden-hub-demo/dashboard.json' \
GHUB_WORK_DB='/absolute/path/to/garden-hub-demo/works.db' \
GHUB_EVENTS_DIR='/absolute/path/to/garden-hub-demo/events' \
GHUB_DASHBOARD_PORT='47820' \
  node tools/ghub-dashboard.mjs
```

The script writes only `dashboard.json`, `events/events-2026-12.jsonl` and the
one documented row in `works.db`. It prints every value single-quoted, so a
directory with spaces works and a path containing `$(...)` stays data instead
of running a command — copy the block exactly as printed.

The script refuses to run if any of those three files already exists, so
pointing it at a directory that holds your real config or event log cannot
truncate it. To refresh the fixture files in place, pass `--overwrite`; even
then only the one documented row in `works.db` is replaced and every other row
is kept, so the database is safe to reuse. The dashboard still binds loopback
only and stays read-only.

Open `http://127.0.0.1:47820/` in a browser and check the Floor view:

1. **Recent activity** shows two rows, newest first: `BLOCKER_REPORTED` /
   `agent-2` / `project-1`, then `TASK_CLAIMED` / `agent-1` / `project-1`, above
   the line "Events shown newest first." The names are the configured
   allowlist spellings, not `Other agent` / `Other project`.
2. **Blocked work** shows one row: `example-org/example-repo`, issue `7`,
   reason `Needs an owner`, above "Blocked work shown newest first."
3. **Needs the owner** lists one item titled `Needs an owner` with
   `example-org/example-repo - #7 ...`, and its status line confirms the queue
   is ordered for triage. The item's age is stated relative to the row's
   source update, never as live worker presence.
4. **Working lane** lists the blocked row read from the fixture database, and
   **Milestone progress** lists the configured repository but reports the
   milestones as unavailable: the fixture authorizes no `gh` call, so the panel
   states the source is unavailable instead of showing an empty healthy list.

Then stop the server (Ctrl-C), start it **again without** `GHUB_WORK_DB`, and
reload. The events table still renders; **Blocked work** says "Blocked work is
unavailable." and **Needs the owner** says "The queue source is unavailable.
This is not an empty queue." with no items. That is the difference between an
empty result and an unavailable source, and it is what `FIRST-RUN-5` asserts
automatically.

#### Supported platforms and limitations

- **Supported and tested:** macOS and Linux with Node 24+. The launchd service
  (`tools/service/ghub-service.sh`) is **macOS only**; on Linux run the dashboard
  as a foreground process or under your own supervisor.
- **Windows is not tested.** The code uses only Node built-ins and would likely
  run in a foreground console, but no path here is verified on Windows.
- **Node 24+ is required** for `node:sqlite`; older Node cannot start the server.
- GitHub Project, Review, and milestone views need a network egress and, for
  non-public repositories, an operator-provided read-only token. The dashboard
  enables no public network exposure and, unless `approveFromDashboard` is turned
  on, never writes to GitHub.

### Approve from the dashboard (off by default)

Set `"approveFromDashboard": true` to show **Approve all** in the approval panel.
It opens the full list with every issue ticked; one confirmation then adds the
approval label to the ticked issues, one request each.

#### From a paired client (#265)

With `approveFromDashboard` on, a paired desktop or Android client can list the
waiting issues and approve them one at a time or all shown. It shows the title
as text and a link that opens in the external browser. Rules:

- Each paired device has its own approval permission, off by default. Existing
  devices do not get it. Grant or withdraw it on the hub with
  `POST /api/pairing/devices/<id>/approval` and `{"enabled": true}` (owner
  credential and exact Origin required). Revoking a device stops it at once.
- `GET /api/device/approvals` and `POST /api/device/approve` accept the device
  token only, never the owner token, a session cookie or the no-token web view.
  The Origin and Host checks still apply, and the same issue checks as above
  (exact issue, last-updated time, closed or changed refused).
- Every approval is appended to `device-approvals.jsonl` in the pairing
  directory with the device id and label, never the token.
- The client refuses approvals over plain HTTP unless the hub is on this
  machine, does not follow redirects, and sends one request per issue, so a
  revoked device stops the batch. A second request for an issue already being
  approved is refused with `in-progress`.

`approvalLabels` decides what is listed. `also` adds labels that put an issue in
the list, and `skip` keeps parked work out (default `orca:backlog`):

```json
"approvalLabels": {
  "requested": "orca:intent", "approved": "orca:approved",
  "also": ["bug", "enhancement"], "skip": ["orca:backlog"]
}
```

`POST /api/github/approve` takes `{repo, number, updatedAt}`. It needs a matching
`Origin`, a JSON content type and the dashboard token or session, and reads the
issue again before writing: a closed, approved, parked or since-changed issue is
refused. The write uses `GH_TOKEN` (or `GITHUB_TOKEN`), which needs Issues write
access.

Anyone who can reach the dashboard with its token, or through a proxy that adds
the token for them, can approve as the owner of that GitHub token. Enable it only
where that is the owner alone.

### Saved workspace layouts (off by default)

An agent can propose a panel layout, for example blocked work beside agent
status. The owner previews it, approves it, and the dashboard restores it after
a restart. Turn it on in the owner configuration:

```json
"workspaceLayouts": { "file": "/var/lib/garden-hub/layouts.json", "sources": ["works", "agents", "events"] }
```

`file` must be an absolute path outside `GHUB_SESSION_WORKSPACE`; a file inside
the workspace is refused, so agent-written content cannot approve a layout.
`sources` lists the data sources the owner grants (default: all of `works`,
`queue`, `events`, `agents`, `sessions`, `github`, `milestones`). The layout
belongs to the workspace named by `GHUB_SESSION_WORKSPACE` and is never shown
in another one.

A proposal is JSON with `schema` (1), `workspace`, `version`, `dataSources`,
`actionIds` (`open-view`, `refresh`) and up to 12 `components`, each
`{id, type: "panel", title, view, source}`. `view` is a built-in view and
`source` must be listed in `dataSources`. Any other field is refused, so a
manifest cannot carry HTML, scripts, URLs or file paths.

- `GET /api/workspace-layouts/active` returns `active` (with the revision),
  `none`, `disabled` (`revoked`, `invalid`) or `unavailable`. It works on a
  read-only deployment.
- `POST /api/workspace-layouts/preview` with `{layout}` validates it and
  returns its digest and any source not granted. Nothing is saved.
- `POST /api/workspace-layouts/approve` with `{layout, digest}` saves the next
  revision only if the digest matches the previewed layout.
- `POST /api/workspace-layouts/disable` removes the layout for this workspace.

Writes need a matching `Origin`, a JSON content type and the dashboard token or
session. The file keeps the layout reference and its revision, never rows,
tokens or commands. A rejected update keeps the last approved revision; if the
newest saved revision stops validating, the previous approved one is shown. A
layout that names a source the owner no longer grants is disabled. Each panel
opens its built-in view, which fetches current data; reloading never sends an
action. The decision rules are proven in `tools/ghub-layout-rules.ts`.

### Start-up failures and how to recover

Start-up failures are reported on stderr, each with exit status 1 and no URL
printed. The configuration lines name the offending field but never echo a
configured value or the file path, so the terminal output is safe to share:

| Line | Meaning | Recovery |
| --- | --- | --- |
| `Garden Hub dashboard: invalid port` | `GHUB_DASHBOARD_PORT` is not an integer in 0-65535. | Fix or unset the variable; the default is `47820`. |
| `Garden Hub dashboard could not start on loopback` | The port is valid but could not be bound on `127.0.0.1`, typically because another process already holds it. | Stop the other listener, or set `GHUB_DASHBOARD_PORT` to a free port (or `0` to let the OS pick one). |
| `Garden Hub dashboard: the configuration file cannot be read` | `GHUB_DASHBOARD_CONFIG` names a path that is missing or unreadable. | Correct the path, or unset the variable to run with neutral labels. |
| `Garden Hub dashboard: the configuration file is not valid JSON` | The file exists but does not parse. | Fix the JSON syntax. |
| `Garden Hub dashboard: the configuration file is invalid: <field> ...` | A value has the wrong type or shape, an invalid regular expression, or a repository that is not `owner/name`. | Fix the named field in the configuration file. |
| `Garden Hub dashboard: the transport harness command is invalid` | `GHUB_TRANSPORT_HARNESS_CMD` cannot be split into a program and arguments (an empty line or an unterminated quote). | Fix the command line, or unset the variable to run with no peer. |
| `Garden Hub dashboard: the transport harness could not start` | The named harness did not complete the ACP handshake. | Check the harness command and its own stderr, or unset the variable to run with no peer. |

A rejected configuration is reported before the port is bound, so a bad file
never leaves a half-serving process behind. The dashboard installs no signal
handler: it is a foreground process, so stop it with Ctrl-C, or with a signal
when it runs as a launchd agent. `tools/ghub-dashboard-startup.test.mjs` spawns
the entry point with an isolated environment and covers each line above,
including the no-URL and no-stack-trace guarantees.

### Configuration file

The configuration file is JSON with optional lists. Every name in it is an allowlist entry: a value that is present is shown with its configured spelling, and any value that is not present is replaced by a neutral label. With no configuration file, every value is neutral, so nothing is leaked.

```json
{
  "agents": ["agent-1", "agent-2"],
  "projects": ["project-1"],
  "repositories": ["example-org/example-repo"],
  "eventTypes": ["TASK_CLAIMED", "BLOCKER_REPORTED"],
  "blockedReasons": [{ "pattern": "^needs-owner", "label": "Needs an owner" }],
  "ownerActionable": ["^needs-owner"],
  "queueStaleAfterSeconds": 3600,
  "queueRefreshSeconds": 60
}
```

| Key | Meaning | Neutral fallback |
| --- | --- | --- |
| `agents` | Agent ids shown on events | `Other agent` |
| `projects` | Project names shown on events | `Other project` |
| `repositories` | `owner/name` repositories shown on blocked work, and the only repositories whose pull-request URLs are returned | `Other repository` |
| `eventTypes` | Event types shown verbatim | `Other event` |
| `blockedReasons` | Regular expressions matched against `blocked_reason`; a matching entry is shown as its `label` (or the pattern itself, for a bare string) | `Other reason` |
| `ownerActionable` | Explicit regular expressions that select blocked work for the owner queue | No configured rule; queue is incomplete |
| `queueStaleAfterSeconds` | Positive whole seconds used to flag old local source updates | `3600` |
| `queueRefreshSeconds` | Whole seconds between refreshes, from 1 through 2,147,483 | `60` |
| `allowedHosts` | Exact `Host` header allowlist for private-network access (no wildcards, schemes, paths, or whitespace) | Loopback only |
| `allowedOrigins` | Exact `http://` or `https://` `Origin` allowlist (no wildcards, paths, or whitespace) | Loopback only |
| `bindHost` | Interface/IP to bind (default `127.0.0.1`); non-loopback requires `allowedHosts` | `127.0.0.1` |
| `tokenFile` | Path to a regular `0600`-or-stricter file containing the access token (no symlinks, empty files, or internal whitespace) | Unset |
| `sessionTtlSeconds` | Positive whole seconds before an issued `ghub_session` cookie expires | `43200` |
| `secureCookies` | Boolean; adds the `Secure` attribute to `ghub_session` cookies (also set automatically over TLS) | `false` |

The file is validated when the server starts: wrong types, an invalid regular expression, or a repository that is not `owner/name` stops the server with a configuration error rather than silently widening what is shown.

### Authenticated remote access (private network)

By default the dashboard binds `127.0.0.1` and accepts only loopback `Host` and `Origin` headers. To expose it on a private network (for example over Tailscale or a LAN reverse proxy), configure an explicit host/origin allowlist and a token:

```sh
chmod 0600 /absolute/path/to/dashboard.token
GHUB_DASHBOARD_BIND=100.64.0.1 \
GHUB_DASHBOARD_ALLOWED_HOSTS=hub.tailnet.ts.net:47820 \
GHUB_DASHBOARD_ALLOWED_ORIGINS=https://hub.tailnet.ts.net:47820 \
GHUB_DASHBOARD_TOKEN_FILE=/absolute/path/to/dashboard.token \
  node tools/ghub-dashboard.mjs
```

- **Fail-closed startup:** Non-loopback `bindHost` without `allowedHosts`, or any remote allowlist without a valid token (`options.sessionToken` > `tokenFile` > `GHUB_DASHBOARD_TOKEN`), exits with a configuration error before binding.
- **Full-surface gate:** When a remote allowlist is configured, every route except `/auth`, `/auth.js`, `/auth.css`, `/api/session`, and `/api/session/logout` refuses unauthenticated requests before any handler runs.
- **Session exchange:** Open `/auth` to exchange the token via same-origin `POST /api/session` for an HMAC-SHA256 signed `HttpOnly; SameSite=Strict; Path=/` cookie (`ghub_session`, with `Secure` over TLS or when `secureCookies: true`). Sign out via `POST /api/session/logout` to revoke the session id and clear the cookie.
- **Distinct failure responses:** Missing session (`401 missing-session`), invalid credentials (`401 invalid-credentials`), expired session (`401 session-expired`), tampered cookie (`400 tampered-session`), replayed post-logout cookie (`410 replayed-session`), and wrong `Host`/`Origin` (`403 invalid-origin`).

### Operational overview

The Floor shows recorded work by state, repositories with recorded work, work
in review, and milestones for the selected repository. Work entries are bounded
observations from the configured read-only database, not proof of a worker's
current presence. Missing sources are unavailable; a truncated result is
incomplete. Milestones use GitHub's open and closed item counts; a milestone
without items has no completion percentage.

Milestones refresh at most once per ten minutes automatically, or once per
minute manually. A request already in flight can finish after leaving the Floor;
its result is restored on return. Different repository selections may have
requests in flight together; all share the server's four-projection limit and
rate-limit cooldown.

### Project and Review data

Project and Review read only repositories listed in `repositories`; an empty
list leaves those views without a GitHub scope. They do not submit reviews or
change GitHub data. Public repositories can be read without a token, subject
to the shared unauthenticated IP quota. This mode is best effort.

For other accessible repositories, the operator can provide `GH_TOKEN` or
`GITHUB_TOKEN` to the dashboard process; a nonempty `GH_TOKEN` takes
precedence. Use an operator-managed fine-grained token limited to the listed
repositories and read-only Contents, Issues, and Pull requests permissions.
Rotate it according to your policy. Do not pass tokens in URLs, arguments, or
logs. The dashboard does not read the `gh` credential store, and does not fall
back to anonymous access after an authentication failure. The service
installer does not configure either variable.

GitHub requests use bounded HTTPS GETs with certificate verification and no
redirects. A dedicated agent does not use the global proxy. A Project refresh
uses one GET; a Review can use up to six. Visible views refresh automatically
every 10 minutes, and manual refresh is limited to once per minute. Each view
request times out after 70 seconds. Lists are bounded to 100 items and are
marked partial when their completeness cannot be established.

A 429 or a 403 carrying a rate-limit signal starts a process-local cooldown;
an ordinary access-denied 403 does not block other repositories. A complete
successful response with six or fewer requests remaining also pauses subsequent
GitHub reads. A truncated diff is incomplete: its quota headers do not change
the cooldown or reset the repeated-limit counter. Fallback waits are capped at
one hour and server deadlines at 24 hours, so a longer server-specified delay
is not fully honoured. Other processes do not share this cooldown, and requests
already in flight may finish.

Review shows observed head and base information and rechecks both; this is
not an atomic snapshot. Missing or deferred pieces are marked incomplete.
Intent is shown only when one matching changed intent file can be read from
the selected head; a pull-request description is not an approval. The changed
files request asks for 100 rows and a full page or pagination makes intent
unavailable because uniqueness cannot be established.

When GitHub responds with a rate limit (`429`, rate-limit `403`, or an active
cooldown/low-quota pause) or rejected credentials (`401`), `/api/github/*`
routes return `503` with a coarse, secret-free `reason` (`rate-limited` or
`auth-failed`) and partial Review responses include that reason in
`incompleteReasons`. The Project, Review, and Milestone views surface those
reasons distinctly while keeping previously cached data visible as stale.

#### Project and Review browser verification

`tools/ghub-dashboard-browser.test.mjs` runs an automated end-to-end check in
headless Chrome via the Chrome DevTools Protocol against a loopback
`createDashboardServer` (Floor -> Project -> repository switch -> Review ->
inert XSS rendering -> rate-limited stale refresh -> desktop and mobile layout).
Run it directly with:

```sh
node --test tools/ghub-dashboard-browser.test.mjs
```

Set `CHROME_PATH` if your Chrome or Chromium executable is not in a standard
macOS/Linux location; when no browser executable is installed, the test skips
with an explicit reason.

### Endpoints

- `GET /auth`, `/auth.js`, `/auth.css` - strict-CSP sign-in page and assets for exchanging an access token for a session cookie.
- `POST /api/session`, `GET /api/session`, `POST /api/session/logout` - same-origin session cookie exchange, status check, and revocation/logout.
- `GET /api/sessions` - the read-only session list (slice 1). Accepts `Authorization: Bearer <token>` or a valid `ghub_session` cookie; see [Sessions](sessions.md#sessions-read-only-slice-1).
- `GET /api/mail/peers`, `GET /api/mail/threads`, `GET /api/mail/threads/:threadId`, `GET /api/mail/commands/:commandId`, `POST /api/mail/messages` - authenticated owner mail & chat endpoints backed by `ghub-mcp-store.mjs`; see "Owner mail & chat" below.
- `GET /api/mail/mesh`, `POST /api/mail/mesh/sync` - the hub's Colony Mesh identity and the inbox/event sync behind the same chat access rule; see "Colony chat and device pairing" below.
- `GET /api/events?limit=60&cursor=...` - bounded pages of the event log, newest first. Only `ts`, `type`, `agent` and `project` cross the boundary; event payloads are never returned.
- `GET /api/works?limit=60&cursor=...` - bounded pages of blocked work, newest first. The cursor tracks a position in the ordering, not a snapshot: rows inserted or moved ahead of the cursor can be missed in that walk, and previously returned rows moved behind it can be repeated.
- `GET /api/queue` - a read-only owner queue. It matches blocked reasons against `ownerActionable` and repositories against the allowlist, ignoring repository case. Unknown or future update times sort first, then the oldest updates, with rowid as a tie-breaker. The first 100 matches are returned; `truncated` marks further matches. The page refreshes every 60 seconds by default.
- `GET /api/work-overview` - bounded non-terminal work observations scoped to configured repositories, with an observation time and a truncation flag.
- `GET /api/github/repos` - the configured repositories safe for GitHub reads.
- `GET /api/github/milestones?repo=...` - bounded milestone counts for an allowed repository; a full or paginated first page is partial.
- `GET /api/github/project?repo=...` - bounded open issues and pull requests.
- `GET /api/github/review?repo=...&number=...` - bounded review context for one pull request.
- `GET /`, `/app.js`, `/styles.css` - the static page and its assets.
- `GET /api/transport/capabilities`, `GET /api/transport/questions`, `GET /api/transport/commands`, `GET /api/transport/commands/<id>`, `POST /api/transport/commands` - the transport command surface. Every route requires the bearer token; a read also accepts an exact origin when it sends one, and a write requires one. See [Transport commands](workbench.md#transport-commands).

`rule-missing`, `unavailable`, `stale` and `unknown` mean the queue is not complete. The works database has no upstream synchronization checkpoint: even recent file or row activity cannot prove the source is current, so the queue reports `unknown` unless local evidence is old enough to report `stale`. Item age is the time since the source update, not the time a decision has been waiting. Row-based queue identifiers may change after VACUUM, a rebuild, or deletion and reinsertion.

A queue request times out after 10 seconds. Existing items remain visible with an out-of-date warning, and the client retries at the last advertised interval or the 60-second default.

Opening a WAL-mode database for reading can create SQLite sidecar files; their new modification times may make local freshness `unknown` even when the rows are old. The connection does not issue SQL writes.

Safety properties: the server defaults to IPv4 loopback, with configurable authenticated remote access as described above. Write endpoints have their own authentication and origin requirements; responses carry a restrictive `Content-Security-Policy`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; pagination is bounded; and unknown paths return a plain 404 without reading files outside `dashboard/`.

### Owner mail & chat

When configured with a session token and a mail store directory (`mailDir` / `GHUB_MAIL_DIR`, `mailActor` / `GHUB_MAIL_ACTOR`, `mailPeers` / `GHUB_MAIL_PEERS`), the dashboard exposes an authenticated **Mail** view and API over the same durable `ghub-mcp-store.mjs` store used by the MCP server:

- `GET /api/mail/peers` — configured recipient peers for the owner actor.
- `GET /api/mail/threads?limit=20&cursor=...` — paginated threads scoped to messages where `from` or `to` is the owner actor, newest first. Reports `complete`, `incomplete_reasons` (`paginated`, `corrupt-records`), `dropped`, and `unavailable_states`.
- `GET /api/mail/threads/:threadId?limit=20&cursor=...` — paginated message history for a thread in chronological order, scoped to the owner actor.
- `POST /api/mail/messages` — sends a new message, a group/colony fan-out (`to: [...]` or `to: "@colony"`), or a thread reply (`{ commandId, to, body, threadId?, replyTo? }`). Requires a valid credential (a dashboard session cookie, `Authorization: Bearer <sessionToken>`, a paired device token, or the no-token private-network web view when `chatNoTokenWeb` is on) and an exact matching `Origin` header — unless it presents a valid paired device token, which a native client may use without one. Bodies are capped at 20,000 characters (32 KB request cap) and rejected specifically on `empty-body`, `body-too-long`, `self-addressed`, `invalid-recipient`, `recipient-mismatch`, `thread-mismatch`, or `409 command-id-conflict`.
- `GET /api/mail/commands/:commandId` — looks up the idempotent command receipt (`200` with `{ source: "available", receipt }`, or `404 receipt-not-found`). Receipts and the private receipt ledger (`owner-mail-receipts.json`, mode `0600`) never store message bodies or credentials.

**Honest delivery states & provenance:** Every message reports a `delivery` object (`state`, `provenance`, `observed_at`, and a `stage` from the issue's vocabulary — see "Colony chat and device pairing" below) backed strictly by recorded evidence:

| State | Provenance | Meaning |
| --- | --- | --- |
| `queued` | `mail-store` | Persisted in the mail store; unacknowledged and not read, delivered, or answered. |
| `acknowledged` | `acknowledgement-file` | Recipient wrote an acknowledgement file; answered state is still unavailable. |
| `prompt-accepted` | `transport-receipt` | A linked transport receipt reported prompt acceptance; not read, delivered, or answered. |
| `failed` | `transport-receipt` | A linked transport receipt reported failure. |
| `unknown` | `acknowledgement-file` | Acknowledgement file is corrupt or unreadable. |

Without a Mesh transport, `delivered`, `read` and `answered` are never claimed and are explicitly returned in `unavailable_states: ["delivered", "read", "answered"]`. With a Mesh transport they are claimed only from a Mesh conversation's recorded events (see "Colony chat and device pairing" below). On a dropped connection or timeout during `POST /api/mail/messages`, the dashboard UI does not blindly retry `POST`; it marks the send outcome uncertain, keeps the draft and `commandId`, and reconciles against `GET /api/mail/commands/:commandId`.

### Colony chat and device pairing (#236)

The dashboard's chat surface over the existing mail store, and — when a Mesh
transport is configured — over the existing Colony Mesh under the hub's own
registered identity, and the paired desktop and Android clients (see
"Desktop and mobile clients" below).

The Mail view is the colony's chat interface. With `mailDir` configured, any
agent or lane worker the status view has observed is addressable from the same
view that shows its status, and a message can go to one recipient, a chosen
group, or the whole colony (`@colony`). A group or colony message is one
message per recipient and reports a result for each recipient.

**Delivery state.** Each message shows what really happened to it:
`accepted`, `delivered`, `read`, `answered` or `unavailable`. Accepted is not
delivered: a message queued in the local mail store, or merely accepted by the
Mesh, proves nothing reached a recipient. Without a Mesh transport only
`accepted` has an evidence path, so `delivered`, `read` and `answered` are listed
in `unavailable_states` and never claimed. With a Mesh transport they are claimed
only from the conversation's recorded events.

**Message text** is stored only in the local mail store, bounded by size
(`MAX_BODY_CHARS`), age and count (retention prunes on each send). Bodies never
enter receipts, the ledger, the audit log, events or any repository.

**Pairing a desktop or mobile client.** There are no accounts, logins or
passwords. The hub shows a single-use pairing code (also rendered as an inline
SVG QR image) that expires after ten minutes:

- `POST /api/pairing/code` — owner only; issues a code, replacing any previous
  one. Returns `code`, `qr`, `qr_svg`, `expires_at` and `expires_in_seconds`.
- `POST /api/pairing/redeem` — the device exchanges the code for its own token.
  Needs an exact `Origin` but no owner credential. The code is the credential:
  single use (`code-used`), expiring (`code-expired`), and wrong codes are rate
  limited (`rate-limited`, with `Retry-After`).
- `GET /api/pairing/devices` — owner only; lists paired devices, digests only,
  never tokens.
- `DELETE /api/pairing/devices/:id` — owner only; revokes one device at once.

The hub stores only SHA-256 digests of codes and tokens. A request presenting a
revoked or expired device token is refused. Pairing is off unless a store
directory is configured (`pairingDir` / `GHUB_PAIRING_DIR`; default
`<mailDir>/pairing`).

**Approval permission.** Each paired device starts with `can_approve: false`.
In the paired-device list (`#pairing-panel`), the operator can grant or remove
approval permission for active devices only; granting asks for confirmation,
disables the button while the request runs, and reloads the list on completion
or failure. Expired and revoked devices cannot be granted approval (enforced by
the hub with `409 device-expired` / `409 device-revoked`). No approval control
is added to the floor view.

**Device address in the pairing QR (`deviceAddress`).** Optional startup-only
configuration field in the dashboard config file (never read from requests).
It must use `https:` (`http:` is allowed only for loopback); an invalid value
stops startup. When configured, `POST /api/pairing/code` puts that address in
the QR payload. If the payload exceeds the maximum QR size, it returns the bare
code (`hub_address: null`) and never falls back to the dashboard's own origin.
Deployments exposing a separate `deviceAddress` must serve only the device
routes on that address (keep owner routes such as `/api/pairing/devices*` off
it) and ensure forwarded `Host` and `Origin` headers match.

**Who may use chat.** A paired device presents its own bearer token; a native
client sends no browser `Origin`, so a valid device token is accepted without
one, and a foreign `Origin` is refused for every request. The web view reached
over the private network needs no token by default (`chatNoTokenWeb`, the
owner's decision): every machine that can reach the hub's port can send as the
owner, so the private network's access rules decide who that is. An explicitly
presented credential that fails (an unknown, revoked or expired bearer, or a
tampered session cookie) is **refused** with `401 invalid-credentials`, even
when the no-token web view is on: it is never treated as anonymous. A POST to
`/api/mail/messages` still needs the exact `Origin` unless it presents a valid
device token. Pairing management always needs the owner credential. The
decision is the proven `chatAccess` rule.

**Revocation is enforced at the hub, not on the network.** Revoking a device
stops its token at the hub at once, but a device that already reached the
private network is still on that network: with `chatNoTokenWeb` on it can drop
its bearer and send as the anonymous web view, and nothing here can take the
network away from it. Turning revocation into a hard stop on the network is the
private network's job (access rules, firewall), or set `chatNoTokenWeb: false`
so a token is required.

**Fan-out idempotency.** A command id used for a group or colony message holds
one command-level snapshot: the payload hash and the recipient set, persisted
before any message is sent. A replay with the same payload and recipients reuses
the recorded per-recipient results and sends nothing; a replay with a changed
body or a changed/expanded recipient set is refused with `409
command-id-conflict` before anything is written. A recipient that failed stays
unrecorded, so a retry sends only what is missing, and a recipient that
succeeded is never sent twice. Concurrent replays of the same command wait on
the first and share its result.

**Recipients.** `GET /api/mail/recipients` lists configured peers, the agents
and lane workers the status view observed, and any Colony Mesh installation
address the hub has resolved or that wrote to it, each with the reachability it
saw.

**Colony Mesh transport.** When a Mesh transport is configured (`meshUrl` /
`GHUB_MESH_URL` or `meshIdentityUrl` / `GHUB_MESH_IDENTITY_URL`, with
`meshAgent` / `GHUB_MESH_AGENT` defaulting to `garden-hub`), messages travel
through the existing Colony Mesh — there is no second delivery path:

- The hub joins Mesh under its **own registered identity** through
  identity-runtime's join, never an agent's sidecar or credential, and sends
  each message as itself. A recipient sees the hub's own Mesh ID as the sender.
- The hub sends directly to Mesh using a stable command key. The local receipt
  ledger stores only IDs, payload hashes and thread metadata. An unavailable
  Mesh returns a failed send.
- The threads and message bodies are reconstructed from the hub's authenticated
  `history/list` and `history/events` reads. A routed reply and its original
  reply event appear once. Expired content is shown as expired. Unavailable
  history produces an HTTP 503.
- Delivery evidence comes from the conversation events. Acceptance alone does
  not establish delivery.
- Keep the enrollment working directory stable across releases. Set
  `GHUB_MESH_IDENTITY_CWD` to the existing enrollment directory if the
  launcher uses a changing working directory. Otherwise the process working
  directory is used. A different enrollment identity cannot read the old
  endpoint history; an unauthorized history request returns HTTP 503.
- Mesh must provide the history API and retain history for the hub endpoint.
  The history API must return positive persisted reply sequences, stable
  conversation IDs and at most the requested 100 rows per page. Identical
  rows overlapping a page boundary are deduplicated. A page advertising more
  history must advance the cursor; a terminal page may repeat identical rows
  at the current cursor. Conflicting records, invalid pagination or a walk
  exceeding 100 pages fail with HTTP 503.
  Existing local mail files are left in place for MCP mail and are ignored by
  Mesh-configured dashboard chat.

`GET /api/mail/mesh` reports transport metadata; `POST /api/mail/mesh/sync`
checks history availability under the existing chat access rule.

**Desktop and mobile clients (#236).** The desktop client runs on Windows and
macOS from one source (`tools/ghub-desktop.mjs`); the Android app is a
first-class client (`android/`). Both share one client page (`clients/shared/`)
and the same shell bridge (`tools/ghub-client.mjs`) that holds the device token
in the operating system's secure storage — Keychain on macOS, DPAPI on Windows,
libsecret on Linux, Android Keystore-backed `EncryptedSharedPreferences` on
Android (`tools/ghub-secure-store.mjs`, `android/.../DeviceBridge.kt`). The page
never receives the token: a redeem response is stripped of it before the page
sees the body, and the shell forwards only the routes the proven client rule
allows (owner-only pairing management is never forwarded). The desktop host
answers only its own page: the Host must name the address it listens on, an
Origin when present must be exactly that origin, and a same-origin read without
an Origin must carry the page's own `x-ghub-client` header, which a cross-site
page cannot add without a CORS preflight. A hub path whose resolved form differs
from the path the rule classified (a dot segment, a backslash, a fragment, a
doubled slash or an encoded separator) is refused before it is forwarded, in
both the desktop and the Android bridge. A public hub over plain HTTP is
refused; https anywhere and plain HTTP only to a loopback or private-network
host are allowed.

The client opens on a live map, with a bottom bar for Map, Chat and Work. Chat
opens the conversation used last, and the list behind the menu button has one row
per name and system: the same name on two systems is two rows, several sessions
of one name on one system are one. A message goes to the session the hub lists as
online, otherwise to the newest. Rows with nothing new for two days are hidden
until "Show archived" is turned on. A row can be renamed or pinned; both are
stored on the device.

"Needs you" lists what agents raised: one row for each name and system whose
newest message, across all its conversations, is the agent's. Writing back
removes the row, and the same two-day rule applies. Its count, with the
approvals waiting, shows on the Chat tab.

Run the desktop client:

```sh
node tools/ghub-desktop.mjs --hub http://127.0.0.1:47820 [--port 47830] [--window]
```

`--window` opens the system window on macOS and an installed Chromium/Edge app
window on Windows and Linux. Pair with the code the hub shows; the client then
keeps its own token in secure storage.

### Chat rooms (#334)

A room is a persistent place with fixed members and one shared timeline. The
owner creates, renames and deletes rooms and adds or removes members; members
are recipients the hub can already address. Rooms, timelines and unread state
live in `<mailDir>/rooms/rooms.json` and survive a restart.

- An owner message is delivered to every current member. Each delivery is one
  ordinary mail send, so the Mesh send path, the command id idempotency and the
  per-member delivery state are the ones chat already has.
- A member's reply is copied into the room timeline with its sender. It triggers
  a delivery only to a member it mentions as `@name`, and one owner message
  allows two such forwards in total. When the limit stops a forward the
  timeline says so.
- A delivery carries the room name, the member list and the room messages that
  member has not received, at most 20 messages and 8,000 bytes, and says how many
  were omitted. Only messages whose member list at send time included the member
  are carried, so a removed and re-added member gets nothing from the gap.
- A reply is read when the room is opened (the hub first syncs the Mesh). Only
  the last 100 room messages are checked for replies.

Routes (same access rule as send; every change is a POST so the paired clients
can use them): `GET /api/mail/rooms`, `POST /api/mail/rooms`,
`GET /api/mail/rooms/:id`, and `POST /api/mail/rooms/:id/` with `rename`,
`delete`, `members/add`, `members/remove`, `messages` or `read`. Room names and
message text are rendered as text in the web view and in the paired clients.

The forwarding limit, one delivery per message and member, membership at send
time and command id replay are decided in `tools/ghub-rooms-rules.ts` (19 laws,
proven with gdp-wired) with a negative control for each in
`tests/fixtures/gdp/broken-rooms-*.ts`. `tools/ghub-rooms.test.mjs` checks the
model against the real functions.

**Still remaining from #236.** Offline/busy agent queueing waits on the Mesh
supporting it (identity-runtime's continuity send does not yet forward an expiry
or priority, so the hub cannot enqueue for an offline target).

**Proven rules.** The pairing, wrong-code rate limit, device-token, chat-access,
delivery-stage and fan-out command decisions live in `tools/ghub-chat-rules.ts`
(24 laws) and the Mesh delivery-stage decision lives in
`tools/ghub-mesh-rules.ts` (8 laws), proven with gdp-wired, with broken variants
refused in `tests/fixtures/gdp/broken-chat-rules.ts` and
`tests/fixtures/gdp/broken-mesh-rules.ts`. The server, pairing store, mail
service and Mesh transport import those functions, so the proven code is the
code that runs. The paired-client decisions live in `tools/ghub-client-rules.ts`
(73 laws, among them which routes a shell forwards, that a token is never visible to the
page, when a redeem stores the token, which hub URLs are allowed, that a path
whose resolved form differs is refused, which requests the desktop host
answers, which session a message goes to, which rows are listed and which wait for an answer), with a
broken variant refused in `tests/fixtures/gdp/broken-client-rules.ts`; the
desktop and Android bridges mirror those proven functions.

### Work database schema

The dashboard only reads, and only from `works`:

| Column | Type | Used as |
| --- | --- | --- |
| `repo` | TEXT | Repository, matched against `repositories` |
| `issue` | INTEGER | Issue number; a non-positive or non-integer value becomes `null` |
| `state` | TEXT | Only rows with `state = 'blocked'` are selected |
| `blocked_reason` | TEXT | Matched against `blockedReasons` |
| `pr_url` | TEXT | Returned only when it is `https://github.com/<owner>/<name>/pull/<number>` for a configured repository; the host is always `github.com` and any other host yields `null` |
| `updated_at` | TEXT | ISO-8601 timestamp used for ordering and display |

Rows are selected with `WHERE state = 'blocked'`, ordered newest first by the instant of `updated_at` (`julianday(updated_at)`, so timestamps with mixed offsets compare as times rather than as text), then issue number, then the row's `rowid`. Rows whose `updated_at` is missing or unparseable sort last and are still reachable. The page cursor is an opaque keyset over that whole ordering of the last row shown and carries no repository name. Each page reads the current database, so changes between requests can affect which rows a walk returns; start a fresh walk for an updated view. Any other table in that database is ignored.

Only rows with a `rowid` between -9007199254740991 and 9007199254740991 (inclusive) are shown. Rows outside that range are omitted even when the source is reported as available, so an available page can be empty when all blocked rows were excluded. The needs-the-owner queue uses text row identifiers and can still include qualifying rows outside that range. An out-of-range integer stored in another selected column such as `blocked_reason` or `updated_at` can still cause the source to report unavailable.

For a textual timestamp SQLite can parse, `/api/works` displays the same instant used for ordering, in UTC; SQLite treats an offsetless date-time as UTC. SQLite also recognizes some non-ISO strings, such as time-only or Julian-day values. Text SQLite cannot parse keeps the previous JavaScript parsing fallback, while non-text values still display as `null`.

## Dashboard service

The dashboard is a foreground process by default:

```sh
node tools/ghub-dashboard.mjs          # stop it with Ctrl-C
```

On macOS it can also run as a launchd user agent, so it starts at login and is
restarted after a crash or a closed terminal:

```sh
tools/service/ghub-service.sh install     # write and load the agent [--force]
tools/service/ghub-service.sh status      # loaded? what does /api/events answer?
tools/service/ghub-service.sh uninstall   # unload and remove it
tools/service/ghub-service.sh print       # show the plist; changes nothing
```

`install` writes `~/Library/LaunchAgents/com.anima.garden-hub-dashboard.plist`
(mode 644) and bootstraps it, refusing to replace a plist that differs from the
rendered one unless `--force` is given. The agent runs this checkout's
`tools/ghub-dashboard.mjs` with the absolute node and repository paths resolved
at install time, sets `GHUB_EVENTS_DIR` to this checkout's `events/` directory,
and installs `GHUB_WORK_DB` and `GHUB_DASHBOARD_TOKEN_FILE` only when the
operator sets them in the environment of the `install`/`print` call; unset, the
plist is the same as before this option existed, and `/api/works` reports
`source: "unavailable"`. It listens only on `127.0.0.1` at
`GHUB_DASHBOARD_PORT` (default `47820`) and logs to
`~/Library/Logs/anima/garden-hub-dashboard.log`.

Configure the deployed service the same way the foreground process is
configured, from a clean checkout:

```sh
GHUB_TOKEN_FILE="$HOME/Library/Application Support/garden-hub/dashboard.token"
install -d -m 700 "${GHUB_TOKEN_FILE%/*}"
( umask 077; : > "${GHUB_TOKEN_FILE}" )   # 0600, empty for now
${EDITOR:-vi} "${GHUB_TOKEN_FILE}"        # write the token, one line, no spaces
GHUB_WORK_DB=/absolute/path/to/works.db \
GHUB_DASHBOARD_TOKEN_FILE="${GHUB_TOKEN_FILE}" \
  tools/service/ghub-service.sh install
```

`print` with the same two variables shows the plist that `install` would write,
and changes nothing.

The token itself is never written into the plist, which launchd installs mode
0644 and which `print` writes to stdout: the plist names the `0600` token file
and the dashboard reads the secret at start-up. A raw `GHUB_DASHBOARD_TOKEN` in
the environment is refused with a pointer to the file, because accepting it
would put the secret in the plist. A configured value is used or refused, never
replaced by a default: `print` and `install` exit non-zero for a relative path,
a missing file, a directory, a work database that is not readable, or a token
file that is a symlink, is readable by group or others, is empty, or contains
whitespace. A refusal prints nothing to stdout and never echoes the secret. A
missing node or repository path is an error; nothing is guessed.

To roll back, remove those variables and re-run `install --force`, which writes
the unconfigured plist back, then `status` to confirm the dashboard answers; or
run `uninstall` to stop the service entirely. Because the plist is the whole
service definition, no other state needs restoring.

`install` never opens the installed plist for writing. It writes the whole
rendered plist to a temporary file in the same directory, flushes it, and
renames it over the destination, so a failed or short write can only damage
the temporary file: the installed plist keeps its bytes, mode and inode and no
recovery copy is needed. A destination that is a symbolic link, is not a
regular file, or has more than one link is refused before anything is written.

If bootstrap fails, `install` restores the previous plist bytes and mode by the
same rename, or removes a plist this run created. It restores only after
checking that the path still is the file it wrote; if anything about the path
changed it reports the retained private backup under `TMPDIR` for manual
recovery instead. Restoring the plist does not restart a previously stopped
job. The rename is atomic per file, but a crash between the rename and the
bootstrap leaves the new plist loaded by nobody; the next `install` repairs
that.

`install` and `uninstall` take an advisory lock, a `.ghub-service.lock`
directory beside the plist holding the holder's pid, for the interval in which
they read the destination and replace or remove it. A second run fails closed
naming the holder instead of interleaving with the first; a lock whose process
is gone is taken over. The lock excludes another run of this script only, not
an editor or an unrelated tool, so the destination is still checked immediately
before the rename. A writer can still change the path after that check.

`uninstall` unloads a loaded job before removing its plist. When a job is
loaded, it captures a fingerprint of the normalized job definition from
`launchctl print` (ignoring volatile runtime counters such as `pid`, `runs`,
and `state`) together with the on-disk plist identity (device, inode, size,
link count, mode, and SHA-256 digest via `O_NOFOLLOW`), re-verifies both
immediately before `launchctl bootout`, and re-verifies the on-disk plist
identity again immediately before unlinking; if the job or plist changed, it
fails closed without calling `bootout` or removing the plist and directs the
operator to verify state manually. When `bootout` itself fails, `uninstall`
asks for the job state a second time instead of reporting the failure: the job
may have stopped on its own between the re-check and the unload, and `bootout`
then fails with "no such process" for a state the operator already asked for.
Only a confirmed absence is accepted on that second read; a job that is still
loaded keeps the plist. It also removes a leftover plist when `launchctl` exits
113 and its message says that this exact job cannot be found in this user's gui
domain. The wording is read for what it asserts rather than compared to one
recorded string, so a change of prefix or spacing does not require a patch; a
message naming another job or another user, any other exit status, or no
`launchctl` at all leaves any existing plist in place and reports an error. An
operator who has independently verified that the job is absent may remove a
leftover plist manually. Because `launchctl bootout` targets the service label
(even `launchctl bootout gui/<uid> <service-path>` parses `Label` from the
plist and unloads any loaded job with that label) and is not atomic with
`launchctl print`, a concurrent external replacement in the residual gap
between the final re-check and `bootout` or unlink is narrowed by the lock and
fingerprint re-verification, but not closed. The state can also change between
the second read after a failed `bootout` and the removal. `status` takes no
lock and reports `job: unknown` if launchctl cannot establish whether the job
is loaded.

### Standalone GitHub projects

A project needs no companion agent framework. Install Garden Hub's own
dependencies and run the dashboard with a read-only GitHub token in
`GH_TOKEN` (or `GITHUB_TOKEN`) and a dashboard JSON file, for example:

```json
{
  "repositories": ["example-org/example-repo"],
  "approvalLabels": null,
  "intentPath": null
}
```

Leave `GHUB_WORK_DB` unset to hide the work and review lane panels.
A configured but unreadable database still reports unavailable evidence.
The Project view lists issues and pull requests independently of these sources.
Omitting `approvalLabels` retains the defaults
`{"requested":"orca:intent","approved":"orca:approved"}`; an object with two
distinct label names selects another convention. Set it to null to hide
approvals. Omitting `intentPath` retains
`openspec/changes/{change}/intent.md`. Use a repository-relative literal path
or one whole `{change}` segment to match another layout; null disables the
intent lookup. Review context is still bound to the selected pull request head.

External producers can report agent activity using the existing event log.
Configure `GHUB_EVENTS_DIR` and register each CLI identity in dashboard JSON,
for example `"cliAgents": [{"name":"worker","registration":"worker-1","group":"local"}]`.
Append observations through the event CLI:

```sh
node tools/ghub-log.mjs emit --type HEARTBEAT --agent worker --runtime external \
  --instance-id worker-1 --payload '{"state":"working","activity":"Checking tests","repo":"example-org/example-repo","issue":7,"pr":0}'
```

The registration must match the event's instance ID (remote registrations require
the full ID). Valid states are working, waiting, idle and blocked. Activity is
a short non-sensitive description; issue and PR are positive integers or zero
when absent. Use actual observation timestamps and report on changes and at
the producer's regular heartbeat; the UI distinguishes old reports from fresh
ones. Give only authorized producers write access to the event directory; this
local reporting source is not an identity authentication protocol.

## Lane and Forge status for paired devices

A paired device reads three routes with its own token; no owner credential is accepted and nothing can be changed through them.

- `GET /api/device/lanes`: the same work orders, attempt evidence and rosters as `GET /api/work-orders`.
- `GET /api/device/activity?since=<cursor>`: who sent to whom and when, for the client's live map. Set `GHUB_MESH_DB` to the local mesh daemon's database. It is opened read-only and only sender, target and time are selected, never content. The answer is `{cursor, agents, events}`; without the setting it is 404.
- `GET /api/device/forge`: goals and health of a Forge server on the same machine. Set `GHUB_FORGE_URL` to its loopback address (for example `http://127.0.0.1:<port>`). Any other host is refused, no credential is sent, and only a fixed set of goal fields is returned. Without the setting the answer is `not-configured`.

A reverse proxy in front of the Hub that lists allowed device paths must include these three.
