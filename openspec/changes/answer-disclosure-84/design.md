# Design: answer-disclosure-84

The session control-plane design originally listed answer as statically
unsupported. Issue #84 and orchestrator comment 7757842812 supersede that
portion: the session projection has no transport host and omits answer rather
than inferring a state. The remaining unsupported entries are unchanged.

The configured transport host knows its adapter and enabled commands. Its
capabilities method returns `unsupported` without configuration or a callable
`answerQuestion`, `available-but-disabled` with the method but without the
command enabled, and `available` with both. `GET /api/transport/capabilities`
uses the existing receipt-read bearer and exact-origin checks; an unconfigured
host returns 503 before disclosure. No token is added to the dashboard.

The new route only discloses configuration; it does not promise a pending
question or change command authorization and execution.
