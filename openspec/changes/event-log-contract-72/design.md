# Design: event-log-contract-72

Issue: #72 (approved, `bug`). This document records what was
measured on the branch base `71a4f9a3`, what the issue and its clarification
already decided, and which parts are still a proposal for review.

## Contract decision (decided on the issue)

- Ceiling: **4096 bytes of the serialized UTF-8 line, newline delimiter not
  counted**. This is what the readers measure today; a 4096-byte line is
  returned, a 4097-byte line is not.
- It is defined **once** and used by the writer, the pre-flight check and every
  reader. Changing it later is changing that one constant.
- The detailed read path gets a **new total-bytes bound**, independent of the
  per-record ceiling. The per-record read bounds that already exist and the
  source of each reader stay as they are.
- 4096 describes current behaviour, not a product decision: no producer
  measurement exists. In-repo, the only producer is the CLI `emit` path
  (`buildEvent` + `validateEvent` + `appendEvent`), plus tests; the dashboard
  and the MCP server only read.

## What is measured now (branch base `71a4f9a3`, Node v24.22.3)

One envelope shape (`HEARTBEAT`, one payload field) costs 140 serialized bytes
in the measurement below; a different envelope shape costs a different amount,
so the ceiling is a byte budget on the whole line, not on the payload.

| written event | appendEvent | tail reader | pageEvents |
|---|---|---|---|
| 4096-byte line | accepted, 4097 bytes on disk | 1 record, unreadable 0 | 1 event |
| 4097-byte line | accepted, 4098 bytes on disk | 0 records, unreadable 1 | 0 events |
| 5000-char payload (5140-byte line) | accepted, 5141 bytes on disk | 0 records, unreadable 1 | 0 events |

The multi-byte boundary sits at the same byte count, not the same character
count: 1318 characters of U+1EBF are 4094 bytes and are returned, the next
character is 4097 bytes and is dropped. There is no 4095/4096-byte step for
that character because one character is three bytes.

Three-path store (one valid `HEARTBEAT`, one schema-invalid line, one oversized
record; 131 + 75 + 5140 = 5349 bytes):

| path | returned | reports loss | enforces schema | enforces 4096 |
|---|---|---|---|---|
| `createEventLogTailReader` | 1 record | yes, `unreadable: 2` | yes | yes |
| `pageEvents` | 1 event | no field exists | yes | yes |
| `readEventsDetailed` / `readEvents` | 3 records | `unreadable: 0` | no | no |

- `pageEvents` returns `{ events, cursor, scannedBytes }` and
  `scannedBytes: 5349` covers every byte including both dropped lines: the byte
  budget is not cheated, the defect is that no field can carry "a record was
  dropped in this range".
- With `maxBytes: 400` the same call returns 0 events, `scannedBytes: 400` and a
  cursor: nothing distinguishes a page cut short from a range that legitimately
  began at an oversized record.
- `ghub-log tail` prints the three lines to stdout, writes 0 bytes to stderr
  and exits 0.
- The store file is byte-identical after all of these reads.

## Components

| file | what changes |
|---|---|
| `tools/ghub-log.mjs` `validateEvent` (41-55) | unchanged rule; gains no size check of its own — the ceiling is on the serialized line, not on a field |
| `tools/ghub-log.mjs` `appendEvent` (79-92) | serialize once, check the byte count, reject before `mkdirSync`/write |
| `tools/ghub-log.mjs` new serializer + ceiling constant | one function that turns an event into its line and its byte count; one exported constant for 4096 |
| `tools/ghub-log.mjs` new pre-flight | same schema rule and same serializer, returns the same error text `appendEvent` would throw |
| `tools/ghub-log.mjs` `readEventsDetailed` (104-127) | same validation and ceiling, a dropped count by cause, and a total-bytes bound |
| `tools/ghub-log.mjs` `parseLines` (174-193) | reads the shared constant instead of a default parameter |
| `tools/ghub-log.mjs` `pageEvents` (445-541) | reads the shared constant; cursor carries cause and count; result carries a dropped count and reason |
| `tools/ghub-log.mjs` CLI `tail` (606-615) | warns on stderr when records were withheld |
| `tools/ghub-dashboard.mjs` `/api/events` (837-853) | passes the loss state through in the response |
| `dashboard/app.js` (531-543) | shows the incomplete state of the events panel instead of only "Events shown newest first." |

