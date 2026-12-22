# Garden Hub

<img src="docs/assets/banner.svg" alt="Garden Hub: a local-first control plane for coding agents working side by side" width="100%">

A small, local-first control plane for people who run several coding agents side by side. It has four independent parts, all plain Node.js with no runtime dependencies:

- **`tools/ghub-log.mjs`** - an append-only JSONL event log (`emit` and `tail`), one file per month, with a validated schema.
- **`tools/ghub-mcp-server.mjs`** - a local stdio MCP server for two jobs: durable threaded messages between named peers, and GitHub pull request handoff (watch, create, poll, review, merge).
- **`tools/ghub-dashboard.mjs`** - a local-first dashboard that reads the event log and work database and provides authenticated write surfaces, configured by a JSON allowlist file.
- **`extensions/garden-hub-wake.mjs`** - an opt-in wake-up bridge so a client can notice a new inbox message.

See [INSTALL.md](INSTALL.md) for setup, [docs/channel-wake.md](docs/channel-wake.md) for the wake protocol, and the [code and change-record guide](docs/code-and-change-guide.md) for module boundaries and OpenSpec records.

## Event log

```sh
node tools/ghub-log.mjs emit --type TASK_CLAIMED --agent agent-1 --payload '{"task":"example"}'
node tools/ghub-log.mjs tail --agent agent-1 --limit 20
```

Events are validated (`event_id`, `ts`, `type`, `agent_id`, `payload` are required) and appended atomically to `events-YYYY-MM.jsonl` in the store directory.

## Collaboration MCP

The server uses Node built-ins and the local, already-authenticated `gh` CLI for read-only GitHub calls. Write calls (`pr_create`, `pr_review`, `pr_merge`) run as the calling agent's own GitHub App: the installation token is minted inside the tool, used for that one call, and never returned, logged or passed through the model session. The server stores no credentials; it reads the App id and private key file named by the client registration. Read-only calls (`pr_watch`, `pr_poll`, `github_identity`) never mint a token.

```sh
codex mcp add garden-hub \
  --env GHUB_MCP_ACTOR=codex \
  --env GHUB_MCP_PEERS=codex,claude-code \
  --env GHUB_MCP_STATE_DIR=/absolute/path/to/shared-inbox \
  -- node /absolute/path/to/garden-hub/tools/ghub-mcp-server.mjs

claude mcp add garden-hub \
  -e GHUB_MCP_ACTOR=claude-code \
  -e GHUB_MCP_PEERS=codex,claude-code \
  -e GHUB_MCP_STATE_DIR=/absolute/path/to/shared-inbox \
  -- node /absolute/path/to/garden-hub/tools/ghub-mcp-server.mjs
```

Restart the affected client sessions after registration. Each client is bound to its own actor by `GHUB_MCP_ACTOR`, so a tool argument cannot claim to be the other peer. A message is kept while the peer is offline. PR watches are polled while an MCP client is running; there is no daemon or webhook.

The configured actor selects the App that writes to GitHub, so an agent cannot write as its peer. Read-only calls still use the host `gh` login, which does not distinguish one client from another. Review and merge therefore take the caller identity from the configured App (`GHUB_MCP_GITHUB_APP_SLUG`), not from the host login: an approval from the PR author is refused, and an approval whose App identity cannot be resolved is refused instead of falling back to the host login.

### GitHub App identity

Each agent's MCP registration names its own GitHub App:

```sh
--env GHUB_MCP_GITHUB_APP_ID=1234 \
--env GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE=/absolute/path/to/app-private-key.pem \
--env GHUB_MCP_GITHUB_APP_SLUG=my-agent-app
```

Optional: `GHUB_MCP_GITHUB_APP_INSTALLATION_ID` skips the per-repository installation lookup. The App installation needs **Contents: write** and **Pull requests: write**. `github_identity` reports which App a write call will use, plus the required permissions, and never returns a token. When the App is not configured or minting fails, write calls fail with an error naming what to configure or which permission is missing; they never fall back to the host `gh` login. Commits pushed by the agent should use the App noreply identity printed by `github_identity` (`<app-id>+<slug>@users.noreply.github.com`) so the PR and its commits share one author.

### Commit identity

A repository can carry one agent's `user.name`/`user.email` in its shared git
config, and every linked worktree resolves it unless the worktree overrides it.
An agent who then commits without passing `-c user.email=...` is recorded as
whoever last wrote that config, and the work is credited to the wrong agent on a
public repository.

`tools/ghub-commit-identity.mjs` closes that trap. Each worktree *declares* the
identity it commits as, and the installed hooks refuse any commit that would
carry a different one:

