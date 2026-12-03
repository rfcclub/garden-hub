# Implementation plan: drop-wake-hint-22

## Task 1: Selection and binding
Files: `tools/ghub-mcp-wake.mjs`, `tools/ghub-mcp-server.mjs`, `tests/common-mcp-channel-wake/specs/drop-wake.test.ts`.
1. Write RED tests for unchanged unset behavior, forced/auto drop selection, no on-wire capability, private directory validation, symlink/store-subdirectory refusal and missing messages directory without mkdir (SC-1, SC-3).
2. Extend adapter selection and validate the drop/store/messages binding at initialization; arm watcher before initial scan, preserving all non-drop behavior.
3. Run the focused tests GREEN.

## Task 2: Safe no-clobber producer
Files: `tools/ghub-mcp-wake.mjs`, `tests/common-mcp-channel-wake/specs/drop-wake.test.ts`.
1. Write RED tests for envelope contents and recipient boundaries, full store tag, fsync/exclusive open/link, idempotence, two-producer races, final collision validation ladder, and no final deletion (SC-1, SC-3).
2. Install minimal hints using an exclusively created private temp, fsync and no-clobber hard link; validate and preserve pre-existing finals.
3. Write RED tests for temp-open EEXIST, rename-aside/replacement against the held descriptor, and unlink failure. Add identity-checked own-temp cleanup and report failures without deleting unknown entries.
4. Run focused tests GREEN.

## Task 3: Lifecycle, threshold and failure handling
Files: `tools/ghub-mcp-server.mjs`, `tools/ghub-mcp-wake.mjs`, `tests/common-mcp-channel-wake/specs/drop-wake.test.ts`.
1. Write RED tests for delivered/suppressed callbacks, successful acknowledgement, watcher-arm/runtime failure, directory invalidation, unsupported link, terminal disabled state and fresh connection recovery (SC-1, SC-2).
2. Reconcile on T1/T2/T3 only while enabled; disable once on fatal binding/watcher/filesystem errors and preserve already written files.
3. Write RED tests for the 1,000-hint best-effort per-tag/per-recipient threshold and concurrent overshoot without a claimed hard bound; stop creation without removing files.
4. Run focused tests GREEN and all existing wake tests.

## Task 4: Documentation and verification
Files: `docs/channel-wake.md`, `INSTALL.md`.
1. Document setup, dedication, permission and no-receiver/no-pruning boundaries; state missed wake, accumulated hints, soft threshold, fsync limits and path tag limitations.
2. Run `npm test`, `npm run test:wake`, syntax/build checks, `orca verify`, `orca gate-plan`, `orca gate-code`, and `graphify update .`; retain real RED/GREEN and gate evidence.
3. Compare an independent history scan against the live published base before any authorized push. Do not merge, deploy or touch installed copies.