`tools/ghub-sessions.mjs` already has the page-level vocabulary the issue asks
the other surfaces to adopt: `missing-session-id`, `unusable-record`,
`unreadable-record`, `windowed-read`, `truncated`, with
`complete === false` implying a non-empty `incomplete_reasons` (its source
reads the tail reader, so the new counts reach it through the same `unreadable`
/`dropped` channel).

## Serializer and rejection ordering

- One function, e.g. `serializeEvent(ev) -> { line, bytes }`, where
  `bytes = Buffer.byteLength(line, 'utf8')` and `line` excludes the newline.
  `appendEvent` writes `line + '\n'`; the count it checks and the bytes it
  writes come from the same call, so they cannot diverge.
- `appendEvent` order: `validateEvent` -> serialize -> ceiling check -> reject
  or write. On reject: nothing is created, no directory, no file.
- Error text names the serialized size and the limit and never the payload:
  e.g. `event too large: serialized line is 4097 bytes (limit 4096)`. The
  payload is what is being refused, so echoing it in the error would put it in
  logs that the record itself was refused for.
- The pre-flight is a separate exported check with the same two rules, for
  callers whose own effect must not be committed first. It does not make the
  two writes atomic: if the caller's effect and the event must both hold, that
  needs an outbox or a shared transaction, and this change does not claim it.
  `appendEvent` validates regardless, so a skipped pre-flight or a mutation
  after it is still refused.
- Warning without rejection is not an option: a warning that leaves an
  unreadable record is the defect being reported.

## Loss channel on the paged path (proposal, for review)

Today the cursor is `base64url(JSON { file, offset, skip })` and the single
boolean `skip` means both "first byte is not a delimiter, the write is not
finished" and "line longer than the ceiling". Cause and count cannot survive a
page boundary because the cause is gone as soon as the cursor is encoded.

Proposal:

- Cursor payload becomes `{ file, offset, skip: 'oversized' | 'unfinished' | false, dropped: { oversized, invalid, unfinished } }`,
  with decoding still rejecting an unknown `skip` value; a cursor with the old
  boolean shape stays decodable so a page already open in a browser does not
  break.
- A line abandoned because it passed the ceiling is counted once, at the point
  it is abandoned, not once per page it was scanned across.
- Result gains the count and the reason, e.g.
  `{ events, cursor, scannedBytes, dropped: <n>, incomplete_reasons: [...] }`,
  reusing the sessions reason words (`oversized-record`, `unfinished-write`,
  `invalid-record`, `truncated`) so both surfaces read the same.
- `/api/events` adds the same fields next to `source`, `events`, `next`; a
  range with a dropped record is not reported as complete. The dashboard shows
  the count instead of only "Events shown newest first."
- `source: 'available'` keeps its current meaning (the store could be read);
  incompleteness is carried by the new fields, exactly as the sessions page
  does with `complete` / `incomplete_reasons`.

As implemented (GREEN group 3), the cursor stays `{ file, offset, skip }` and
`skip` is the cause itself: `false`, or one of `oversized`, `unfinished`,
`cut-short`. The separate `dropped` object the sketch above proposed is not
needed, because a cause on the cursor already means that record was counted in
the page that abandoned it - storing the count as well would create two places
that could disagree. A page counts a record exactly once: when the line
completes with a parse or schema failure (`invalid`), when it passes the ceiling
(`oversized`), when the file's last line has no delimiter yet (`unfinished`), or
when the byte budget forces the page to abandon a line it cannot hold
(`cut-short`). A cursor with a boolean `skip` - one a browser may still hold
from the old build - is read as `cut-short` with the count still pending, so
that record is counted once by the page that continues it rather than not at
all. A cursor naming `invalid` is refused: this reader never stops mid-record on
that cause, so such a cursor did not come from it.

