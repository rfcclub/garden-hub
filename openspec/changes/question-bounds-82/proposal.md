# Proposal: question-bounds-82

Issue: rfcclub/garden-hub#82, label `bug`. The issue body is the intent of
record; this proposal restates it so the change folder agrees with it.

## Why

The question surface had two ends and neither was bounded.

**The store.** A pending question left `questions` only on `stop()` — and, after
#83, on the end of the turn that asked it. Nothing bounded how many could be
pending at once, so a harness asking faster than the owner answers grew the map
for as long as it kept asking. Measured at `56ee66e`, 500 asks leave 500
questions resident.

**The projection.** `listQuestions()` mapped every pending question with no
size limit, and one question could carry an unbounded number of options. The
per-option name was already capped (`MAX_QUESTION_OPTION_NAME`, 500 chars); the
count was checked only for being non-empty. Measured at `56ee66e`: one question
with 5000 options is accepted, and 200 questions x 200 options produce a
22,164,728-byte body from the read route.

This is the same class as #72 (unbounded event-log read), and the same
discipline applies: a read that cannot return everything must say what it
withheld.

## What Changes

**`tools/ghub-transport-acp.mjs`**

- `MAX_PENDING_QUESTIONS = 32`, `MAX_QUESTION_OPTIONS = 32`, both exported.
- An option array longer than `MAX_QUESTION_OPTIONS` is rejected with
  `TransportError('invalid-request', ...)` inside the existing option
  validation, i.e. before any store mutation.
- An ask that arrives while the store already holds `MAX_PENDING_QUESTIONS` is
  rejected with `TransportError('too-many-questions', ...)`.
- `MAX_QUESTION_OPTION_NAME` becomes exported (it was a module constant) so the
  tests can build a worst-case question without hard-coding 500.

**`tools/ghub-transport-host.mjs`**

- `MAX_QUESTION_RESPONSE_BYTES = 65536`, exported.
- `listQuestions({ maxBytes })` fills a page until the next projected question
  would exceed the budget, counts the remainder as `dropped`, and reports
  `incomplete_reasons: ['response-byte-limit']` when anything was withheld.
- The `{ source, questions }` envelope is unchanged; `dropped` and
  `incomplete_reasons` are added to both the `available` and `unavailable`
  shapes so a caller reads one shape.

## Why these bounds

**Bytes, not question count, on the read.** How many questions fit in a
response depends on how wide each one is. A count limit would either be too
loose for wide questions or too tight for narrow ones.

**A count, not bytes, on the store.** A byte budget on the store would make
admission depend on the size of questions already resident, so whether a
question is accepted would depend on unrelated questions. A count is a property
of the ask alone.

**Refuse rather than evict.** Dropping an old question to make room for a new
one silently retracts a card the owner may already be looking at. Refusing the
new ask is visible to the party that caused it.

**One question wider than the budget is still returned.** A page that returns
nothing gives the caller no way to distinguish "all clear" from "everything
withheld". With `dropped` present, returning the first question alone is the
caller's smallest meaningful unit.

## Number choice

Both caps are 32, and the byte budget is 64 KiB. These are provisional: they
are sized so a realistic page (32 questions, 2 options each, ~8 KB) never hits
the byte budget, and so the worst case (32 x 32 options at the 500-byte name
cap, ~570 KB) is caught by it. No observed harness produces 32-option
questions; if one appears, the constants are exported so the choice is one
number, not a re-derivation.

## Impact

- Two new failure modes reach the harness: `invalid-request` (too many options)
  and `too-many-questions` (store full). Both are ACP protocol errors on a
  request the harness made; neither changes an existing successful path.
- The read route gains two fields. A caller that reads `{ source, questions }`
  is unaffected; a caller that deep-equals the whole body must add the fields
  (the repo's own tests did — six assertions).
- No route, no command default, no receipt shape, no change to #83's turn
  binding.
- Nothing here makes the surface reachable in production: #86 still owns "no
  production adapter". This bounds a seam that has no consumer yet.

## Test plan

`tools/ghub-transport-questions.test.mjs`, PERMISSION-8..11:

- **8** store bound: fills until refusal, asserts the refusal code, asserts a
  refused question is not queued.
- **9** option bound: a question over the cap is refused before queueing; one
  at the cap is accepted with every option.
- **10** projection bound: a full store of wide questions returns a page within
  the budget, with `questions.length + dropped === pending` and a non-zero
  `dropped`.
- **11** invariant guard: a page that fits reports `dropped: 0` and no reasons.
  (Passes either way — it pins the fitting path, it is not RED evidence.)
