# Event log and collaboration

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

### Optional PR activity reporting

Set `MESH_SIDECAR_SOCKET` to the Unix socket of this MCP server's own
harness session to report successful PR creation and confirmed merges.
The server posts a bounded repository and PR reference (plus the confirmed
merge commit SHA for a merge) to the sidecar's
`POST /activity` endpoint. It confirms merged state, expected head and
merge commit from GitHub using the same installation token as the merge.
The sidecar supplies sequencing and forwards activity on its existing
heartbeat. Missing or rejected reports leave GitHub operation results intact.
No socket discovery, retry or additional heartbeat is performed. Windows
endpoint files and other GitHub clients are outside this integration.

## Chat attachments

The owner can attach files to a chat message, and an agent can attach a file to a reply.

- Allowed: PNG, JPEG, WebP, GIF, PDF and UTF-8 text. The type is read from the file's bytes. SVG and anything else is refused.
- Routes: `POST /api/mail/attachments?name=<display name>` (raw bytes, answers the id, name, type and size) and `GET /api/mail/attachments/<id>`. Both use the chat access rule. Send the ids in the `attachments` field of `POST /api/mail/messages`.
- Images show inline. PDF and text download, and text is always `text/plain`. Every response has `X-Content-Type-Options: nosniff` and a policy that runs nothing.
- Limits (the dashboard config key `attachments`, each a positive integer): `maxFileBytes` 10 MiB, `maxFiles` 4 per message, `quotaBytes` 500 MiB, `unattachedSeconds` 3600. Retention equals the mail retention (30 days). A full quota removes the oldest file first.
- A recipient on the hub's machine reads the stored copy at the path named in the delivered message. Any other recipient gets the name, type and size and cannot fetch the file yet.
- Agent tool `attachment_add` takes a local file path and returns an id. Write `[attachment:<id>]` in a reply to show the file. An id binds to the first message that references it. Over the mesh, a recipient whose mesh id names the hub's machine (or has no `@machine` suffix) gets the local path in the delivered text; any other recipient does not. An inbound mesh message that references `[attachment:<id>]` binds a free file to itself; a held, unknown or expired id is left alone.
- A removed file answers `410` with the reason `attachment-expired`. Its message stays and shows it as expired.
- The rules are proven in `tools/ghub-attachment-rules.ts`.