```sh
node tools/ghub-commit-identity.mjs declare --name "my-agent[bot]"   # uses your GHUB_MCP_GITHUB_APP_* settings
node tools/ghub-commit-identity.mjs install                           # owner action, once per repository
```

- The declaration is written to `git rev-parse --git-path
  ghub-commit-identity.json`, which is inside that worktree's own git directory
  (`.git/worktrees/<name>/`). It is per lane, untracked, and needs no
  `extensions.worktreeConfig`.
- `install` writes three hooks into the repository's *common* hooks directory:
  `pre-commit`, `prepare-commit-msg` and `applypatch-msg`. One is not enough.
  Git runs no `pre-commit` for a merge, a cherry-pick, a revert or a rebase
  pick — exactly the operations that would carry the shared config's identity —
  while `prepare-commit-msg` runs for all of them and `--no-verify` does not
  skip it; the patch backends (`git rebase --apply`, `git am`) run only
  `applypatch-msg`. Every worktree is covered, including ones added later.
- `install` never replaces a hook it did not write, and it checks all three
  paths before writing any of them, so a foreign hook on one name cannot leave a
  half-installed guard behind. `core.hooksPath` pointing somewhere else is
  reported instead of being silently bypassed, an empty `core.hooksPath` (which
  makes git run no hook at all) is refused, and a relative `core.hooksPath` is
  resolved against the worktree's toplevel, the way git resolves it, not against
  whatever directory the command happened to run in.
- The check reads `git var GIT_AUTHOR_IDENT`/`GIT_COMMITTER_IDENT`, so an
  identity passed with `-c` or reported through the environment is seen exactly
  as the commit would use it.
- A `@users.noreply.github.com` address must carry its **numeric** app id. A
  check on the `+<slug>[bot]` suffix alone would accept a different app that
  happens to share the slug shape.
- A missing, unreadable or malformed declaration refuses the commit. The
  committer must equal the declaration in name and email — that is the agent
  acting now, and it is what a merge, cherry-pick or rebase would otherwise take
  from the shared config. An author passed with `--author` may not name another
  App's numeric uid.
- Replay operations (`cherry-pick`, `rebase`) expose the original author to the
  hook only on the conflicted path: on a clean replay, git reports the lane's
  configured author in `GIT_AUTHOR_IDENT`, whereas on a conflicted `--continue`
  git reports the preserved author. When `CHERRY_PICK_HEAD`,
  `rebase-merge/author-script`, or `rebase-apply/author-script` is present,
  the check accepts that exact preserved author while still requiring the
  committer to match the lane declaration and refusing forged `--author` values.
- `check` reports what is declared and what the commit would carry; `show` and
  `uninstall` are available for inspection and rollback.

### PR safety

`pr_merge` fails closed until a prior `pr_poll` observed a non-author approval for the current head and base. It refuses a stale approval, unresolved review threads and current change requests, then passes the expected head SHA to GitHub's merge command. The server relays review text supplied by the calling agent; it does not write review text itself.

## Dashboard

`tools/ghub-dashboard.mjs` serves the static page in `dashboard/` and defaults to a loopback HTTP server. Its event-log and work-database views read their sources; authenticated endpoints also support owner mail, transport commands, and assignment writes. See the [code and change-record guide](docs/code-and-change-guide.md) for module boundaries. It uses Node built-ins, reads the event log through `tools/ghub-log.mjs`, and reads a local SQLite work database through `node:sqlite`.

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
  never writes to GitHub and enables no public network exposure.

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
- `GET /api/sessions` - the read-only session list (slice 1). Accepts `Authorization: Bearer <token>` or a valid `ghub_session` cookie; see "Sessions" below.
- `GET /api/mail/peers`, `GET /api/mail/threads`, `GET /api/mail/threads/:threadId`, `GET /api/mail/commands/:commandId`, `POST /api/mail/messages` - authenticated owner mail & chat endpoints backed by `ghub-mcp-store.mjs`; see "Owner mail & chat" below.
- `GET /api/events?limit=60&cursor=...` - bounded pages of the event log, newest first. Only `ts`, `type`, `agent` and `project` cross the boundary; event payloads are never returned.
- `GET /api/works?limit=60&cursor=...` - bounded pages of blocked work, newest first. The cursor tracks a position in the ordering, not a snapshot: rows inserted or moved ahead of the cursor can be missed in that walk, and previously returned rows moved behind it can be repeated.
- `GET /api/queue` - a read-only owner queue. It matches blocked reasons against `ownerActionable` and repositories against the allowlist, ignoring repository case. Unknown or future update times sort first, then the oldest updates, with rowid as a tie-breaker. The first 100 matches are returned; `truncated` marks further matches. The page refreshes every 60 seconds by default.
- `GET /api/work-overview` - bounded non-terminal work observations scoped to configured repositories, with an observation time and a truncation flag.
- `GET /api/github/repos` - the configured repositories safe for GitHub reads.
- `GET /api/github/milestones?repo=...` - bounded milestone counts for an allowed repository; a full or paginated first page is partial.
- `GET /api/github/project?repo=...` - bounded open issues and pull requests.
- `GET /api/github/review?repo=...&number=...` - bounded review context for one pull request.
- `GET /`, `/app.js`, `/styles.css` - the static page and its assets.
- `GET /api/transport/capabilities`, `GET /api/transport/questions`, `GET /api/transport/commands`, `GET /api/transport/commands/<id>`, `POST /api/transport/commands` - the transport command surface. Every route requires the bearer token; a read also accepts an exact origin when it sends one, and a write requires one. See "Transport commands" below.