## Detailed read path

- `readEventsDetailed` currently does one `readFileSync` per monthly file into a
  string: a per-record ceiling would do nothing for its peak memory, which is
  why the total-bytes bound is a separate requirement.
- Shape: `{ records, unreadable, dropped | truncated }` where the counts are
  broken down by cause and the total bound marks the result incomplete. Exact
  field names are a proposal; the requirement is that a count and a reason
  reach the caller.
- **The total bound's value is not chosen here.** It is new behaviour with no
  measurement yet; it should be picked from a measured store (the sessions
  window is 1 MiB and was chosen by measurement), and it stays a separate
  constant from the per-record ceiling.
- `readEvents` returns a bare array today (`readEventsDetailed(dir).records`) and its consumers
  branch on the shape (`ghub-sessions.mjs` checks `Array.isArray(answer)`), so
  the smallest change is: the array keeps only validated records, and the
  counts come from `readEventsDetailed`. `tailEvents` and the CLI `tail` stop
  printing records the bounded readers reject, and the CLI reads the detailed
  result to get the count. Whether `readEvents` itself should carry a count
  (a shape change for its callers) is an open item.

## Old data, sessions, and what is deliberately not done

- No record already in a store is rewritten, truncated or deleted. A record the
  readers reject because of its size is counted and surfaced.
- Per-row `unknown` synthesis in sessions is not added: a session whose only
  record was dropped has no row, and the page carries the reason. The
  page-level incompleteness already in `ghub-sessions.mjs` is the baseline.
- No raw/forensic reader is added unless something needs one; if it is ever
  added it must be named as such and carry its own resource bound, so it cannot
  be mistaken for a validated event source.
- No claim of atomicity between a caller's effect and the event write.

## Test strategy

Scenarios are in `specs/event-log-contract-72/spec.md` (EVL-001..EVL-019). The
change's tests belong under `tests/event-log-contract-72/` as a bridge over the
Node test files, the way `tests/dashboard-utc-offsetless-18/` bridges the
dashboard HTTP tests, with `.traceability.yaml` mapping each scenario id to its
test.

| area | scenario ids | kind |
|---|---|---|
| ceiling at the boundary, ASCII and 3-byte characters, delimiter outside | EVL-001..003 | unit, exact bytes |
| append rejection, pre-flight agreement, mutation between them, no payload echo | EVL-004..006 | unit |
| three paths agree on a mixed store; CLI tail warns | EVL-007..008 | unit + CLI subprocess |
| loss count and reason across pages, spanning record counted once, tight budget | EVL-009..013 | unit + HTTP |
| total-bytes bound for the detailed path | EVL-014..015 | unit |
| source file unchanged; dropped-only session; unvalidatable session id | EVL-016..018 | unit |
| `readEvents`/`tailEvents` stop returning unvalidated records | EVL-019 | unit |

The RED suite is `tools/ghub-log-contract.test.mjs` (19 `node:test` cases named
`EVL-001`..`EVL-019`), bridged by `tests/event-log-contract-72/orca.test.ts` and
mapped by `.traceability.yaml`. Measured on the branch base `71a4f9a3`: 17 cases
fail with assertion errors; EVL-017 and EVL-018 already hold on the tail reader
today and stay as regression guards. `orca verify event-log-contract-72` executes
all 19 mapped assertions and records the run as red. The file is not added to
the `npm test` list in `package.json` until the GREEN commit: a deliberately red
case would break every other change's suite run.

## Contract the RED tests fix

The RED suite pins these names, so the implementation follows them:

- `MAX_EVENT_LINE_BYTES = 4096`, exported once and read by the writer, the
  pre-flight check and every reader.
