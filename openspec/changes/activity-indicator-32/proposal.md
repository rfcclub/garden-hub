# Proposal: activity-indicator-32

Issue: rfcclub/garden-hub#32 "Reliable activity indication and delayed-response alerts" (`orca:approved`).

## Why

A messaging channel that shows only a brief activity indication on acceptance leaves the sender with no trustworthy signal while a request runs, and no honest explanation when a response is long-delayed or its status cannot be determined. This change adds an isolated, testable tracker that keeps a chat-scoped activity indicator refreshing while a specific outstanding request is validly tracked, and sends at most one honest delayed-response alert after ten minutes — without ever treating the indicator or an acceptance acknowledgement as proof that the request ran or a reply was delivered.

## What Changes

- Add `tools/ghub-activity-indicator.mjs`: `createActivityTracker(...)` with injected endpoint sinks (`sendIndicator`, `sendAlert`), injected clock/scheduler, supervision predicate, and optional private persisted state. Per-request binding by opaque `requestId` + `chatId`; chat-scoped indicator coordination for concurrent requests; ~4s refresh; single 10-minute alert attempt; bound terminal confirmation only; tracking-loss => `unconfirmed`; alert outcomes `sent`/`failed`/`may-be-missing` with no automatic retry/replay; dispose clears timers.
- Add `tools/ghub-activity-indicator.test.mjs` (node:test, simulated time, fake endpoint) covering every issue success criterion.
- Document operational behavior and remaining correlation limits in `README.md` (new section) and this change's spec/design/tasks.
- No live activation: no wiring into any real chat/MCP/dashboard endpoint, no service/plist change, no change to `tools/ghub-channel-controls.mjs` behavior.

## Capabilities

### New Capabilities
- `activity-indicator`: reliable per-request activity indication (~4s refresh, chat-scoped) with bound terminal confirmation, tracking-loss => unconfirmed, and a single honest 10-minute delayed-response alert (no content, no unavailable recovery command, no duplicate/early/retry, may-be-missing on ambiguous/crash-after-submit).

### Modified Capabilities
- None. Existing channel controls, wake, dashboard, and MCP behavior are unchanged.

## Impact

- New isolated module + tests; `package.json` test script gains the new test file; README gains a documentation section.
- No new runtime dependencies (Node built-ins only). No breaking changes. Live activation remains a separate decision.
