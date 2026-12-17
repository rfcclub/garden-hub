# Implementation Plan: dashboard-service-config-73

## Tasks

### Task 1: RED tests for the configurable installer

**Files:**
- Modify: `tools/ghub-service.test.mjs`

- [x] **Step 1: RED** Add SVC-CONFIG-1..7 covering an unset render, a configured work database, a configured token file, XML escaping, every refused path shape, a symlinked token file, and a configured install. Run `node --test --test-name-pattern=SVC-CONFIG tools/ghub-service.test.mjs`; capture the expected failure.
- [x] **Step 2: GREEN** Add `resolve_work_db` and `resolve_token_file`, teach the renderer two optional fragments, and substitute them in the template.
- [x] **Step 3: Verify** Re-run the focused cases and the whole `node --test tools/ghub-service.test.mjs`; `bash -n` the script.

### Task 2: Documentation and change record

**Files:**
- Modify: `README.md`, `INSTALL.md`
- Add: `openspec/changes/dashboard-service-config-73/`

- [x] **Step 1** Document the deployed-service recipe, the refused shapes, the no-secret rule, and the rollback in README; correct the INSTALL.md sentence that said the installer cannot add a token.
- [x] **Step 2** Record intent, proposal, spec, design and this plan.

## Verification

- [x] `node --test tools/ghub-service.test.mjs`: 103 pass, 0 fail (16 new SVC-CONFIG cases).
- [x] `bash -n tools/service/ghub-service.sh` reports no syntax error.
- [ ] Full `npm test`: 480 pass, 69 fail, and **every failure is pre-existing** — this environment has no `node_modules` (`jsdom`/`vitest` missing) and the sandbox refuses `listen` on `127.0.0.1`. The same 69 fail on the unmodified base (`git stash` re-run: 464 pass, 69 fail; this change adds 16 passing cases).
- [ ] `npm run test:orca`, `npm run test:wake`: not run — `vitest` is not installed and cannot be fetched (no network).
- [ ] Orca `verify`/`gate-plan`/`gate-code`: `verify` runs but reports 0/9 in degraded mode because Vitest cannot be resolved; `gate-plan` refuses (intent has no approval record); `gate-code` requires a self-check. The Node tests themselves pass.
- [x] `plutil -lint` on a rendered configured plist: OK, with `GHUB_WORK_DB` and `GHUB_DASHBOARD_TOKEN_FILE` in `EnvironmentVariables` and no token value.
- [x] A rendered plist with the variables unset is byte-identical to the plist rendered by the committed script.
- [x] A manual end-to-end smoke: a configured server serves `/api/works` as `available` from the configured database, refuses `/api/sessions` without the token (`401`) and answers it with the token (`200`).

## Acceptance Criteria and Assertions

- **SC-1:** Without `GHUB_WORK_DB`/`GHUB_DASHBOARD_TOKEN_FILE`, `print` renders no such keys and every placeholder is substituted (SVC-CONFIG-1).
- **SC-2:** A configured work database and token file appear in the plist, escaped, with the token value absent (SVC-CONFIG-2, -3, -4, -7).
- **SC-3:** Every unusable configured value fails closed with nothing on stdout and no secret echoed (SVC-CONFIG-5, -6).
