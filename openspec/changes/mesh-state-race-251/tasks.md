# Implementation plan
- [x] SC-1, SC-2: Add controlled inbox and stage lookup barriers in tools/ghub-mesh.test.mjs. Run the MESH-251 cases on original production code (two assertion failures).
- [x] SC-1, SC-2: In `tools/ghub-dashboard-mail.mjs`, serialize sync invocations independently of the outbound ledger, reload after inbox polling, and commit each stage observation against the current matching conversation synchronously.
- [x] SC-1, SC-2: Run both mail/Mesh test files (24 pass) and npm test (1296 pass).
- [x] Map both assertions using the existing node-case adapter and run orca verify (PASS, 2/2).
- [x] Generate approval-exempt bug intent from issue #251 after the issue author corrected the required headings.
- [x] Run gate-code (PASS on production/test diff before adding the Orca adapter; rerun after adapter).
