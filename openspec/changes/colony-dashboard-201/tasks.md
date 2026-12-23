# Tasks

- [x] SC-1, SC-2, SC-3, SC-4: Add RED tests COLONY-201-1/2/3 in `tools/ghub-dashboard-overview-ui.test.mjs` before editing production. Test navigation, current execution, node identity and missing/partial repository evidence.
- [x] SC-1, SC-4: In `dashboard/index.html`, make Colony the default Floor with repository cards, queue, workers, CLI and review sections plus Approve/Focus. Move existing panels intact into Track progress and link from desktop and mobile.
- [x] SC-2, SC-3: In `dashboard/app.js`, join open work orders to current active attempt evidence by order ID; never use closed orders, stale leases or absent execution-start evidence as running. Keep keyed cards by order ID and perform FLIP only for actual transitions when motion is permitted. Load at most six repository projects every ten minutes, preserving unknown and partial counts.
- [x] SC-1, SC-2: In `dashboard/app.js`, render CLI observations and owner queue categories using text-only nodes and safe existing links; report unsupported host, approval, and priority fields explicitly.
- [x] SC-3, SC-4: In `dashboard/styles.css`, add 7:3 desktop sections, responsive grids and sparse spheres; disable motion for inactive/stale sources and reduced motion.
- [x] SC-1, SC-2, SC-3, SC-4: Run Node DOM regressions, complete npm test, browser walkthrough, Orca verify and Seal gates. Record actual outputs and limitations.
