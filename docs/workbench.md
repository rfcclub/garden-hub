# Workbench, transport and channel controls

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