`rule-missing`, `unavailable`, `stale` and `unknown` mean the queue is not complete. The works database has no upstream synchronization checkpoint: even recent file or row activity cannot prove the source is current, so the queue reports `unknown` unless local evidence is old enough to report `stale`. Item age is the time since the source update, not the time a decision has been waiting. Row-based queue identifiers may change after VACUUM, a rebuild, or deletion and reinsertion.

A queue request times out after 10 seconds. Existing items remain visible with an out-of-date warning, and the client retries at the last advertised interval or the 60-second default.

Opening a WAL-mode database for reading can create SQLite sidecar files; their new modification times may make local freshness `unknown` even when the rows are old. The connection does not issue SQL writes.

Safety properties: the server defaults to IPv4 loopback, with configurable authenticated remote access as described above. Write endpoints have their own authentication and origin requirements; responses carry a restrictive `Content-Security-Policy`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; pagination is bounded; and unknown paths return a plain 404 without reading files outside `dashboard/`.

### Owner mail & chat

When configured with a session token and a mail store directory (`mailDir` / `GHUB_MAIL_DIR`, `mailActor` / `GHUB_MAIL_ACTOR`, `mailPeers` / `GHUB_MAIL_PEERS`), the dashboard exposes an authenticated **Mail** view and API over the same durable `ghub-mcp-store.mjs` store used by the MCP server:

- `GET /api/mail/peers` — configured recipient peers for the owner actor.
- `GET /api/mail/threads?limit=20&cursor=...` — paginated threads scoped to messages where `from` or `to` is the owner actor, newest first. Reports `complete`, `incomplete_reasons` (`paginated`, `corrupt-records`), `dropped`, and `unavailable_states`.
- `GET /api/mail/threads/:threadId?limit=20&cursor=...` — paginated message history for a thread in chronological order, scoped to the owner actor.
- `POST /api/mail/messages` — sends a new message or thread reply (`{ commandId, to, body, threadId?, replyTo? }`). Requires an authenticated session (`ghub_session` cookie or `Authorization: Bearer <token>`) and an exact matching `Origin` header. Bodies are capped at 20,000 characters (32 KB request cap) and rejected specifically on `empty-body`, `body-too-long`, `self-addressed`, `invalid-recipient`, `recipient-mismatch`, `thread-mismatch`, or `409 command-id-conflict`.
- `GET /api/mail/commands/:commandId` — looks up the idempotent command receipt (`200` with `{ source: "available", receipt }`, or `404 receipt-not-found`). Receipts and the private receipt ledger (`owner-mail-receipts.json`, mode `0600`) never store message bodies or credentials.

**Honest delivery states & provenance:** Every message reports a `delivery` object (`state`, `provenance`, `observed_at`) backed strictly by recorded evidence:

| State | Provenance | Meaning |
| --- | --- | --- |
| `queued` | `mail-store` | Persisted in the mail store; unacknowledged and not read, delivered, or answered. |
| `acknowledged` | `acknowledgement-file` | Recipient wrote an acknowledgement file; answered state is still unavailable. |
| `prompt-accepted` | `transport-receipt` | A linked transport receipt reported prompt acceptance; not read, delivered, or answered. |
| `failed` | `transport-receipt` | A linked transport receipt reported failure. |
| `unknown` | `acknowledgement-file` | Acknowledgement file is corrupt or unreadable. |

