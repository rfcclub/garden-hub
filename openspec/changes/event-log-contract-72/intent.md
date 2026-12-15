# Intent: event-log-contract-72

Issue: rfcclub/garden-hub#72

Generated from the approved issue. The issue is the intent of record; its edit history is on GitHub.

The event store has three read paths and three different notions of a valid record. A record can be written without complaint and then be invisible to the dashboard, and the paged path has no field in which it could say so. The 4096-byte cap is real but it is the smallest part of the problem; it is a symptom of the writer and the readers not sharing a contract.

Opened separately rather than folded into #68: this is about the event contract, not about that reader. Measured on `71a4f9a3`.

## Repro steps

Measured on `71a4f9a3`, Node v24.22.3, against a throwaway store directory (there is no live event store on the host where this was measured):

1. Write three lines into `events-2026-12.jsonl`: one valid `HEARTBEAT` (180 B serialized), one line that is valid JSON but schema-invalid (`event_id: "x"`, `ts: "nope"`, `type: "NOT_A_TYPE"`, empty `agent_id`; 69 B), and one `INSIGHT_PROPOSED` whose payload is 5000 bytes (5185 B serialized).
2. Run `GHUB_EVENTS_DIR=<dir> node tools/ghub-log.mjs tail` — the CLI path in the table below.
3. Call `readEventsDetailed`, `readEvents` and `pageEvents` on the same directory — the other two read paths.

## Expected

The writer rejects a line over the ceiling at write time instead of accepting it; the three read paths agree on which records are valid; `/api/events` can say that records were dropped in the scanned range and why; and the CLI carries that count instead of printing unvalidated lines. Stated as testable criteria in Acceptance criteria below.

## Actual

Re-measured 2026-12-15, same commit and Node as above, same three-line store:

- the CLI prints **3 lines to stdout, writes 0 bytes to stderr, and exits 0** — it certifies both the schema-invalid line and the oversized one as events;
- `pageEvents` returns **1 event of 3** with `scannedBytes` 5437, i.e. every byte including both dropped lines, and has **no field in which to report the drop**;
- `readEventsDetailed` returns **3 records with `unreadable: 0`** — it does not validate and does not bound, so it disagrees with the bounded paths about what a record is.

## Environment

- commit `71a4f9a3` on `main`; Node v24.22.3; read-only inspection, no code change.
- a throwaway event store under a temporary directory. No live event store exists on the host where this was measured, which is why the payload distribution of real producers is not measurable there and is recorded below as an absence of data rather than as evidence that the current ceiling is safe.
- the 4096-byte figure is the reader's default `maxLineBytes` in `parseLines` and `pageEvents`; the writer has no ceiling at all.
## What is measured, and what it implies

`validateEvent` bounds no field by size. `appendEvent` writes `JSON.stringify(ev) + '\n'` whatever its length. The cap exists only on the read side, in `parseLines` and `pageEvents`, defaulting to 4096 bytes per line.

Bisected on one envelope, one event type, one payload field. Envelope cost for that shape is 154 bytes:

| payload | serialized line | returned by tail reader | unreadable |
|---|---|---|---|
| 3942 ASCII chars | 4096 B | 1 | 0 |
| 3943 ASCII chars | 4097 B | 0 | 1 |
| 1314 chars of U+1EBF | 4096 B | 1 | 0 |
| 1315 chars of U+1EBF | 4099 B | 0 | 1 |

The ceiling is on bytes, so it is not a character budget: three-byte characters reach it at 1314, four-byte characters near 1024. `INSIGHT_PROPOSED`, `BLOCKER_REPORTED`, `HANDOFF_WRITTEN` and `TASK_COMPLETED` all carry prose, so a legitimate record can exceed it.

## The three read paths disagree

Same store, three lines: one valid `HEARTBEAT`, one line that is valid JSON but schema-invalid (`event_id: "x"`, `ts: "nope"`, `type: "NOT_A_TYPE"`, empty `agent_id`), one `INSIGHT_PROPOSED` with a 5000-byte payload.

| path | returned | reports loss? | enforces schema | enforces 4096 |
|---|---|---|---|---|
| `createEventLogTailReader` | 1 record | yes, `unreadable: 2` | yes | yes |
| `pageEvents` (`/api/events`) | 1 event | **no channel exists** | yes | yes |
| `readEventsDetailed` (`readEvents`, CLI `tail`) | **3 records** | `unreadable: 0` | **no** | **no** |

Consequences, each measured rather than inferred:

1. **`/api/events` cannot report a drop.** `pageEvents` returns `{ events, cursor, scannedBytes }` and the dashboard responds `{ source, events, next }`. In the store above it returns 1 event for 3 records; the cursor steps past the dropped lines with `skip = true` and the client is told `source: 'available'`. The byte budget is not cheated — `scannedBytes` is 5357, i.e. every byte including both dropped lines — so the defect is precisely that no field can carry "one record was dropped in this range". With `maxBytes: 400` it returns 0 events, a cursor, and `scannedBytes: 400` — no way to tell a page that was cut short from one that legitimately began at an oversized record.
2. **The detailed path certifies what the bounded paths reject.** It JSON-parses and pushes, with no cap and no validation. It is what `readEvents` returns, and `readEvents` is what the CLI `tail` command uses: with the store above, `ghub-log tail` prints all three lines to stdout, writes nothing to stderr, and exits 0. So the CLI currently presents an unvalidated record and an oversized one as confirmed events. Restricting the bounded readers alone would turn that into silent loss instead; both halves have to move together.
3. **The session projection is honest at page level, not at row level.** In `ghub-sessions.mjs` the reasons `missing-session-id`, `unusable-record`, `unreadable-record`, `windowed-read` and `truncated` are page-level, and rows are derived only from records that survived. A session whose only record was dropped therefore has no row, and the page carries a reason instead. That is the right baseline — the alternative, synthesising an `unknown` row from a dropped line, would invent a session from an identifier that was never validated.