- `preflightEvent(ev)`: `null` when the event may be appended, otherwise the exact
  message `appendEvent` throws — the same two rules and the same serializer.
- `readEventsDetailed(dir, { maxTotalBytes })` returns
  `{ records, unreadable, dropped: { invalid, oversized, truncated }, incomplete_reasons }`.
  `unreadable` is the count not returned, `dropped.truncated` is the number of
  records the total bound stopped it from reading, and the reason words are the
  sessions words (`invalid-record`, `oversized-record`, `truncated`).
- `pageEvents(...)` returns `{ events, cursor, scannedBytes, dropped, incomplete_reasons }`:
  `dropped` is a count and the reasons are `oversized-record`, `invalid-record`,
  `unfinished-write`, `page-cut-short` (a `maxBytes` too small for one record)
  and `not-regular-file` (a log-named entry that is not a regular file).
- `readEventsDetailed` also carries `overBound`: true when the bound could not
  be honoured because the newest record alone is larger than it. The record is
  still returned whole and `dropped.truncated` still counts only the records the
  bound withheld, so the count is never inflated by a record the caller got.

## Review fixes (PR #77)

Two findings of the aura/miriam review changed the contract above and were
fixed RED-first:

- **A bound below one record.** `maxTotalBytes` smaller than the newest record
  stopped the trim loop with `dropped.truncated: 0` and an empty
  `incomplete_reasons`: a read holding more than its bound allowed certified
  itself complete. It is now marked (`overBound` and the `truncated` reason).
  Reach: only a caller that passes a bound smaller than one record - the default
  is 1 MiB and a line is capped at 4096 bytes.
- **A planted link read by the detailed and the paged reader.** `scanLines`
  opened with a plain `openSync(path, 'r')` and `pageEvents` listed with
  `stat`; the tail reader already refused non-regular files with `lstat` +
  `O_NOFOLLOW`. Both readers now open a log the same way (lstat, then
  O_NOFOLLOW, then fstat on what was opened), and an entry that is not a regular
  file is counted instead of dropped in silence: `dropped.not_regular` with the
  reason `not-regular-file` in the detailed result, `dropped` with the same
  reason in a page. A name that is gone by the time the reader reaches it is
  neither read nor counted. `not-regular` is not a cursor cause (this reader
  never stops inside such an entry) and a non-regular entry is never a cursor
  target either - an offset in a file nobody read means nothing: the page that
  steps over it counts it, once.
- A failure to open a file that is a regular file (EACCES, EIO) is thrown, not
  counted as an omission: it is an error of the read, not a silently skipped
  entry. This is what the reader did before the change.
- `readEvents` is unchanged and stays `readEventsDetailed(dir).records`: the
  bound it inherits is what #72 asks for and what the CLI tail and the sessions
  source already read.

The scenarios that pin these are EVL-020..EVL-022 in the spec, bridged in
`tests/event-log-contract-72/orca.test.ts` and mapped in the traceability file.
  The cursor carries the cause and the count, so a record read across a page
  boundary counts once over the sequence.
- `/api/events` carries the same `dropped` and `incomplete_reasons` next to
  `source`, `events`, `next`.
- `ghub-log tail` prints only validated records on stdout, writes the count and
  the reason to stderr, and keeps exit code 0.

## Open items

1. The total-bytes bound for `readEventsDetailed`: value and whether the partial
   result is returned with a marker or withheld.
2. The response field names for the loss channel are now fixed by the RED tests
   (see "Contract the RED tests fix"); the requirement was the count and the
   reason, not the spelling, but a test needs one spelling.
3. The CLI `tail` exit code when records were withheld is pinned to 0 by EVL-008:
   a stderr warning and unchanged exit 0, because the issue asks the CLI to warn
   rather than certify silently and does not ask for a new failure mode.
4. Whether the ceiling constant stays 4096 once a real store can be measured.
5. Whether `readEvents` itself carries a count (a return-shape change for its
   callers) or whether the counts stay on `readEventsDetailed`.
