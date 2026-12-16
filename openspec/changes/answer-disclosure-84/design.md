# Design: answer-disclosure-84

The session control-plane design originally listed answer as statically
unsupported. Issue #84 and orchestrator comment 7757842812 supersede that
portion: the session projection has no transport host and omits answer rather
than inferring a state. The remaining unsupported entries are unchanged.

The configured transport host knows its adapter and enabled commands. Its
capabilities method answers two separate questions. `source` answers "was this
read available", the same vocabulary `listReceipts` and `listQuestions` use: an
unconfigured host or a host with no adapter cannot be read, so `source` is
`unavailable`; a configured host is read, so `source` is `available` whatever
the answer state is. `answer` answers "can this host act", and it is
`unsupported` unless three things hold together: the adapter declares
`capabilities.methods['session-answer'] = true`, it exposes `answerQuestion`,
and it exposes `pendingQuestions`. The declaration is the contract — an absent
or `false` declaration is not a claim, so duck-typing a function beside a silent
adapter cannot produce `available` (issue #100). Given all three, `answer` is
`available-but-disabled` without the command enabled and `available` with it.
`GET /api/transport/capabilities` uses the existing receipt-read bearer and
exact-origin checks; an unconfigured host returns 503 before disclosure. No
token is added to the dashboard.

The new route only discloses configuration; it does not promise a pending
question or change command authorization and execution.
