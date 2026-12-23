# Tasks

- [x] SC-1, SC-2: Add RED tests ARTBOARD-1 and ARTBOARD-2 in tools/ghub-dashboard-overview-ui.test.mjs. Assert GitHub repository href and satellite label from a verified running order; two review orders with the same assignee retain both order links under one reviewer group; CLI observations stay inside Worklane.
- [x] SC-1: In dashboard/app.js render repository anchor and individual satellite spans using existing allowlisted repository names and running attempt evidence. Use CSS orbital path and sphere rotation with a neutral color for inactive repositories.
- [x] SC-2: In dashboard/index.html place CLI and Forge queue inside Worklane. In dashboard/app.js render reviewer groups keyed by assignee with preserved order card IDs, unknown assignees separate. Maintain detailed Track view.
- [x] SC-3: In dashboard/index.html and dashboard/styles.css use one continuous full-height Approve/Focus rail. Preserve categoryState unavailable, stale, unknown and partial behavior; do not introduce write endpoints.
- [x] SC-4: In dashboard/styles.css animate by default and offer a button that turns motion off (owner request; replaces the reduced-motion override); render no sample data; animate verified running agents and actual state transitions only. Confirm existing COLONY-201-2/3/4 and AGENTS-217-4 still pass.
- [ ] SC-1, SC-2, SC-3, SC-4: Run node --test tools/ghub-dashboard-overview-ui.test.mjs and npm test, browser screenshot and reduced motion checks. Run orca verify colony-artboard-fidelity and orca gate-code colony-artboard-fidelity; run Seal with formal auto. Record failures and unavailable evidence. Keep isolated local preview until owner acceptance.

- [x] Compact both lane queues and retain worker/reviewer avatar identity. Add ARTBOARD-5/6 RED then GREEN; separate work, agents and GitHub timers.