`delivered` and `answered` are never claimed and are explicitly returned in `unavailable_states: ["delivered", "answered"]`. On a dropped connection or timeout during `POST /api/mail/messages`, the dashboard UI does not blindly retry `POST`; it marks the send outcome uncertain, keeps the draft and `commandId`, and reconciles against `GET /api/mail/commands/:commandId`.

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

## The five workbench surfaces (issue #94)

#47 named five surfaces. #94 is the record of where each one actually lives, so
the disclosure in both directions matches reality rather than a stale slice:

| surface | where it lives | state |
| --- | --- | --- |
| Start work | `POST /api/transport/commands`, `type: "session-start"` → ACP `session/new` | host-derived; needs a wired adapter (`#86`) |
| Interrupt | `session-cancel`, a notification | host-derived; the receipt records `requested` / `pending`, and `cancelled` only once the harness confirms `stopReason: 'cancelled'` |
| Resume | `type: "session-resume"` → ACP `session/load` | host-derived; a harness that cannot honour it is reported `unknown`, never resumed |
| Changes | `GET /api/sessions/changes` | delivered here; reads the workspace configured for the session |
| Terminal attach | — | re-scoped: no pty or scrollback reader exists, and the ACP adapter never reads a terminal screen |
| Policy | `ghub-transport-policy.mjs`, applied inside the host | delivered here; a fixed deny-list over the fields the host forwards |
| Answer | `session-answer` / `GET /api/transport/questions` | host-derived (`#84`) |

The session projection's `unsupported` array therefore lists only `terminal`, the
one surface with no home anywhere; a surface that moved to an owning route moved
out of it. The authenticated `GET /api/transport/capabilities` reports the
host-derived surfaces — `start`, `resume`, `interrupt`, `policy`, `answer` — as
`unsupported` (unconfigured host, or no adapter that can do it),
`available-but-disabled` (the adapter can, the command type is disabled) or
`available` (both). It also reports `permissionRequests` as `available` only when
the adapter declares the `session-request-permission` transport method;
otherwise that fact is `unsupported`. Receiving a permission request is a
separate fact from answering one, so an answer-capable adapter without that
declaration still reports `permissionRequests: "unsupported"` (#110). `changes`
and `terminal` are not in that report: neither is a host command, so the host
must not claim or disclaim them. The route requires the bearer token and an
exact origin when one is supplied; an unconfigured host returns 503.

The **policy layer** refuses a fixed, documented list of destructive commands
before an adapter sees the command: recursive/forced delete (`rm` or a
path-qualified `/bin/rm` with `-r`/`-f`), `rmdir`, raw disk
writes (`dd`, `mkfs`, `fdisk`, `parted`), destructive SQL, a script piped into a
shell (including `sudo -s` and `sudo /bin/sh`), forced push, and destructive history rewrite. The list is matched
case-insensitively, so an uppercase spelling of a refused command is refused
too, and both the short and long forms of a destructive flag are covered
(`rm -rf` and `rm --recursive --force`, `git clean -f` and `git clean
--force`). Flag order is not significant either: a non-destructive flag may
precede the destructive one (`rm -v -r /tmp`, `git clean -n -f`) and a short
flag's letters may be in any order (`git clean -df` as well as `-fd`), so the
flag list is scanned rather than required in one spelling. Its scope is stated
in the module: it inspects only the structured fields
the host itself forwards (a start's `label`, a command's `command`) — never a
free-form prompt body, a harness conversation or a file the harness reads. A
refusal is `422` and names the rule id and its prose label, never the pattern
source. Nothing outside that list is policed here; the harness, the operator's
configuration and whatever the harness executes remain the authority there.

The **changes view** reads one session workspace with `git status --porcelain=v1
-z` and `git diff --numstat -z HEAD`. It reads a workspace, not a pull request, so the
GitHub-backed diff reader is not reused. Two honesty rules hold: an unreadable
workspace is `source: "unavailable"` with a stated `reason` (`no-workspace`,
`git-failed`, `invalid-workspace`, `unreadable-diff`), never an empty-but-
available list; and a bounded read reports `truncated` and `dropped.total`. A
binary file keeps `null` counts rather than reading as zero. A rename row keeps
both paths in git's own `-z` order, `source -> destination` (the `-z` record
carries the destination first and the source in the next NUL-delimited field),
and any similarity score git prints before the tab is not part of the path. The
workspace comes from the operator's configuration, never from the request, so a
caller cannot name a directory for the server to read.

