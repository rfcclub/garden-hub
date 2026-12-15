# Proposal: event-log-contract-72

Issue: #72, label `bug` (approved). The issue body is the
intent of record; this proposal restates it so the change folder agrees with it.

## Why

The event writer and the three readers do not share one definition of a valid
record. `validateEvent` bounds no field by size and `appendEvent` writes
`JSON.stringify(ev) + '\n'` whatever its length, while the only ceiling
(4096 bytes per line) exists only on the read side, in `parseLines` and
`pageEvents`. A record can therefore be written without complaint and then be
invisible to the dashboard, and the paged path has no field in which to say so.

Re-measured on the branch base `71a4f9a3`: with a three-line store (one valid
`HEARTBEAT`, one schema-invalid line, one `INSIGHT_PROPOSED` with a 5000-char
payload) the tail reader returned 1 record and `unreadable: 2`, `pageEvents`
returned 1 event with `scannedBytes` covering every byte of all three lines and
no loss field, `readEventsDetailed` returned 3 records with `unreadable: 0`,
and `ghub-log tail` printed 3 lines to stdout, wrote 0 bytes to stderr and
exited 0.

## What Changes

- One definition of a valid record: schema validation plus one hard ceiling on
  the serialized UTF-8 line, 4096 bytes, the newline delimiter not counted,
  defined once and used by the writer, the pre-flight check and every reader.
- `appendEvent` rejects an over-limit event before writing anything, with a
  message that names the serialized size and the limit and does not echo the
  payload.
- A pre-flight check with the same schema rule and the same serializer lets a
  caller refuse before it commits its own effect; `appendEvent` still validates
  and rejects on its own, because a caller can skip the pre-flight or mutate
  the object after it.
- `readEventsDetailed` (and therefore `readEvents`) applies the same validation
  and the same ceiling and reports a count of what it did not return; the
  detailed path also gets a total-bytes bound, independent of the per-record
  ceiling.
- `pageEvents`, the `/api/events` response and the CLI `tail` carry a count and
  a reason for dropped records; the cursor carries the cause and the count so a
  record that spans a page boundary is counted once, and an oversized record
  stays distinguishable from an unfinished trailing write.
- Existing oversized or schema-invalid records are counted and surfaced. No
  file is rewritten or deleted: the store is append-only and the historical
  bytes are evidence.

## Capabilities

### New Capabilities

- `event-log-contract-72`: one serialized-line ceiling shared by writer and
  readers, write-time rejection, a total-bytes bound for the detailed read
  path, and a loss count with a reason on every read surface.

### Modified Capabilities

- none. No spec in `openspec/` describes the event log yet; the behaviour that
  changes is the read and write contract of `tools/ghub-log.mjs` and the
  `/api/events` surface of `tools/ghub-dashboard.mjs`.

## Impact

- `tools/ghub-log.mjs`: `appendEvent`, `validateEvent`, `readEventsDetailed`,
  `readEvents`, `tailEvents`, `parseLines`, `pageEvents`, the CLI `tail`.
- `tools/ghub-dashboard.mjs`: the `/api/events` response; `dashboard/app.js`
  renders the loss state of the events panel.
- `tools/ghub-sessions.mjs`: consumes `readEventsDetailed`/the tail reader and
  already reports page-level reasons (`unreadable-record`, `windowed-read`);
  the new counts have to reach those reasons instead of being dropped.
- Tests: `tools/ghub-log.test.mjs`, `tools/ghub-log-tail.test.mjs`,
  `tools/ghub-dashboard.test.mjs`, `tools/ghub-sessions.test.mjs`, and the
  change's own suite under `tests/event-log-contract-72/`.
- Not in scope: rewriting or deleting historical records; any claim of
  atomicity between a caller's own effect and the event write; changing the
  source or the existing per-record read bounds of either reader.

## Status

The change folder now exists through the approved-issue gate: `orca issue open
72 --name event-log-contract-72` produced `intent.md` on 2026-12-15 after the
hand-written documents were moved to `$TMPDIR` and restored, no loss; see
`tasks.md` for the exact sequence. Spec, design, plan and the RED suite
(`tools/ghub-log-contract.test.mjs`, EVL-001..EVL-019, bridged by
`tests/event-log-contract-72/orca.test.ts`) are written. No production code is
written until that suite is green.
