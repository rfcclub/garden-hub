# Design: activity-indicator-32

## Architecture

New isolated module `tools/ghub-activity-indicator.mjs` (Node built-ins only, ESM, matching repo style). It is coordination logic over injected sinks — no live chat/MCP/dashboard wiring in this change (issue: "Keep changes and tests isolated until a separate live activation decision").

Factory:

```js
createActivityTracker({
  sendIndicator,          // async (chatId, request) => void; may throw/reject
  sendAlert,              // async (chatId, text) => 'sent' | void; throws => failed
  now,                      // () => ms epoch (default Date.now) — simulated in tests
  scheduler,                // { setTimeout, clearTimeout } injection (default globals)
  supervisionAvailable,     // () => boolean (default () => true)
  stateRoot,                // optional; enables durable records (channel-controls pattern)
  onDiagnostic,             // content-free sink (default: console.warn JSON)
  refreshMs = 4000,
  alertAfterMs = 600_000,
})
```

Returns `{ track, confirm, loseTracking, dispose, request(id), pending(), chats() }` (names finalized in implementation; spec scenarios bind behavior, not helper names beyond track/confirm).

- `track(requestId, chatId)` — called on acceptance. Creates a record `{ requestId, chatId, acceptedAt, status: 'unresolved', tracking: 'valid', alert: 'none' }`, shows the initial indicator, schedules refresh every `refreshMs` while valid, schedules the single 10-minute alert check. Duplicate `track` for the same `requestId` is a no-op (never resets the alert latch or acceptedAt).
- `confirm(requestId, outcome)` — `outcome ∈ completed|failed|cancelled`, evidence bound to `requestId` (caller supplies only the final outcome enum; tracker never infers from text/records disappearing). Unknown/foreign ids are ignored (diagnosed, no state change). On bound terminal: stop that request's timers, mark outcome, never alert afterward. Late terminal for an already-terminal or foreign request cannot affect siblings.
- `loseTracking(requestId)` — ownership/supervision binding lost. Stop refreshing that request; status -> `unconfirmed`, tracking -> `lost`. Sibling requests in the same chat keep their own timers. The 10-minute alert for a lost request is attempted only if at alert time supervision is available AND the record is safely known to be still-unresolved (persisted/in-memory record intact); otherwise no attempt and no claim.

## Chat-scoped coordination

Each request owns its refresh/alert timers, but indicator emission is chat-scoped: the initial indicator (and each refresh tick) is sent for a chat while at least one request in that chat is validly tracked. Implementation keeps a per-chat set of valid requestIds; a refresh tick for request R sends the indicator only if R is still valid, and R's terminal/loss removes only R from the set — siblings continue (ACT-005) because each request has its own timer chain. This avoids one global timer (which would couple requests) and one shared stop flag. The fake endpoint in tests records `(chatId, requestId, at)` per call so sibling independence is observable.

## Timers and simulated time

All timing goes through the injected `scheduler` + `now`. Tests use a manual scheduler (priority queue advanced by `advance(ms)`) — zero wall-clock sleeps, deterministic counts. Production default uses global `setTimeout`/`clearTimeout` with `.unref?.()` so timers never keep a process alive alone. `dispose()` clears every pending timer owned by the instance (ACT-017). Refresh is a self-rescheduling chain per request (not `setInterval`) so terminal/loss/dispose can cancel exactly that chain; transport errors on a refresh are caught, diagnosed, and the chain stops for that request (outcome stays `unresolved`->`unconfirmed` honesty: a failed indicator send does not fabricate progress; subsequent ticks are not attempted if the sink keeps failing? — decided: a single refresh failure marks tracking `degraded`? No: keep bounded/honest — on indicator send failure, stop refreshing that request and mark `unconfirmed`, because continued emission cannot be established. Tests assert no throw into caller and no leaked timers.)

## Alert state machine (exactly one attempt)

Per request: `alert: none -> submitting -> sent | failed | may-be-missing`.

