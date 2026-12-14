# Self-Check

## Claims
- Added isolated `tools/ghub-activity-indicator.mjs` (`createActivityTracker`): per-request activity indication (~4s refresh, chat-scoped coordination), bound terminal confirmation only (`completed`/`failed`/`cancelled` for the exact requestId), tracking-loss => `unconfirmed`, and a single 10-minute delayed-response alert with outcomes `sent`/`failed`/`may-be-missing` (latch persisted before submit; crash-after-submit recovers as may-be-missing; never retried/replayed). No live endpoint wiring; live activation remains a separate decision.
- Added `tools/ghub-activity-indicator.test.mjs` (node:test, manual scheduler + fake endpoint, simulated time, no wall-clock sleeps) covering ACT-001..ACT-018, plus validation and persistence content-freeness checks. Wired the new test file into `npm test`.
- Documented operational behavior and correlation limits in `README.md` ("Activity indication and delayed-response alerts"), including the not-proof rule, bound-evidence requirement, may-be-missing semantics, and no-live-wiring statement (ACT-019).

## Evidence
```json
[
  { "type": "command", "command": "orca gate-plan activity-indicator-32", "exit_code": 0, "output": "Plan verdict: PASS (trust 100, 5 locked criteria)" },
  { "type": "command", "command": "node --check tools/ghub-activity-indicator.mjs", "exit_code": 0, "output": "clean" },
  { "type": "command", "command": "node --test tools/ghub-activity-indicator.test.mjs", "exit_code": 0, "output": "20 pass 0 fail" },
  { "type": "command", "command": "npm test", "exit_code": 0, "output": "603 pass 0 fail 2 skipped (after npm install; before install, 3 pre-existing jsdom-missing suite failures reproduced identically on clean origin/main)" },
  { "type": "command", "command": "npm run test:orca", "exit_code": 0, "output": "15 passed" },
  { "type": "command", "command": "npm run test:wake", "exit_code": 0, "output": "58 passed" },
  { "type": "command", "command": "npx vitest run tests/client-auto-wake/specs tests/github-issue-approval-action", "exit_code": 0, "output": "12 passed" },
  { "type": "file", "file": "tools/ghub-activity-indicator.mjs", "content": "createActivityTracker with per-request timers, bound-terminal confirm, alert latch-before-submit, may-be-missing recovery, dispose clearing timers, content-free persistence" },
  { "type": "file", "file": "tools/ghub-activity-indicator.test.mjs", "content": "ACT-001..ACT-018 simulated-time tests including two-requests-one-chat, lost ownership, restart, failed/ambiguous alert, crash-after-submit" }
]
```

## Known Limitations
- No live chat adapter: `sendIndicator`/`sendAlert` are injected sinks; wiring a real endpoint (and its bound per-request terminal evidence) is a separate activation decision. Without bound evidence the tracker honestly reports `unconfirmed`.
- Alert delivery is at-most-one-attempt with `may-be-missing` ambiguity; exactly-once across crashes/ambiguous API responses is explicitly not claimed.
- Without `stateRoot`, tracking is memory-only; a restart loses records (documented). With `stateRoot`, restart recovers records as `unconfirmed`/`may-be-missing` and never resumes timers or replays requests.
- An indicator transport failure stops refreshing for that request (outcome `unconfirmed`) rather than retrying blindly; the single 10-minute alert is still considered from the safely-known record.
- The tracker cannot cancel remote work or verify execution; `confirm` is the hosting adapter's bound-evidence assertion.

## Unresolved Assumptions
- The hosting adapter can supply opaque per-request ids and bound terminal evidence on acceptance/termination; the tracker deliberately never correlates by message text.
- `supervisionAvailable()` is the adapter's honest availability predicate; when it is false at the 10-minute mark the alert is skipped (recorded, never claimed, never fired late).
- The ambiguous-alert taxonomy is sink-defined: resolve = sent, reject = failed, resolve `{ uncertain: true }` = may-be-missing, plus the persisted-submitting restart path; documented in README/design.
