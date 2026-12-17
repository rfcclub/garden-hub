# Proposal: transport-state-layers-97

Issue #97, a NON-SEVERE finding from the review of #96 (a follow-up to #84).

## Why

For a transport host that is not configured, two layers describe the same state
in different words, and the documentation named only one of them:

- `capabilities()` returns `{ answer: 'unsupported' }` (function level);
- `listQuestions()` / `listReceipts()` return `{ source: 'unavailable', ... }`
  for the same state (also function level, a different question);
- over HTTP the state is never observable as either: `refuseTransportRead`
  answers `503 {"error":"Transport commands unavailable"}` before
  `capabilities()` is called;
- the README described the capability vocabulary but not the 503 /
  `source: 'unavailable'` layer, and `GET /api/transport/capabilities` was not
  listed with the other transport routes.

No reproduction returns a wrong answer in ordinary use. The defect is a
documentation and naming inconsistency between layers.

## What changes

- README gains a "Transport commands" section that lists every transport route,
  including `GET /api/transport/capabilities`, where the other Dashboard
  endpoints are listed.
- README names the two layers explicitly — function-level state
  (`unsupported`; `source: "unavailable"`) versus the HTTP-level refusal
  (`503` and `Transport commands unavailable`) — and states why the
  vocabularies are deliberately kept apart.
- `capabilities()` keeps `unsupported`. Unifying it with the read vocabulary
  would merge two different questions ("can this host act" vs "was this read
  available") and would not change what an HTTP caller sees, because the 503
  refusal comes first.
- `tools/ghub-transport-host.mjs` records the same distinction in a comment
  beside `capabilities()` so the decision is visible where the words are
  produced.

The paragraph in the Sessions section that said the slice "does not implement
the shared command-receipt contract from #23; it is designed to be re-based on
that host when it lands" is removed with it: the host landed in #23/#47, so the
sentence was no longer true and it was the reason the transport routes were
documented away from the sections that serve them.

## Impact

README, one comment in `tools/ghub-transport-host.mjs`, and two regression
tests in `tools/ghub-answer-disclosure.test.mjs`. No route, status code,
response body, command default or capability value changes.