1. At `alertAfterMs` after acceptance, if status is still `unresolved` (or `unconfirmed` with safely-known record — see below) and `supervisionAvailable()` is true, transition `none -> submitting` **before** calling `sendAlert` (latch first, so a crash/ambiguous return cannot produce a second attempt).
2. Persist the `submitting` marker before the endpoint call when `stateRoot` is set (atomic temp+rename, `0600` file / `0700` dir, following `ghub-channel-controls.mjs`). On restart, a persisted `submitting` without a recorded result recovers as `may-be-missing` — never `sent`, never retried (ACT-015). This is the channel-controls `inflight` pattern applied to the alert.
3. Endpoint resolution with an explicit confirmed result (`sendAlert` resolves) -> `sent`. Rejection/throw -> `failed`. Ambiguous outcome (endpoint signals unknown — modeled in tests by a sink that resolves with an `uncertain` marker or rejects with a designated ambiguous error) -> `may-be-missing`. Simpler honest taxonomy for the injected sink: resolve = sent, throw = failed, and the crash/ambiguous cases are represented by (a) the persisted-`submitting` restart path and (b) a documented `uncertain` return value the tracker maps to `may-be-missing`. The spec tests pin whichever mapping is implemented; no exactly-once claim either way.
4. If `supervisionAvailable()` is false at alert time, or tracking was lost and the record is not safely known: no attempt, `alert` stays `none`, outcome `unconfirmed`, no sent-claim (ACT-011/012). A later supervision restore does not retroactively fire a missed alert unless the record safely proves still-unresolved at/after 10 minutes and no attempt was ever latched — implementation chooses the conservative reading: an alert check that found supervision unavailable records `alert: 'skipped-no-supervision'` and never attempts later (bounded, honest; documented). ACT-012's "may be attempted only when..." is satisfied by the safe-known gate.

Alert text (concise, no content, no recovery command, uncertainty-honest):

```
Still no confirmed response for your last message (status unconfirmed after 10 minutes). This notice does not confirm whether processing is running.
```

It contains no original message text (tracker never stores message bodies; `track` takes ids only) and no "try /retry"-style instruction (ACT-010).

## Persistence and restart

Optional `stateRoot`: one private file `<stateRoot>/activity-indicator.json` (mode `0600`, dir `0700`), written via exclusive temp + rename, carrying `version` and per-request records `{requestId, chatId, acceptedAt, status, tracking, alert}`. No message content is ever persisted. On construction with existing state: records with `submitting` alert -> `may-be-missing`; unresolved records -> `unconfirmed` with tracking `lost` (timers do NOT resume — ACT-016); terminal records stay terminal. Nothing is resubmitted/replayed. Without `stateRoot`, the tracker is memory-only and restart semantics are exercised by constructing a new instance over the same persisted root in tests (the crash test) — memory-only instances simply lose state, which docs state as a limit.

## Failure isolation

`sendIndicator`/`sendAlert` are always awaited inside try/catch within the tracker; public methods (`track`, `confirm`, `loseTracking`, `dispose`) never throw due to sink failures (constructor argument validation may throw `TypeError`, matching channel-controls). ACT-018 models a separate normal-reply deliver callback that must still succeed when sinks fail. Diagnostics are content-free (ids, chatId, status enums, attempt counts — no message text).

## Boundaries / non-goals in code

- No real endpoint adapter (Telegram/chat-action etc.), no MCP/dashboard/service wiring, no change to `ghub-channel-controls.mjs` or wake code.
- The tracker cannot cancel remote work and cannot verify execution; `confirm` is the caller's bound-evidence assertion. Docs state this correlation limit plainly.
- Correlation limit: if the hosting adapter cannot supply bound per-request terminal evidence, the tracker honestly reports `unconfirmed` rather than fabricating completion — by design.

## Test Strategy

| Scenario ID | Test File | Type |
|---|---|---|
| ACT-001..ACT-019 | `tools/ghub-activity-indicator.test.mjs` | unit (node:test, manual scheduler + fake endpoint) |

Fake endpoint records indicator calls `(chatId, requestId, atMs)` and alert calls `(chatId, text, atMs)`; manual scheduler exposes `advance(ms)` and `pending()` count. Restart/crash tests construct a second tracker over the same temp `stateRoot`. No network, no wall-clock sleeps.

## Dependencies

None added. Node built-ins only (`node:fs`, `node:path`, `node:crypto` for temp names — mirroring channel-controls).

## Migration

None. New module is opt-in; live activation is a separate decision/PR.

## Rollback plan

This change adds new files only (`tools/ghub-activity-indicator.mjs`, its
test, the openspec change dir) plus one additive README section and one
additive entry in the `npm test` script. It changes no existing behavior,
schema, or persisted state format, and nothing live imports the module.

Rollback is therefore a plain revert of the merge commit (or dropping the
branch before merge): delete the two new tool files and this change
directory, remove the README section, and remove the test file from the
`npm test` script. No data migration exists to undo; any
`activity-indicator.json` state an operator created by wiring the module
themselves is a standalone private file that can simply be deleted.
