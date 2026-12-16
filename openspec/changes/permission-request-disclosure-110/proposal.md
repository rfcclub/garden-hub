# Proposal: permission-request-disclosure-110

Issue: rfcclub/garden-hub#110, label `bug`. The issue body is the intent of
record; this proposal restates it so the change folder agrees with it.

## Why

The capability disclosure conflated two separate capabilities. The host can
answer questions only if the adapter has `answerQuestion`; permission requests
can arrive only if the peer has the optional `onRequest` handler. The host's
`answer` state is derived from the former, so an answer-capable peer without
`onRequest` is reported as able to answer while no question can ever reach it.

## What changes

**`tools/ghub-transport-acp.mjs`**

- The adapter builds its method declaration per peer: the base ACP methods are
  always present, and `session-request-permission: true` is added only when the
  peer's `onRequest` is a function.
- `capabilities` and `diagnostics().capabilities` expose that peer-derived
  declaration rather than a single module-wide constant.
- A peer without `onRequest` is still a valid adapter; it simply does not claim
  the permission-request method.

**`tools/ghub-transport-host.mjs`**

- `capabilities()` returns `{ answer, permissionRequests }`.
- `answer` keeps its exact previous definition.
- `permissionRequests` is `available` iff the host is configured and
  `adapter.capabilities.methods['session-request-permission'] === true`, else
  `unsupported`.

**Tests**

- `tools/ghub-answer-disclosure.test.mjs` adds a regression that builds an
  answer-capable adapter over a peer without `onRequest`, observes
  `unsupported-request` and no pending question, and asserts
  `answer: "available"` alongside `permissionRequests: "unsupported"`.
- The existing authenticated route test asserts both facts.

**Docs**

- README states that `permissionRequests` is `available` only when the adapter
  declares `session-request-permission`, and `unsupported` otherwise.
- A change folder records the intent and spec for #110.

## Impact

The capability payload gains one key. Callers that deep-equal the whole body
must add `permissionRequests` (the repo's own route test did). The `answer`
states, the authenticated read, the question store, and the answer command are
unchanged. No route, command default, or receipt shape changes.