The route requires authentication: a bearer token in `Authorization`, compared in
constant time against `GHUB_DASHBOARD_TOKEN` (or a test-injected token). A
missing or wrong token is `401`. When no token is configured the route answers
`503` and serves nothing. The loopback `Host`/`Origin` check is origin
discipline, **not** authentication. An `Origin`, when present, must be
loopback and exactly the request `Host` origin — scheme, host and port
compared after normalisation — so a same-port origin on a different loopback
host is still a different origin and is rejected. That refusal is `403`, the
same status the transport reads and writes use for an exact-origin failure: a
mismatched origin is an authorization refusal, not a malformed request.

The session page and the changes view are GET-only; the shared command-receipt
contract from #23 is served by `POST /api/transport/commands`, which is where
`session-prompt`, `session-start`, `session-cancel`, `session-resume` and `session-answer` are
admitted. Four environment settings configure that host out of band:

| setting | meaning |
| --- | --- |
| `GHUB_DASHBOARD_TOKEN` | the bearer token for every authenticated read and write |
| `GHUB_TRANSPORT_STATE_DIR` | where command receipts are kept; without it every write is `503` |
| `GHUB_TRANSPORT_COMMANDS` | comma-separated command types to enable; every type starts disabled |
| `GHUB_SESSION_WORKSPACE` | the workspace the changes view reads; never taken from a request |

### Transport harness

The peer behind those commands has to be started by someone, and the hub does
not choose a harness runtime: no environment has an evaluated ACP harness, and
a dashboard that guessed one would be claiming a capability nobody measured.
The operator names the harness out of band:

```sh
GHUB_TRANSPORT_HARNESS_CMD='my-agent --acp' GHUB_DASHBOARD_TOKEN=... \
GHUB_TRANSPORT_STATE_DIR=/absolute/path/to/transport-state GHUB_TRANSPORT_COMMANDS=session-prompt,session-answer \
  node tools/ghub-dashboard.mjs
```

`tools/ghub-transport-harness.mjs` starts that program once at start-up, speaks
ACP's newline-delimited JSON-RPC over its stdin and stdout, and passes the
resulting adapter to the server as `transportAdapter`. The command line is
split like a shell command: whitespace separates arguments, single and double
quotes group them, and a backslash escapes the next character. An unterminated
quote is a start-up error, not a guess.

- **Unset or blank `GHUB_TRANSPORT_HARNESS_CMD`** means no peer. That is a
  supported state, and it is what the `unsupported` capability state reports.
- **Set but unusable** is a start-up failure: one line on stderr
  (`Garden Hub dashboard: the transport harness could not start`), no URL, exit
  status 1. A harness that cannot start must not leave a dashboard that never
  talks to it.
- The harness's stderr is inherited, so its own diagnostics reach the log
  instead of being swallowed.
- An ordered server close stops the child; a hub killed outright leaves the
  child to see its stdin close, which is the protocol's own EOF. A message
  longer than 1 MiB on the wire is a broken transport, so the peer closes and
  its outstanding requests are refused rather than left hanging.
- The hub never restarts a harness on demand. A dropped harness reports
  `permissionRequests`/status through the same `onClose` path #83 defines, and
  recovering it means starting the dashboard again.

A pending permission question is bound to the turn that asked it, not to the
adapter's lifetime. It stops being answerable the moment that turn ends — the
prompt's own `stopReason`, including `cancelled`, or the prompt failing — and it
leaves the read surface in the same step, so an answer never lands in a turn
that is already over and a stale card cannot grant permission with a receipt
saying it succeeded. Two endings are deliberately *not* turn ends: a
`session/cancel` the hub sends stays a request until the harness confirms it with
`stopReason: 'cancelled'`, and a question asked with no turn in flight is never
attributed to some other turn. A dropped transport is distinct from `stop()`: the
optional `peer.onClose` signal cancels every question, clears `started`, and
reports status `failed` rather than continuing to claim `working`, while an
ordered `stop()` reports `stopped`. A peer without `onClose` still works and falls
back to `stop()` as the only ending.

### Transport commands

The transport host (`tools/ghub-transport-host.mjs`) serves its own
authenticated routes, matched before the dashboard's static assets:

- `GET /api/transport/capabilities` - what the host can do with a pending
  question. `answer` is `unsupported` without a configured host, without an
  adapter, without an adapter declaring
  `capabilities.methods['session-answer'] = true`, or without an adapter
  exposing both `answerQuestion` and `pendingQuestions` — an absent or `false`
  declaration is not a claim, and duck-typing a function beside a silent
  adapter does not make one; it is `available-but-disabled` when all three hold
  but `session-answer` is not enabled, and `available` when the command is
  enabled. It also reports
  `permissionRequests` as `available` only when the adapter declares the
  `session-request-permission` transport method; otherwise that fact is
  `unsupported`.
