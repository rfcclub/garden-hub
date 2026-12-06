# Plan: operational overview

## Task 1: Work projection

- [ ] RED: synthetic SQLite + real loopback HTTP test covers configured states,
      case-insensitive allowlist, filtering before cap, cutoff and unavailable.
- [ ] Implement bounded read-only projection and rerun GREEN.

## Task 2: Milestones

- [ ] RED: fake GitHub runner / fixed transport tests cover selected allowed
      repository, unsafe scope, GitHub errors, partial page and zero total.
- [ ] Add the single bounded endpoint and projection, then rerun GREEN.

## Task 3: Floor

- [ ] RED: DOM test demands visible lane, active projects, review work and
      milestones, safe remote text and honest unavailable/partial/empty states.
- [ ] Implement the compact layout and lifecycle-safe refresh, then rerun GREEN.
- [ ] RED: leave Floor with work and milestone requests pending, complete them
      both before and after return, and confirm results or errors are restored
      without duplicate requests; also exercise pagehide without hidden rendering.
- [ ] Cache in-flight results across navigation and retain refresh bounds, then
      rerun those regressions GREEN.

## Task 4: Verify

- [ ] Run the focused tests and full existing suites, including Orca and wake.
- [ ] Map each overview scenario to its executed Node cases through the existing
      guarded Vitest adapter; ensure a missing Node case cannot appear green.
- [ ] Run Orca plan, verify and code gates; report every verdict as returned.
- [ ] Update graph in the isolated checkout and inspect a desktop/mobile preview.
- [ ] Request independent review; publication and deployment remain separate.
