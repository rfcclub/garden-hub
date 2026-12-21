# Session read coverage

## 1. Regression tests
- [x] 1.1 [SC-1] In tools/ghub-sessions.test.mjs, SESSION-143 calls readSessions with one valid heartbeat and read: false. Assert one retained session, read: false, complete: false and source-read-failed. Before the fix the adapter returned true.
- [x] 1.2 [SC-2] [SC-3] Repeat with the string 'false'. Assert read: null and source-read-unknown. Check true and the existing omitted-flag fixture still certify complete coverage.

## 2. Implementation
- [x] 2.1 In tools/ghub-sessions.mjs pass adapterRead to projectSessions. Use true for an omitted flag, preserve boolean values, and map other values to null.
- [x] 2.2 [SC-4] Use adapterRead only for the adapter ID. Keep ignoring child reports for that ID and preserve the child-source conflict checks.

## 3. Verification
- [x] 3.1 Run node --test tools/ghub-*session*.test.mjs and npm test. Verify the existing session coverage and remote access tests remain green.
- [x] 4.1 [SC-1] [SC-2] [SC-3] Test nested reads in both source factories and propagate explicit read flags without forwarding unrelated fields.
- [x] 5.1 [SC-1] [SC-4] Compose independent sources in createDashboardServer. Preserve source identity on records and declarations, isolate rejected reads and keep explicit incomplete coverage.
- [x] 5.2 [SC-4] Preserve declared child coverage and reject host ID collisions in SESSION-146.