- `GET /api/transport/questions` - the pending-question projection, bounded in
  bytes. A page that cannot return every question reports `dropped` and
  `incomplete_reasons: ["response-byte-limit"]`.
- `GET /api/transport/commands` - the receipt ledger.
- `GET /api/transport/commands/<id>` - one receipt, or `404`.
- `POST /api/transport/commands` - admit one command by its idempotent
  `commandId` and return its receipt. A replayed id returns the first receipt
  with `duplicate: true` and has no second effect.

#### Two layers, two vocabularies

An unconfigured host is described at two layers, and they use different words
because they answer different questions. Both are named here so neither is
read as the other:

- **Function level.** `capabilities()` answers "can this host act", so at
  function level an unconfigured host reports
  `{ "answer": "unsupported", "permissionRequests": "unsupported" }`.
  The read methods answer a different question — "was this read available" — so
  a state that cannot be served is `source: "unavailable"` with an empty list
  rather than a trusted empty list: `listReceipts()` says so when the host is
  unconfigured, and `listQuestions()` says so when there is no adapter to read.
  `source: "available"` is the only value that vouches for the list beside it.
- **HTTP level.** Neither function-level word is observable over HTTP for an
  unconfigured host: every transport read and write is refused first with
  `503` and `{"error":"Transport commands unavailable"}`. So an unconfigured
  host reports `unsupported` at function level, while over HTTP the same state
  is the 503 refusal — a client reads the status, not a body vocabulary.

The two vocabularies were considered for unification and deliberately kept
apart: `capabilities()` keeps `unsupported` because "this host cannot act" is a
different statement from "this read was not available", and the HTTP layer keeps
its 503 because an unconfigured host must not disclose a body. A client learns
which layer it is asking by how it asks.

The transport routes require authentication: a bearer token in `Authorization`,
compared in constant time against `GHUB_DASHBOARD_TOKEN` (or a test-injected
token). A missing or wrong token is `401`. When no token is configured the
routes answer `503` and serve nothing. The loopback `Host`/`Origin` check is
origin discipline, **not** authentication. Its two directions differ, because a
read and a write are asked different questions:

- **Reads** (`GET`) treat `Origin` as optional. When it is present it must be
  loopback and exactly the request `Host` origin — scheme, host and port
  compared after normalisation — so a same-port origin on a different loopback
  host is still a different origin and is rejected. A same-origin browser `GET`
  omits `Origin`, and is served on its token.
- **Writes** (`POST /api/transport/commands`) have no "when present": an exact
  `Origin` is required. A missing `Origin` is refused with `403`, not accepted,
  so a non-browser client cannot omit the header to bypass the same-origin
  check. The same exactness rule applies: loopback, and scheme, host and port
  equal to the request `Host` origin after normalisation.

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

## Channel conversation controls

`tools/ghub-channel-controls.mjs` is the control plane for a messaging channel: it parses operator text into conversation and model commands, runs each one through an injected runtime, and reports the outcome it actually observed. It does not send into the channel, install a command menu or verify account availability; a channel adapter owns those, and live activation is a separate decision.

```js
import { createChannelControls } from './tools/ghub-channel-controls.mjs';

const controls = createChannelControls({ stateRoot, operatorId, chatId, catalog, runtime, deadlineMs });
await controls.handleIncoming({ userId, chatId, text }); // { kind: 'message' | 'ignored' | 'control', ... }
```

Controls are accepted only from the configured operator in the configured chat; ordinary text from anyone in that chat is passed through unchanged. State lives in one private file, `<stateRoot>/channel-controls.json`, written through an exclusive temp file and a rename.

| Command | Behaviour |
| --- | --- |
| `/compact` | Compacts the current conversation and reports `completed`, `failed` or `uncertain` from the runtime outcome. |
| `/new` | Selects a new conversation; the previous one is archived, stays readable and survives restart together with the new selection. |
| `/wrapup`, `/wrap-up` | Runs the wrap-up workflow and reports its own outcome. |
| `/summary` | Runs wrap-up first and compacts that same conversation only after a verified `completed` wrap-up; a later compaction failure reports `partial`. |
| `/model [id]` | Lists the current model and the catalog-advertised ids (availability not verified), or selects one; unsupported ids are rejected, a model-change pause reports `paused`, a runtime without `applyModel` fails with `model-unavailable`, and only a confirmed update is persisted. |
| `/think [effort]` | Lists or selects a reasoning effort the selected model advertises; unadvertised values are rejected. |

