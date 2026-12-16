# Intent: bound the pending question store and its read projection (issue 82)

Issue #82, label `bug`: "Transport questions: the pending store and the read
route are both unbounded."

## Problem

Neither end of the question surface had a bound.

The store emptied only on `stop()` or — after #83 — on the end of the turn that
asked the question. Nothing refused a harness that asked more questions than the
owner could answer, so the store grew for as long as the harness kept asking.

The read route was unbounded in the same way, and the amplifier is option
*count*: per-option name length was already capped at 500 by
`MAX_QUESTION_OPTION_NAME`, but the number of options in one question was
checked only for being non-empty.

Re-measured for this change on `origin/main` `56ee66e` (i.e. **after** #83
landed, not the `9ac42c9` the issue cites), `node v26.5.0`:

| probe | result |
| --- | --- |
| 500 asks, 2 options each | `pendingQuestions().length === 500` |
| one question with 5000 options | accepted, `options.length === 5000` |
| 200 questions x 200 options, read route body | 22,164,728 bytes |

#83 re-scoped *when* a question dies; it did not bound *how many* may exist,
and it left the projection unbounded.

## Desired outcome

A harness that outruns the owner is refused with an error it can act on,
instead of accumulating. A read of the pending questions returns a bounded body
and states what it withheld, so a partial page is never presented as a complete
one.

## Acceptance Criteria

- The pending store holds at most `MAX_PENDING_QUESTIONS` questions. The ask
  beyond the cap is rejected with `TransportError` code `too-many-questions`,
  and a rejected question is not queued.
- One question carrying more than `MAX_QUESTION_OPTIONS` options is rejected
  with `TransportError` code `invalid-request` before it enters the store.
- A question within both bounds keeps every option it offered.
- The read projection is bounded by `MAX_QUESTION_RESPONSE_BYTES`. A page that
  cannot return every pending question returns `dropped` (a count) and
  `incomplete_reasons: ['response-byte-limit']`. When everything fits,
  `dropped` is `0` and `incomplete_reasons` is empty.
- `questions.length + dropped` equals the number of pending questions: every
  question is either returned or counted.
- A single question wider than the whole byte budget is still returned alone —
  a page that returns nothing carries no information.
- The projection's per-question field list, the routes, the command defaults,
  and `answerQuestion`'s semantics are unchanged.

## Known consequence, stated rather than hidden

The two bounds multiply. With 32-option questions whose names sit at the
500-byte per-option cap, a store of 32 questions projects to about 570 KB, so
the byte budget returns 3 of 32 and reports `dropped: 29`. That is the
worst-case shape, and it is disclosed here rather than discovered by an owner
looking at a short list. For a realistic question the budget is not the binding
constraint: 32 questions with 2 options each project to roughly 8 KB, well under
`MAX_QUESTION_RESPONSE_BYTES`.

Whether the response budget should be larger, or the store cap smaller, is a
policy question with no measurement behind it yet — a real harness producing
32-option questions has not been observed. The bounds are exported so a future
change can tune one number instead of re-deriving the shape.

## Non-goals

- No eviction policy. The store refuses new questions rather than dropping old
  ones: silently forgetting a question the owner has already been shown is a
  worse failure than refusing one they have not.
- No pagination cursor. `dropped` says a page is partial; it does not attempt to
  let a caller walk the rest. A cursor is a new route contract, and no caller
  needs one yet.
- No change to the answer path, the receipt mechanism, or the turn binding
  established by #83.
- No inference about *why* a harness asks many questions. The bound is a
  refusal, not a diagnosis.

## Approval note

This issue carries the `bug` label, so the bug workflow applies: no
`orca:approved` gate. The issue body is the intent of record; this file restates
it so the change folder agrees with it, with the numbers re-measured at the head
this change is built on.
