# Tasks

- [x] Add failing workload endpoint fixture tests for current running work, current review, requeued historical running, expired leases, missing view and unconfigured repositories in `tools/ghub-dashboard-workload.test.mjs`. Extend `readWorkOrderStatus` with `liveOnly` and bind `WHERE is_current = 1 AND state IN ('queued', 'claimed', 'running')` when selected. Use it in `tools/ghub-dashboard.mjs` to add `attempt_evidence` to `/api/work-orders`; keep the existing payload and fail independently.
- [x] Add failing DOM test in `tools/ghub-dashboard-overview-ui.test.mjs` for work/review execution counts and current attempt labels. Match evidence by order ID, show verified running counts only, and display missing evidence as unknown. Keep legacy lanes and historical records.
- [x] Run both workload tests, adapter tests, and Orca verify and gate-code with formal verification enabled.