One operation runs at a time: a second compact/wrapup/summary reports `busy` without queueing, while normal messages keep flowing. An operation that outlives `deadlineMs` settles as `uncertain` with `deadline-exceeded`, and one interrupted by a restart surfaces as `uncertain` with `interrupted-restart`; neither is retried automatically.

An adapter with a readiness probe can create controls with
`initialReadiness: 'failed'`, then call `controls.observeChannelReadiness('ready')`
only after it has evidence the channel is ready for new work. On loss, call
`controls.observeChannelReadiness('failed', { cause: 'worker-exited' })`
(use `probe-failed` or `transport-unavailable` when applicable). Without an
observer, controls keep their previous behaviour. While failed the controller
does not admit new control commands; ordinary messages stay adapter-owned.
An admitted operation becomes `uncertain` with `channel-readiness-lost`.
The controller persists this outcome; if the write fails, it still settles the
caller as uncertain and reports `persistence: 'write-failed'`. A late result does not overwrite that outcome, change
local control state, or advance a multi-step control. Readiness returning
permits a fresh command; it never replays the interrupted one. An adapter
must supply current observations in order, and must establish that new work is
safe before reporting ready; the controller cannot cancel or verify remote
effects.

Each readiness transition emits one content-free diagnostic (JSON on stderr by
default, or the injected `onDiagnostic` sink): from/to readiness, bounded
cause, active control type, persistence result, and whether an outcome remains uncertain. This
adapter boundary does not diagnose the original incident or supervise an
external worker.

### Scheduled admission

A scheduler can observe an idle conversation and then lose the race to
foreground input. `admitScheduled(conversationId, { command, perform })` closes
that gap: the idle check and the claim on the single operation slot happen in one
synchronous step, so the scheduled work is queued only when the conversation has
neither an active turn nor pending work. Otherwise it answers
`{ admitted: false, reason }` — `busy` (with `busy.command` and `busy.kind`
naming the active control, a `pending` uncertain record, or the first competing
scheduled request), `conversation-mismatch` for a conversation that is no longer
active, or `not-ready` while the adapter reports the channel as unavailable. A
refusal never alters, interrupts or replays the work that holds the slot.

An admitted result carries `completion`, a promise of the outcome the scheduled
workflow itself observed (`completed`, `failed` or `uncertain`), mapped the same
way as a control reply. Admission is not delivery: a successful return only
means the work reached the runtime. An `uncertain` outcome stays visible as
pending and is never retried automatically, and a process that stops with
scheduled work in flight surfaces it after restart as `uncertain` with
`interrupted-restart`. A scheduled request admitted without `perform` reports
`failed` with `scheduled-unavailable` rather than claiming the work ran.

### Reconciling a pending scheduled slot

A pending record is recorded *before* the input is submitted, because the
outcome can be lost. `reconcileScheduled(pending, { history, serverObservation })`
in `tools/ghub-scheduled-reconcile.mjs` answers the later question — did it
reach the receiving server? — and returns `observed`, `uncertain` or
`not-observed` with a `reason`, `contentSeen`, `origin` and an `evidence` count.

Which observation proves what, stated so a caller cannot mistake one for the
other:

| Observation | Establishes | Does not establish |
| --- | --- | --- |
| History entry with our client id and our text | that this pair of id and text was written into the thread | that this submission produced it, that it reached the server, or that it arrived once |
| Several identical entries | that the pair appears more than once | which appearance was the first delivery and which was a retry |
| History entry with our id and different text | that the id is reused for another input | that our input was delivered |
| An authenticated server-side record of our id and text | origin: the request was accepted by the server | that the response reached the submitter, or that a retry did not also arrive |
| Absence from a complete history | that the input was not written to that thread | that it never arrived (another writer, another window) |
| Elapsed time | nothing | nothing |

History alone therefore yields `uncertain` with `content-match-only`; the id is
generated by the client and written by the client, so a match is content seen,
not origin. A collision — the same id with different text — yields `uncertain`
with `client-id-collision` even when an authenticated observation matches,
because the id no longer maps to one input; the matching observation is reported
in `evidence.serverMatched` and not used. Missing, malformed or incomplete
history yields `uncertain`; absence is reported only for history marked
`complete: true`, and even then as `not-observed`.

No decision resends, clears or rewrites the slot: every result carries
`slot: 'preserved'` and `resend: false`, and reconciliation never mutates its
inputs. Retrying a pending slot is a decision for the owner of the schedule,
taken with the `reason` in hand.

## Activity indication and delayed-response alerts

