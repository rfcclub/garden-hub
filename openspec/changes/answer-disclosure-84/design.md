# Design: answer-disclosure-84

The session control-plane design originally listed answer as statically
unsupported. Issue #84 and orchestrator comment 7757842812 supersede that
portion: the session projection has no transport host and omits answer rather
than inferring a state. The remaining unsupported entries are unchanged.

The configured transport host knows its adapter and enabled commands. Its
capabilities method returns `answer` from three facts that must hold together
(issue #100): the adapter declares `capabilities.methods['session-answer'] =
true`, it exposes `answerQuestion`, and it exposes `pendingQuestions`. The
declaration is the contract — an absent or `false` declaration is not a claim,
so duck-typing a function beside a silent adapter cannot produce `available`.
Answering needs a question id, and `pendingQuestions` is the only production
source of one, so a host that cannot be asked what to answer must not report
`available` either. Given all three, `answer` is `available-but-disabled`
without the command enabled and `available` with it.

The method keeps the `answer` and `permissionRequests` fields that issue #97
settled: it answers "can this host act", so an unconfigured host reports
`unsupported` here, while the read methods answer "was this read available" and
say `source: 'unavailable'`. #100 records a `source` field on this route as out
of scope, so it is not added. `GET /api/transport/capabilities` uses the
existing receipt-read bearer and exact-origin checks; an unconfigured host
returns 503 before disclosure. No token is added to the dashboard.

Issue #86 added a `commands` map to the same payload, naming every command
type's own state. The #100 gate lives in the one rule that map is built from
(`commandCapability`), and `answer` is derived from `commands['session-answer']`
rather than computed beside it, so the two fields cannot disagree.

The new route only discloses configuration; it does not promise a pending
question or change command authorization and execution.
