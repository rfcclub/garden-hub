# Tasks: event-log-contract-72

Issue: rfcclub/garden-hub#72 (`bug`, `orca:approved`, `assigned:rina`). The issue
body is the intent of record.

## Gate state

- `orca issue classify 72` -> `#72: conforming (bug)`.
- `orca issue open 72 --name event-log-contract-72` was refused until 2026-12-15
  because this folder already existed, so the gate had never produced `intent.md`
  for it. Resolved without loss and without relaxing the gate: the hand-written
  documents (`proposal.md`, `design.md`, `specs/`, `tasks.md`) were copied to
  `$TMPDIR`, the checksums compared, the folder removed, the gate run, and the
  documents restored next to the generated `intent.md`.
- The gate generated `intent.md` from the issue body and its own three-line
  `tasks.md`; both are kept. The gate's tasks are reproduced verbatim below and
  the plan that the owner asked for continues under "Planned tasks".

## Gate-scaffolded tasks (verbatim from `orca issue open 72`)

- [x] Write a failing regression test that reproduces the bug (this is the success criterion) - the RED suite in `17c7e42`.
- [x] Fix the bug until the regression test passes - GREEN on `2411cc4` and `7d55bc6`.
- [ ] Run the full suite - not run: the delegated scope excludes `npm test` (it builds the server). The focused suites are recorded below.

## Planned tasks

