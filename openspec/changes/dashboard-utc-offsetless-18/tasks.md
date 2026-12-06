# Implementation Plan: dashboard-utc-offsetless-18

This is a local continuation of an earlier isolated candidate, adapted to the
current main checkout. Its earlier approval remains limited to isolated work;
it does not authorize publication or deployment.

The latest local continuation uses main at
`8b0b3b3c4be650478ece38405dd97f77b3778b3a`; the earlier base below is
retained for provenance.

## Tasks

- [x] Inspect issue #18, the existing dashboard behavior, and the earlier
  candidate. Use an isolated checkout of main at
  `4788babdab6b9976db5c2ec482afb9c4cc2432b5`.
- [x] Add the HTTP regression tests before changing production code. Record
  the baseline results and confirm the offsetless timezone hypothesis.
- [x] Update `tools/ghub-dashboard.mjs` to render SQLite's ordering instant
  for parseable text while preserving the existing fallback for other values.
- [x] Document the UTC behavior and the non-ISO, invalid, and non-text cases.
- [x] Run the five focused cases and the complete `npm test` suite on Node 26.
- [x] Replay DASH-021 on the latest main before applying the existing fix,
  and rerun the focused and full suites on the adapted candidate.
- [ ] Run the applicable suite on Node 24 if that runtime is available.
- [ ] Update the code graph and run Orca verify, gate-plan, and gate-code;
  preserve their actual outcomes and limitations separately from test results.
- [ ] Obtain a review of the adapted final diff. Keep it local until a
  separately authorized publication or deployment step.

## Coverage

- DASH-021: offsetless timestamp and one-row keyset pagination.
- DASH-022: explicit offsets and fractional-second and year boundaries.
- DASH-023: SQLite-unparseable and null values retain their prior fallback.
- DASH-024: SQLite-recognized time-only and Julian-day strings.
- DASH-025: parseable non-text values keep their existing null output.

No database migration, event timestamp change, or live service change is part
of this fix. There is no repository build script.
