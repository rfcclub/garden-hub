# Intent: activity-indicator-32

Issue: rfcclub/garden-hub#32 "Reliable activity indication and delayed-response alerts" (label `orca:approved`).

## Raw Request

A messaging channel may show a brief activity indicator as soon as it receives a message, even when the sender has no further indication that processing is continuing. If a response takes a long time or its status cannot be determined, the sender has no useful explanation.

## Problem

A single brief activity indication on acceptance is not evidence that work is running, and there is no bounded, honest delayed-response alert. A naive implementation (one global timer, disappearance-based completion, text matching) can stop another request's indication, claim completion from an unrelated event, leak timers, or auto-replay an uncertain request.

## Desired Outcome

After a message is accepted, an isolated activity tracker bound to that specific Outstanding Request shows/refreshes the chat-scoped activity indicator approximately every four seconds while tracking remains valid. Tracking for a request stops only when its completion, failure, or cancellation is confirmed by evidence bound to that request; when tracking becomes unsafe it stops refreshing for that request and marks the outcome unconfirmed. The indicator and any acceptance acknowledgement are never treated as proof that the request ran or that a reply was delivered. If the request is still unresolved after ten minutes and supervision is available, exactly one concise status alert is attempted; it reports uncertainty when continued execution cannot be established, never includes the original message content, and never recommends an unavailable recovery command. If supervision stopped and cannot safely recover its state, no alert is claimed sent. Normal delivery/replies are preserved when indicator or alert sending fails. No request is automatically resubmitted.

## Users / Actors

- Sender in a messaging chat waiting for a reply (sees the indicator and the delayed alert).
- Channel adapter / supervisor (owns the live messaging endpoint; out of scope for live activation here).
- The isolated tracker module in this repo (fake endpoint in tests; no live wiring in this change).

## Current Context

This repo has no activity-indicator implementation (`git grep` for typing/chat-action/indicator finds only unrelated dashboard rate-limit text). The closest analogues are `tools/ghub-channel-controls.mjs` (one operation slot, `pending` uncertain records, persisted `inflight` -> `interrupted-restart` on restart, never auto-replay) and `tools/ghub-mcp-wake.mjs` (deduped best-effort notifications, hints are not proof of read/delivery). Issue #32 is `orca:approved`, so this change is authorized to implement; live activation stays a separate decision per the issue ("Keep changes and tests isolated until a separate live activation decision").

## Proposed Direction

Add a new isolated module `tools/ghub-activity-indicator.mjs` exporting `createActivityTracker({ sendIndicator, sendAlert, now, setTimeout/clearTimeout injection or a scheduler, supervision, onDiagnostic, stateRoot? })`. The tracker is pure coordination logic over an injected fake/real endpoint: `track(requestId, chatId)` on acceptance, `confirm(requestId, outcome)` only on evidence bound to `requestId`, `loseTracking(requestId)` when ownership/supervision binding is lost, `dispose()` on shutdown. Alert state is recorded before/at submission so a crash after submit-but-before-record surfaces as may-be-missing, never as sent, and is never retried. Optional durable state (if needed for restart tests) follows the channel-controls pattern: one private JSON file, atomic temp+rename, `inflight`-style submitted-but-unrecorded alert -> uncertain/may-be-missing on restart. No wiring into any live channel, MCP server, or dashboard in this change.

## Scope

- New tracker module with per-request binding (requestId + chatId), chat-scoped indicator coordination for concurrent requests, ~4s refresh while valid, single 10-minute alert attempt when supervision is available.
- Terminal outcomes only from evidence bound to the same requestId: `completed`, `failed`, `cancelled`. Late/foreign events cannot stop or complete another request.
- Lost-ownership / unsafe-tracking path: stop refreshing that request, mark `unconfirmed`, do not claim running/completed.
- Alert honesty: concise text, no original message content, no unavailable recovery command, uncertainty wording when execution cannot be established; no alert claimed when supervision cannot safely recover state; failed or ambiguous (uncertain-send) alert is recorded as may-be-missing and never auto-retried; no exactly-once claim across crashes/ambiguous API.
- Timer hygiene: no leaked timers across terminal events, loss of ownership, cancellation, transport errors, shutdown/dispose, and restart (restart = no in-memory timers survive; recovered state is unconfirmed, not resumed-as-running).
- Isolated tests with simulated time and a fake messaging endpoint covering every issue success criterion, including two requests in one chat where one completes first.
- Documentation of operational behavior and remaining correlation limits (README section and/or docs note), stating the indicator is not proof of execution/delivery and binding limits.

## Non-Goals

- No live activation: no wiring into a real chat/Telegram/MCP/dashboard endpoint, no deployment, no plist/service change.
- No resubmission/replay of any request, automatically or on restart.
- No exactly-once alert or indicator delivery claim.
- No completion inference from a disappearing record, unrelated event, or reproducible text matching.
- No change to `tools/ghub-channel-controls.mjs` behavior (separate control plane; reuse its uncertainty/restart patterns, do not refactor it).

