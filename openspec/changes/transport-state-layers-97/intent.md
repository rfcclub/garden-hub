# Intent: name the two transport states, function level and HTTP level (issue 97)

Issue #97, filed by the orchestrator as a NON-SEVERE finding from the review of
#96 (a follow-up to #84). Impact I3: a documentation and naming inconsistency
between layers, not a wrong answer in ordinary use.

## Problem

An unconfigured transport host is described in two ways, and the documentation
described only one of them:

- `capabilities()` in `tools/ghub-transport-host.mjs` returns
  `{ answer: 'unsupported' }` for an unconfigured host (function level).
- `listQuestions()` and `listReceipts()` return `source: 'unavailable'` for the
  same state (also function level, different word, different question).
- Over HTTP neither word is observable: `refuseTransportRead`
  (`tools/ghub-dashboard.mjs`) answers `503
  {"error":"Transport commands unavailable"}` before `capabilities()` runs.

The README described `unsupported`, `available-but-disabled` and `available`
but not the 503 / `source: 'unavailable'` layer, and the endpoints list named
`GET /api/transport/capabilities` only in prose further down, not with the
other transport routes. A reader could take `unsupported` for what a client
sees on the wire, and could miss that the question and receipt reads exist.

## Desired outcome

The README names both layers — function-level state and HTTP-level refusal — and
lists every transport route with the other routes. The word choice is recorded
as a decision, not left implicit: `capabilities()` answers "can this host act"
and keeps `unsupported`; the read methods answer "was this read available" and
use `source`; the HTTP layer refuses before disclosure and keeps its 503.

## Acceptance Criteria

- The README lists `GET /api/transport/capabilities`,
  `GET /api/transport/questions`, `GET /api/transport/commands`,
  `GET /api/transport/commands/<id>` and `POST /api/transport/commands` with the
  other dashboard routes, pointing at the transport section.
- The README states the HTTP refusal exactly: an unconfigured host answers
  `503` with `{"error":"Transport commands unavailable"}`, and neither
  function-level vocabulary is observable there.
- The README states the function-level split: `capabilities()` reports
  `unsupported` for an unconfigured host, while `listReceipts()` /
  `listQuestions()` report `source: "unavailable"` with an empty list.
- The README records that the vocabularies were considered for unification and
  deliberately kept apart, with the reason.
- A test pins both: the function-level values, the 503 refusal on every
  transport read, and the README text.

## Non-goals

- No behaviour change. `capabilities()` keeps reporting `unsupported`; the
  routes keep refusing with 503. Unifying the vocabularies would change a wire
  contract (#84's spec scenario names `unsupported`) to fix a documentation
  gap, and the two words answer different questions.
- No new route, no new field, no command default change.
- No change to #83's turn binding or #82's bounds.
