# Design: name the two transport state layers (issue 97)

## What the two layers actually answer

The inconsistency in the issue is not two names for one state; it is one state
answering two different questions, plus a third answer that is a transport-level
refusal rather than a description.

| layer | method / route | question | unconfigured answer |
| --- | --- | --- | --- |
| function, capability | `capabilities()` | can this host act on a pending question | `{ answer: 'unsupported' }` |
| function, read | `listReceipts()`, `listQuestions()` | was this read available | `{ source: 'unavailable', ... }` |
| HTTP | any `/api/transport/*` route | may this client read at all | `503 {"error":"Transport commands unavailable"}` |

`refuseTransportRead` runs before `capabilities()` for every transport read, so
the function-level words are not observable over HTTP for an unconfigured host.
That ordering is deliberate: an unconfigured host has no token to compare
against, so it must not disclose a body that could be read as configuration.

## Decision: keep the three vocabularies

Considered and rejected: make `capabilities()` report something that shares a
word with `source`, or make the read methods report `unsupported`.

- `unsupported` is a statement about a capability: the host cannot perform the
  action. `source: unavailable` is a statement about a projection: the list
  beside it cannot be trusted. Merging them would make one word mean both "no
  adapter" and "no credential", which are different configuration failures.
- The HTTP layer cannot share either word without changing a wire contract. An
  unconfigured host answers 503 today because it has nothing to authenticate a
  caller against; answering 200 with a body vocabulary would turn a refusal into
  a disclosure.
- #84's spec already pins `unsupported` as the capability value, and the
  dashboard's honest footnote is written against that word. Renaming it to fix a
  documentation gap would break a contract to change no observable behaviour.

So the fix is documentation and pinning, not renaming. The decision is recorded
where the words are produced (a comment beside `capabilities()`) and where a
reader meets them (README, "Two layers, two vocabularies").

## Documentation shape

The README already had a Sessions section that mentioned
`GET /api/transport/capabilities` in passing. It gains:

- a transport line in the Endpoints list, naming all five routes and pointing at
  the section below;
- a `### Transport commands` section that lists each route with what it answers;
- a `#### Two layers, two vocabularies` subsection with the table above in prose,
  the 503 refusal stated with its exact body, and the reason the vocabularies
  are kept apart.

The old paragraph inside the Sessions section that described the capability
values in the middle of the session-list prose is removed; it was the reason the
capability read was documented away from the routes it belongs with.

## Tests

`tools/ghub-answer-disclosure.test.mjs` gains two tests:

- **DISCLOSURE-97-1** pins the function-level values for an unconfigured host
  and the 503 refusal on each transport read over a Unix socket (the repo's
  dashboard tests never bind TCP).
- **DISCLOSURE-97-2** pins the README: the five route names, the exact 503 body
  text, and the sentences that name the function-level values and the decision.

The README assertions are text assertions, not behaviour assertions; they exist
so a later edit cannot silently drop one of the layers again. They are
deliberately narrow (route strings and one sentence each) so prose can be
rewritten without a false failure.

## Non-goals

- No change to `refuseTransportRead`, `capabilities()`, `listReceipts()` or
  `listQuestions()`.
- No new route or field.
- The Orca verify harness for this change is not created; the repository has no
  `tests/<change>` harness for any change (verify is degraded repo-wide), and
  the node suite is the executable record here, as it was for #84.