- [x] Confirm the issue is still `orca:approved` and this change is unclaimed
  (`assigned:rina`, no other branch for #72); re-read the issue body as the
  intent of record.
- [x] Write the spec (`specs/event-log-contract-72/spec.md`, EVL-001..EVL-019) and
  the design (`design.md`) with the contract the ceiling and the loss channel
  have to satisfy.
- [x] Commit the RED suite: `tools/ghub-log-contract.test.mjs` (19 cases,
  `EVL-001`..`EVL-019`) bridged by `tests/event-log-contract-72/orca.test.ts`,
  with `.traceability.yaml` mapping every scenario id. Measured on
  `71a4f9a3`: 17 fail with assertion errors, EVL-017 and EVL-018 already hold
  on the tail reader and stay as regression guards.
- [x] GREEN group 1 - add the shared ceiling constant and one serializer in
  `tools/ghub-log.mjs`; have `appendEvent`, the pre-flight check, the tail
  reader and `pageEvents` measure with them (EVL-002, EVL-003, EVL-006). EVL-001
  is only half covered by this group: its write-side assertions pass, its
  reader-side ones (`pageEvents.dropped`, `readEventsDetailed.unreadable` on a
  record already in the store) belong to the readers group below.
- [x] GREEN group 1 - reject an over-limit event in `appendEvent` before any
  directory or file is created, and export the pre-flight check with the same
  two rules and the same message (EVL-004, EVL-005).
- [x] GREEN group 2 - give `readEventsDetailed` the schema check and the
  per-record ceiling the bounded readers apply, a loss count broken down by
  cause (`dropped.invalid`, `dropped.oversized`, `dropped.truncated`) with
  `incomplete_reasons`, and its own total-bytes bound chosen from measurement
  (EVL-014, EVL-015, EVL-019; EVL-016 follows). `readEvents` and `tailEvents`
  return only validated records now. Three decisions this group had to take:
  (a) `unreadable` counts every record the read did not return, whatever the
  cause, so a caller checking only that field cannot certify a truncated read;
  (b) the bound is spent on the newest records, so `readEvents`, `tailEvents`
  and the CLI `tail` go on returning the newest events - a bound that kept the
  oldest would have made `ghub-log tail` print records from the middle of a
  large store, which no test would have caught; (c) the reader streams each
  file in 64 KiB chunks with one reused line buffer instead of one
  `readFileSync` per file. EVL-001 and EVL-007 are only half covered here:
  their reader-side assertions on `pageEvents.dropped` belong to the paged
  group below.
- [x] GREEN group 3 - carry cause and count in the `pageEvents` cursor so a record
  spanning a page boundary is counted once and an oversized record stays
  distinguishable from an unfinished trailing write (EVL-001, EVL-007,
  EVL-009..012). The result now carries `dropped` (a count) and
  `incomplete_reasons` (`oversized-record`, `invalid-record`, `unfinished-write`,
  `page-cut-short`); the cursor's `skip` is the cause of the line the page was
  cut inside, and a cause on the cursor means that record is already counted, so
  the continuation cannot count it again. A cursor written before this change
  carries a boolean and stays decodable; it counted nothing, so the page that
  follows counts the record once. Two decisions: (a) a record the budget cannot
  hold is counted in the page that abandons it, not in the page that later
  discards its remaining bytes; (b) an invalid line is only counted once it is
  complete, so `invalid` is refused as a cursor cause while `oversized`,
  `unfinished` and `cut-short` are accepted - a cursor naming a cause this
  reader cannot produce is an invalid cursor.
- [x] GREEN group 3 - surface the loss state in `/api/events` and in the events
  panel of `dashboard/app.js` (EVL-013). The endpoint adds `dropped` and
  `incomplete_reasons` next to `source`, `events` and `next`, and the
  unavailable answer carries `dropped: null` with `source-unavailable` rather
  than a `0` that would read as a complete range. The panel names the count and
  the causes instead of a bare "newest first".
- [x] GREEN group 3 - the CLI `tail` warns on stderr when records were withheld
  (EVL-008); the exit code stays 0, as the design records. `tailEvents` and the
  CLI share one filter, so the CLI reads `readEventsDetailed` once and the
  records it prints and the count it reports come from the same call. The
  warning is not the progress chatter `GHUB_QUIET` silences.
- [x] Confirm by test that reads leave the source file byte-identical and that a
  dropped-only session has no row (EVL-016..018): all three hold, EVL-016 now
  including the CLI `tail` in the same store.
- [x] Add `tools/ghub-log-contract.test.mjs` to the `npm test` list in
  `package.json`: done in `505470a`, after the GREEN commits, so the list never
  carried a red suite. The contract file is now the second entry, next to
  `tools/ghub-log.test.mjs`, and it is the only `tools/*.test.mjs` file the list
  did not have (26 of 26 listed).
- [x] Run the focused cases and record the actual results: see "Measured on the
  merged branch" below. The complete `npm test` was **not** run - the delegated
  scope excludes it (it builds the server), so no `npm test` figure exists for
  this branch.
- [x] Run `orca verify event-log-contract-72`: PASS, 19/19 scenarios, execution
  verified, on the merged head `2d981cf` and again after this file's own
  docs-only edits.

## Measured on the RED commit (17c7e42)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 2 pass, 17 fail
  (all failures are assertion errors, no crash).
- `npx vitest run tests/event-log-contract-72/orca.test.ts --maxWorkers=1
  --no-file-parallelism` -> 20 tests, 3 pass, 17 fail.
- `orca verify event-log-contract-72` -> FAIL, 0 of 19 scenarios covered: the
  mapped assertions run red, which is the RED state and not a coverage claim.

## Measured on GREEN group 1 (ceiling, serializer, pre-flight, append)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 7 pass, 12 fail.
  The five new greens are EVL-002, EVL-003, EVL-004, EVL-005, EVL-006; EVL-017
  and EVL-018 still hold. EVL-001 now fails on its reader-side assertion
  (`pageEvents.dropped`), which is the next group.
- `vitest run tests/event-log-contract-72/orca.test.ts` filtered to the five
  bridge cases of this group -> 5 passed, 15 skipped of 20: the mapped
  assertions of the group are green, the rest of the bridge stays red.
- Regression: `tools/ghub-log.test.mjs` + `tools/ghub-log-tail.test.mjs`
  20 tests, 0 fail; `tools/ghub-sessions.test.mjs` 21 tests, 0 fail;
  `tools/ghub-dashboard.test.mjs` 47 tests, 0 fail.

## Measured on GREEN group 2 (detailed reader: schema, ceiling, loss, bound)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 11 pass, 8 fail.
  The four new greens are EVL-014, EVL-015, EVL-016 and EVL-019. EVL-001 and
  EVL-007 now fail only on their `pageEvents.dropped` assertions (the paged
  group); EVL-008, EVL-009..013 are untouched by this group. EVL-017 and
  EVL-018 still hold.
- `vitest run tests/event-log-contract-72/orca.test.ts` filtered to the four
  bridge cases of this group -> 4 passed, 16 skipped of 20.
- Regression: `tools/ghub-log.test.mjs` 8 tests, 0 fail;
  `tools/ghub-log-tail.test.mjs` 12 tests, 0 fail;
  `tools/ghub-sessions.test.mjs` 21 tests, 0 fail;
  `tools/ghub-dashboard.test.mjs` 47 tests, 0 fail.
- The bound, measured on a 5.3 MiB store of 20k events (271-275-byte lines,
  Node v26.5.0, TMPDIR=/tmp): the whole-store read held 20000 records in
  6.6 MiB of heap; `readEventsDetailed` at its default bound holds the newest
  3813 in 1.3 MiB and reports 16187 in `dropped.truncated`, so
  `records.length + dropped.truncated` is exact. Cost: 38.7 ms to parse that
  store, 70.0 ms to parse and validate it, 70-90 ms for the whole bounded read
  against 39-47 ms for the parse-only read it replaces - the schema check the
  bounded readers already apply is most of the difference, and this bound is a
  memory bound, not a time bound.
- `ghub-log tail --limit 3` over a 12000-event store larger than the bound still
  prints the newest three records (payload `n` 11997, 11998, 11999) and exits 0;
  its stderr is still empty, which is EVL-008 and the next CLI group.

## Measured on GREEN group 3 (paged loss channel, `/api/events`, CLI tail)

- `node --test tools/ghub-log-contract.test.mjs` -> 19 tests, 19 pass, 0 fail.
  The eight new greens are EVL-001, EVL-007, EVL-008, EVL-009, EVL-010, EVL-011,
  EVL-012 and EVL-013; every scenario of the change now holds. On 2411cc4 the
  same file measured 19 tests, 11 pass, 8 fail, so this group took the suite from
  8 red to 0.
- `npx vitest run tests/event-log-contract-72/orca.test.ts --maxWorkers=1
  --no-file-parallelism` -> 20 passed of 20, none skipped (previously 16 skipped).
- Focused regressions, 11 suites, 211 tests, 0 fail: `ghub-log` 8,
  `ghub-log-tail` 12, `ghub-sessions` 21, `ghub-dashboard` 47,
  `ghub-dashboard-slice2` 2, `-slice2-boundaries` 14, `-slice2-ui` 34,
  `-slice2-review` 34, `-dashboard-client` 24, `-dashboard-firstrun` 9,
  `-dashboard-startup` 6. The same 11 suites measured 210 tests, 0 fail on
  2411cc4; the one added test is the events panel case below.
- The events panel case (`tools/ghub-dashboard-slice2-ui.test.mjs`, jsdom) was
  confirmed RED against the unchanged `dashboard/app.js` before it was made
  green.
- Paging invariants over a 20-record store holding 14 valid, 3 invalid and 3
  oversized records: one page of 1 MiB and page sequences at `maxBytes`
  2048/4096/300 all return the same 14 events and the same 6 dropped, and the
  sequence terminates in 1, 9, 6 and 51 pages. A page-capped scan reports
  `page-cut-short` where the whole-range scan reports `oversized-record`: a
  record the budget never let the reader see the end of is not a record it can
  call oversized.
- `npm test` was not run in this group (the delegated scope is the focused
  suites); `tools/ghub-log-contract.test.mjs` is not in the `npm test` list yet,
  which stays with the final GREEN commit.
- `jsdom` and `vitest` had to be present in `node_modules` to run the two UI
  suites: this worktree's `node_modules` held only the `.vite`/`.vitest-cache`
  directory, so the same `package-lock` tree was copied from a sibling worktree
  of this repository (jsdom 31.0.0, vitest 5.0.4). `node_modules` is ignored by
  git; nothing in the commit depends on it.

## Coverage

- EVL-001..003: one ceiling in bytes, delimiter outside it, multi-byte payload.
- EVL-004..006: rejection at write time, pre-flight agreement, no payload echo.
- EVL-007..008: readers agree; the CLI warns instead of certifying.
- EVL-009..013: paged loss count and reason across pages, and `/api/events`.
- EVL-014..015: total-bytes bound for the detailed path.
- EVL-016..018: historical records counted, never repaired; sessions stay
  page-level.
- EVL-019: no unvalidated surface presented as confirmed events.
- EVL-020: a bound smaller than one record still marks the read incomplete.
- EVL-021..022: no reader follows a link or reads a non-regular file, and the
  entry it skipped is counted.

## Measured on the merged branch (`2d981cf` merged `origin/main`; docs after it)

- `2d981cf` merges `origin/main` (`3a53dda`, #76 service re-verify) into
  `rina/issue-72-event-contract` with a normal merge commit, no rebase and no
  conflict. The merge brought `README.md`, `tools/ghub-service.test.mjs` and
  `tools/service/ghub-service.sh`; none of them touches the event contract.
  The remote could not be fetched from this host (no ssh identity), so
  `origin/main` is the ref as fetched at 2026-12-15 09:58 local, `3a53dda`.
- `node --test tools/ghub-log-contract.test.mjs tools/ghub-log.test.mjs
  tools/ghub-log-tail.test.mjs tools/ghub-sessions.test.mjs
  tools/ghub-dashboard.test.mjs` -> 107 tests, 107 pass, 0 fail.
- `node --test tools/ghub-dashboard-slice2.test.mjs
  tools/ghub-dashboard-slice2-boundaries.test.mjs
  tools/ghub-dashboard-slice2-review.test.mjs
  tools/ghub-dashboard-slice2-ui.test.mjs tools/ghub-dashboard-client.test.mjs
  tools/ghub-dashboard-firstrun.test.mjs tools/ghub-dashboard-startup.test.mjs`
  -> 124 tests, 124 pass, 0 fail with a short `TMPDIR`. With the inherited
  session `TMPDIR` the same run is 119 pass, 5 fail, all five FIRST-RUN-1..5,
  all five in `server.listen(socketPath)` with EINVAL: that TMPDIR is longer
  than the 104-byte unix-socket path limit on macOS. It is a property of the
  caller's TMPDIR, not of the change; the same five pass with `TMPDIR=/tmp/...`.
- `node --test tools/ghub-service.test.mjs tools/ghub-service-lock-race.test.mjs`
  -> 88 tests, 88 pass, 0 fail: the suites the merge touched.
- `npx vitest run tests/event-log-contract-72/orca.test.ts --maxWorkers=1
  --no-file-parallelism` -> 20 tests, 20 pass, 0 fail (executed by `orca verify`).
- `orca verify event-log-contract-72` -> PASS, 19 of 19 scenarios, coverage
  100 %, `execution_verified: true`, outcome green, runner vitest 5.0.4 on
  Node v26.5.0, no uncovered scenarios, no reasons. Run on the merged head
  `2d981cf` and again after this file's docs-only edits; both recorded 19/19.
- The complete `npm test` was not run (delegated scope: it builds the server),
  so the branch has no full-suite figure. `npm test` now includes the contract
  file, and every scenario of it passes on its own and through `orca verify`.

## Review of the implementation (final pass)

Looked at the partial-line cursor in `pageEvents`, the total-bytes bound in
`readEventsDetailed`, the scope of the loss the panel reports, and privacy.

- **Partial-line cursor.** Over a 5-record store (3 valid, 1 oversized, 1
  invalid) `events + dropped` equals the number of records for every
  `maxBytes` 1..800 x `chunkBytes` 4096/100/7 x `limit` 1/2/50, with no
  duplicate event and every sequence terminating; the same holds for a
  two-file store and a store with an unterminated tail, `maxBytes` 1..900.
  A forged cursor naming `invalid`, an unknown cause, `null`, an unknown
  file, a negative offset or an offset past the end is refused as
  `invalid cursor`; the pre-change boolean `skip: true` cursor is read as
  `cut-short` with the count still pending, so the record it continues is
  counted once by the page that finishes it.
- **Total byte bound.** Over 40 random mixed stores x 8 bounds from 1 byte to
  1 MiB: `records + dropped.truncated` is the number of valid records,
  `dropped.invalid` and `dropped.oversized` are exact, the newest record is
  always the one retained, and the bound is exceeded only when it holds exactly
  one record - the documented exception, which the per-record ceiling still
  caps at 4096 bytes.
- **Scope - one defect found and fixed (`5eb69fd`).** The panel appends the
  rows of every page it loads, so the rows on screen are one range made of
  several pages, while each `/api/events` answer's `dropped` covers only the
  page it answered. The status line was rebuilt from the current page alone, so
  loading a page that dropped nothing replaced it with "Events shown newest
  first." over rows an earlier page had withheld records from. The withheld
  count and causes now accumulate across pages and restart with the first page.
  The new case in `tools/ghub-dashboard-slice2-ui.test.mjs` was red on
  `7d55bc6` ("Events shown newest first." after the second page) and the suite
  is now 35 tests, 35 pass, 0 fail.
- **Privacy.** The new response fields are a count and fixed reason words;
  `/api/events` still maps every event through `safeEvent` (ts, type, agent,
  project) and nothing else; the rejection message names the size and the limit
  and never the payload (EVL-004, EVL-006); the CLI warning names the count and
  the reasons only; the cursor carries a file name, an offset and a cause, so no
  payload, agent or project name travels in it.

### Outstanding findings (reported, not fixed here)

1. **FIXED in the review-fix commit** (see "Review fixes" below,
   EVL-021/EVL-022). `scanLines`, new in this change, opened a log with a plain
   `openSync(path, 'r')`, so a planted symlink named like a monthly log was
   followed; `createEventLogTailReader` in the same file refuses a non-regular
   file (`lstat` + `O_NOFOLLOW`) and `pageEvents` followed a link as well.
   Nothing but validated records could be returned and no content was echoed,
   but the "a planted link must not become a read" rule the tail reader states
   was not applied to the detailed or paged reader. Both readers now refuse a
   non-regular entry the way the tail reader does, and count it.
2. The readers still treat one record shape differently: a trailing line with
   no delimiter is returned by `readEventsDetailed` (as it always was), left
   unread by the tail reader, and counted as `unfinished-write` by
   `pageEvents`. The design records the first two as inherited behaviour, and
   EVL-010 pins the third.
3. Seen while running, unrelated to this change: FIRST-RUN-1..5 in
   `tools/ghub-dashboard-firstrun.test.mjs` fail with EINVAL when the inherited
   TMPDIR is longer than the macOS unix-socket path limit.

## Out of scope

No rewrite or deletion of any historical record, no atomicity claim between a
caller's own effect and the event write, no change to the source or the
existing per-record read bounds of either reader, no forensic reader unless a
caller is named that needs one.

## Review fixes (PR #77, review at head `7347f82`)

Two findings from the aura/miriam review of #77 were fixed here, RED first,
in one commit with no production code touched before the tests were red.

- **The total bound below one record** (miriam, reproduced by the
  coordinator). `readEventsDetailed` trimmed the oldest records until the
  newest fit; when `maxTotalBytes` was smaller than that record the loop
  stopped with `dropped.truncated: 0` and an empty `incomplete_reasons`, so a
  read that held more than its bound allowed certified itself complete.
  Reproduced with one 512-byte record and `maxTotalBytes: 511`. The record is
  still returned whole (a tail stays a tail) and `dropped.truncated` still
  counts only what the bound withheld - nothing was withheld - so the fact
  travels as `overBound: true` and the `truncated` reason. The default bound
  cannot reach it: a line is capped at 4096 bytes and the bound is 1 MiB, so
  only a caller passing a bound below one record's size sees it.
- **A planted link read by the detailed and the paged reader** (aura). Both
  now open a log the way the tail reader already did - `lstat` before the open,
  `O_NOFOLLOW` on the open, `fstat` on what was opened - and neither reads an
  entry that is not a regular file: the detailed read counts it in
  `dropped.not_regular` with the reason `not-regular-file`, a page counts it
  in `dropped` with the same reason (a new cause in the reason table, not a
  cursor cause: this reader never stops inside such an entry, and such an entry
  is never a cursor target either - the page that steps over it counts it, and
  counts it once). A directory with
  a log name is refused by the same check - the detailed reader used to throw
  `EISDIR` on it - and a name that is gone by the time the reader reaches it is
  neither read nor counted, as in the tail reader. A failure to open a file
  that *is* a regular file (EACCES, EIO) is thrown rather than counted as an
  omission, which is what the reader did before.
- **`readEvents` stays bounded** (aura's inference finding): intended by #72
  ("a total-bytes bound exists for the detailed path"); the only in-repo caller
  is the CLI tail and out-of-repo callers cannot be seen from here. No change.
- **The `pageEvents` ReferenceError finding** (miriam) was not reproduced by
  the coordinator on `7347f82` and was not reproduced here either:
  `node --test tools/ghub-log-contract.test.mjs` is 22 pass / 0 fail, and
  EVL-009/EVL-011 call `pageEvents` over stores that drop records. No change.
- **`pageEvents` cursor targets.** The cursor after a file used to be built by
  opening the next file and reading its size; it is now the first regular log
  after it in the listing the page already made (`lstat`), so no file is opened
  for the cursor and no cursor ever points at an entry that is not a regular
  file. What the page steps over is counted in the page that steps over it, and
  only when that page returns the cursor: the entries are counted once.

Measured, RED (source at `7347f82`, only the three new cases added):
`node --test tools/ghub-log-contract.test.mjs` -> 22 tests, 19 pass, 3 fail.
EVL-020 failed on `overBound` undefined, EVL-021 on `EISDIR` from `readSync`
over the directory with a log name, EVL-022 on the link's record being
returned.

Measured, GREEN:
- `node --test tools/ghub-log-contract.test.mjs` -> 22 tests, 22 pass, 0 fail.
- `node --test tools/ghub-log-contract.test.mjs tools/ghub-log.test.mjs
  tools/ghub-log-tail.test.mjs tools/ghub-sessions.test.mjs
  tools/ghub-dashboard.test.mjs` -> 110 tests, 110 pass, 0 fail (107 before,
  +3; TMPDIR=/tmp).
- `npx vitest run tests/event-log-contract-72/orca.test.ts --maxWorkers=1
  --no-file-parallelism` -> 23 tests, 23 pass, 0 fail.
- `orca verify event-log-contract-72` -> PASS, 22 of 22 scenarios.
- On a store of regular files, `pageEvents` over 72 combinations (`maxBytes`
  1/2/16/64/200/300/4096/65536 x `chunkBytes` 7/100/4096 x `limit` 1/2/50)
  returns the same events, the same dropped count and the same page count as
  `7347f82`, and `readEventsDetailed` at bounds 1..1 MiB returns the same
  record, unreadable and dropped counts - the only difference is `overBound`
  where the bound was passed.
- `npm test` was not run (delegated scope: focused tests only).