`tools/ghub-activity-indicator.mjs` is an isolated coordinator for a
messaging channel's activity indicator. It talks to injected
`sendIndicator(chatId, request)` and `sendAlert(chatId, text)` sinks and to
no live endpoint: wiring it into a real chat is a separate activation
decision and is not done by this change.

```js
import { createActivityTracker } from './tools/ghub-activity-indicator.mjs';

const tracker = createActivityTracker({ sendIndicator, sendAlert, supervisionAvailable, stateRoot });
tracker.track(requestId, chatId);        // on acceptance of that specific request
tracker.confirm(requestId, 'completed'); // only on evidence bound to requestId
tracker.loseTracking(requestId);         // ownership/supervision binding lost
tracker.dispose();                        // shutdown: clears every timer
```

Behaviour and limits, stated plainly:

- After acceptance the chat's indicator is shown and refreshed about every
  four seconds while that request is validly tracked. Indicators are scoped
  to a chat and coordinated per request: one request completing does not
  stop another in-flight request's indicator, and a late terminal event
  for one request cannot complete another.
- **The indicator is not proof.** Neither a refresh nor an acceptance
  acknowledgement proves the request ran or that a reply was delivered.
  Tracking stops only on bound terminal evidence for the exact
  `requestId` (`completed`, `failed`, `cancelled`) supplied by the hosting
  adapter; a disappearing record, an unrelated event, or terminal-looking
  text never completes a request. If the adapter cannot supply bound
  evidence, the honest outcome is `unconfirmed`, not `completed`.
- Losing ownership stops refreshing for that request and marks it
  `unconfirmed`. Nothing is ever resubmitted or replayed, automatically
  or on restart; after a restart, previously tracked unresolved requests
  are `unconfirmed` and no timer resumes.
- If a request is still unresolved ten minutes after acceptance and
  supervision is available, exactly one concise alert is attempted. It
  states that the status is unconfirmed, contains no original message
  content (the tracker never receives message bodies), and recommends no
  recovery command. There is no early or duplicate alert.
- Alert outcomes are recorded as `sent`, `failed`, or `may-be-missing`. A
  failed or ambiguous alert is never retried automatically, and a crash
  after the alert was submitted but before its result was recorded
  recovers as `may-be-missing`. **No exactly-once delivery is claimed**
  across crashes or an ambiguous messaging API response. If supervision
  is unavailable at ten minutes, no alert is attempted and none is
  claimed sent.
- Indicator and alert failures are contained: they stop that request's
  refreshing honestly and are diagnosed, but they never throw into the
  normal reply path.
- With `stateRoot` set, records persist in one private file
  (`activity-indicator.json`, ids and statuses only — no message content)
  written through an exclusive temp file and a rename, following the
  channel-controls pattern. Without it, tracking is memory-only and a
  restart simply loses it.
- Remaining correlation limit: the tracker cannot cancel remote work or
  verify execution. `confirm` is the adapter's bound-evidence assertion;
  when no reliable binding exists, the tracker reports `unconfirmed`
  rather than a fabricated running/completed state.

## Tests

```sh
npm install
npm test            # event log, MCP, dashboard and channel-control unit tests (node --test)
npm run test:orca   # collaboration MCP spec tests
npm run test:wake   # wake contract tests (offline)
npm run test:watch-probe  # does this host's fs.watch deliver callbacks?
```

### Orca evidence for a change directory

`orca verify <change>` reads `openspec/changes/<change>/.traceability.yaml` and
executes the mapped file with vitest, so a change passes only when both halves
are right:

- every `scenario` key is the exact id Orca derives from the spec —
  `slugify(requirementTitle + " " + scenarioTitle)`. A short alias such as
  `turn-ends-normally` matches nothing and is silently discarded, and the gate
  then looks for `tests/<change>/<capability>/<id>.test.ts`.
- every `test` is a vitest file that produces exactly one executed assertion
  per id.

The behaviour lives in `node:test` files here, so a change maps its ids onto a
vitest wrapper under `tests/<change>/specs/` that shells out to the named Node
case and validates the TAP summary through `tests/support/node-case.mjs`. That
bridge rejects a Node child that reports a synthetic pass for a name it did not
match, so a renamed case is an infrastructure failure rather than a green gate.
Receipts are `.gitignore`d: a gate result is reproducible from a clean worktree
with `orca verify <change>`, never asserted from a committed file.

## Part of ANIMA

Garden Hub is a companion tool of [ANIMA](https://github.com/rfcclub/anima), a multi-agent runtime with an issue-to-pull-request-to-merge workflow. It is usable on its own with any MCP-capable coding client.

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