## The cursor cannot carry the reason

In `pageEvents` a single boolean drives skipping, and it is set for two unrelated causes: a first byte that is not a delimiter (an unterminated trailing write) and a line longer than `maxLineBytes` (a known bad record). Both collapse to `skip = true` in the encoded cursor, so when the cursor is decoded the cause is gone. Any fix that reports losses through pagination has to carry cause and count across page boundaries, count a record that spans pages once, and keep distinguishing "not finished writing yet" from "will never be readable".

## A per-record ceiling does not bound the reader

`readEventsDetailed` reads whole files into a string with `readFileSync`. A per-line ceiling does nothing for its peak memory; a total-bytes bound (or streaming) is a separate requirement, and it belongs with this one because the detailed path is the one with no ceiling at all.

## What I did not do

No code change here, and none in #68 after it merged. Each direction below changes observable behaviour and is a contract decision, not a patch:

- **one validity contract for the ordinary read paths** — schema validation and one hard ceiling on the serialized UTF-8 line, enforced at write time by rejecting oversize events. One ceiling, not a per-type allowance: no producer has been measured that needs more than the current threshold, and adding allowances before that measurement would be a guess dressed as a contract;
- **old data is not repaired or deleted** — records already written must be counted and reported, never silently dropped and never rewritten, because the store is append-only and the historical bytes are evidence;
- **counts and reasons travel to every surface** — `pageEvents`, `readEvents`, the dashboard response and the CLI `tail` all need a way to say "incomplete, and why", in the same shape the sessions surface already uses;
- **a raw/forensic reader only if something genuinely needs one** — named as such, with its own resource bound, so that it cannot be mistaken for a validated event source;
- **page-level incompleteness is the baseline**; a per-row `unknown` is a refinement to add only where an affected session can be identified from validated evidence.

On the ceiling itself, and on who would break: the only in-repo producer of the event log is the CLI `emit` path (`buildEvent` + `validateEvent` + `appendEvent`, `ghub-log.mjs:575-600`) plus tests — `git grep buildEvent` outside `ghub-log.mjs` hits only `ghub-log.test.mjs`, and `ghub-service.mjs`, `ghub-mcp.mjs` and `ghub-dashboard.mjs` contain no `appendFileSync` or `writeFileSync` at all; the dashboard is a reader. Out-of-repo callers of an exported function cannot be seen from here.

Payload distribution is therefore **not** measurable on this host: there is no live store, and every `events-2026-*.jsonl` outside `/tmp` is absent. That is an absence of data, not evidence that 4096 is safe. So the threshold should be chosen from measured producer sizes where a store exists, and until then 4096 is a description of what the reader does, not a product decision.

Rejection has an ordering constraint that is part of the contract, not a detail: a producer that records an effect and then emits leaves the effect committed with no event if the emit rejects, and a retry then duplicates the effect. Rejection must land before the business effect is committed, or be part of the same commit. A pre-flight check using the same schema rule and the same serialized byte count lets a caller refuse before committing, and `appendEvent` must still validate and reject on its own, through the same serializer, because a caller can skip the pre-flight or mutate the object after it. A pre-flight does not make the two writes atomic — if both must hold, that needs an outbox or a shared transaction, or a designed failure state with recovery and idempotency; this issue does not claim atomicity it cannot provide. And warning without rejecting is dropped as an option: a warning that leaves an unreadable record is the defect being reported.

## Acceptance criteria

- Writing an event whose serialized line exceeds the ceiling fails at write time with a message naming the serialized size and the limit, without echoing the payload — never accepted and then unreachable.
- Rejection happens before the caller commits its own effect, or as part of the same commit; `appendEvent` validates and rejects regardless of whether a pre-flight ran, using one serializer so the two byte counts cannot diverge.
- The bounded read paths and the detailed read path agree on which records are valid, and the detailed path reports a count of what it did not return.
- `/api/events` can report that records were dropped in the scanned range, with a reason that distinguishes an oversized record from an unfinished trailing write, counted once even when a record spans pages.
- `readEvents` and the CLI `tail` carry that count through instead of printing unvalidated lines, and the CLI warns rather than certifying silently in either direction.
- A total-bytes bound exists for the detailed path independently of the per-record ceiling.
- Existing oversized or schema-invalid records are counted and surfaced; no file is rewritten or deleted.
- Tests cover the boundary at exactly the ceiling and one byte over, for a multi-byte payload as well as an ASCII one, so a character-count assumption cannot pass as a byte-count guarantee; plus a dropped-only session, a dropped line whose session id cannot be validated, a mutation of the event object between pre-flight and append, and confirmation that the source file is unchanged after a read.

## Intent Approval

Status: APPROVED

Date: 2026-12-15