## Constraints

- Bind every refresh-stop and terminal transition to the exact `requestId` issued at acceptance. A late terminal event for request A must not affect request B in the same chat, and vice versa.
- Indicator refresh cadence ~4s only while that request's tracking is still valid (not terminal, not lost-supervision); stop on confirmed terminal or on tracking loss (then outcome `unconfirmed`).
- Ten-minute alert: at most one attempt per request, never early, never duplicated; attempted only if still unresolved at/after 10 minutes AND supervision is available AND the unresolved state is safely known. If supervision stopped and cannot safely recover state, send nothing and claim nothing.
- Transport/indicator/alert failures never break normal reply delivery: the module only emits indicator/alert calls through injected sinks; failures are recorded/diagnosed, not thrown into the reply path.
- Alert send outcome taxonomy: `sent` (endpoint confirmed), `failed` (endpoint rejected), `uncertain`/`may-be-missing` (ambiguous response or crash after submit before recording). Uncertain alerts are never retried automatically.
- No fabricated APIs: only injected `sendIndicator(chatId, request)` / `sendAlert(chatId, text)` sinks; tests use fakes. Keep the real endpoint adapter out of scope.

## Success Criteria

- Isolated tests with simulated time + fake endpoint demonstrate ~4s refresh, 10-minute single alert (no early/duplicate), confirmed completion/failure/cancellation, unknown status, late events, lost ownership, restart, failed alert, ambiguous alert, crash-after-submit-before-record, and two-requests-one-chat (first completion does not stop the second's indicator).
- Tests prove cross-request isolation (one request cannot stop/complete another, including after a late terminal event), tracking-loss-before-10-min behavior (refresh stops, outcome stays unconfirmed, later alert only when supervision available + unresolved state safely known), and no automatic replay.
- Tests prove a normal reply remains deliverable regardless of indicator/alert failure (module failures are contained), and no timers leak after dispose/terminal/loss (fake scheduler pending count returns to zero for finished scopes).
- `npm test` (including the new test file) passes; `node --check` clean; Orca gate-plan/gate-code PASS before push.
- Operational behavior + correlation limits documented; live activation explicitly stated as separate/out of scope.

## Risks

- Over-claiming: treating indicator/ack as proof of execution. Mitigation: docs + alert wording state uncertainty; tests assert no `running`/`completed` claim from indicator alone.
- Chat-scoped indicator coupling stopping a sibling request early. Mitigation: per-request refs; tests with two concurrent requests in one chat.
- Duplicate or early alert after restart/ambiguous send. Mitigation: single-attempt latch persisted/in-memory before submit; uncertain => may-be-missing, never retry.
- Timer leaks keeping a process alive. Mitigation: central scheduler with dispose(); `unref` where supported; tests assert no pending timers after shutdown.
  - Mitigation: see above; each risk is either implemented or explicitly documented as a remaining limit.

## Ambiguities

### Blocking

- None blocking spec: the issue fully determines behavior. Live endpoint choice (which chat API) is intentionally out of scope (separate activation decision), so sinks are injected.

### Non-Blocking

- Whether durable state file is needed vs in-memory-only with restart=unconfirmed: spec will choose in-memory tracker + optional persisted alert-latch if restart tests need it; issue tests demand restart + crash-after-submit semantics, so a minimal persisted record (following channel-controls pattern) is likely required. Assumption: persist per-request record atomically when a stateRoot is provided; restart recovers records as `unconfirmed`/`may-be-missing`, never resumes timers or resubmits.

## Assumptions

- A "request" is identified by a caller-supplied opaque `requestId` (UUID-like) plus `chatId`; the tracker never parses message text for correlation.
- Simulated time in tests drives both refresh (4s) and alert (10min) timers through an injected scheduler (real `setTimeout` default, manually advanced clock in tests) with no wall-clock sleeps.
- "Supervision available" is an injected predicate/state (`supervisionAvailable()` or `setSupervision(bool)`); when false/stopped-and-unrecoverable, no alert is attempted or claimed.

## Spec Seeds

- Refresh ~every 4s per valid tracked request; chat indicator persists while any eligible request in that chat remains valid.
- Terminal only via bound confirmation (`confirm(requestId, completed|failed|cancelled)`); foreign/late events are no-ops for other requests.
- Tracking loss => stop refreshing that request, outcome `unconfirmed`, sibling tracking unaffected.
- One 10-min alert attempt per unresolved request iff supervision available + state safely known; alert text is content-free and uncertainty-honest; no duplicate/early/retry.
- Alert outcomes recorded (`sent`/`failed`/`may-be-missing`); crash-after-submit-before-record recovers as `may-be-missing`.
- Dispose/shutdown clears all timers; indicator/alert sink failures never throw into reply delivery; nothing is auto-replayed.

## Intent Approval

Status: APPROVED
Approved by: owner (`orca:approved` on issue 32)
Date: 2026-12-13

Implementation is authorized; gates, PR review, merge and deployment/live activation remain separate.
