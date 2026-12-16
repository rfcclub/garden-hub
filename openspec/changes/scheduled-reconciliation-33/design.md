# Design: reconcile a pending scheduled slot without false confirmation (issue 33)

## Shape

One pure function, no I/O, no state:

```js
const decision = reconcileScheduled(
  { conversationId, command, clientMessageId, text },
  { history, serverObservation },
);

// { resolution: 'observed' | 'uncertain' | 'not-observed',
//   reason, contentSeen, origin: 'server' | null,
//   evidence: { matchingEntries, conflictingEntries, serverMatched },
//   slot: 'preserved', resend: false }
```

`history` is what the adapter can read back from the conversation:

```js
{ available: true, complete: true, entries: [{ clientMessageId, text }] }
```

`serverObservation` is optional and is the *independent* record of the request:

```js
{ authenticated: true, clientMessageId, text }
```

The caller owns the slot; the function reports. It should live beside the
admission code rather than inside the controller because the controller holds no
thread history, and adding a history reader to it would put I/O back into the
one place #35 made synchronous.

## Why history cannot confirm

The client generates the id and the client writes the history. A history entry
with our id and our text therefore proves that *someone* wrote that pair into
that thread — nothing about which submission produced it, whether the text was
delivered to the server, or whether it was delivered once. Three shapes show the
gap concretely:

- the same id reused for a different input: the entry that matches may belong to
  the other input, and an entry with different text is direct evidence the id is
  ambiguous;
- the same id and text twice: an automatic retry already happened, so a later
  match cannot distinguish the first delivery from the retry;
- the entry restored from local state after a restart: content exists locally,
  nothing was sent.

So a content match is reported as `contentSeen: true` and resolves nothing.
`origin` stays `null`.

## What counts as origin

`observed` requires `serverObservation.authenticated === true` (the observing
component is the receiving server, not the client's own thread view), with the
same `clientMessageId` and the same `text`. That is the positive control the
issue asks for: a request accepted before its response was lost still leaves a
record on the receiving side. Anything less — absent, unauthenticated,
malformed, or a different text under the id — is `uncertain` with a distinct
reason, so an operator can see which half failed.

An unauthenticated observation is deliberately not a weak confirmation. Treating
it as a hint is how a local cache turns into a delivery receipt.

## Precedence, and one conservative choice

1. **Collision wins over everything.** If any history entry shares the client id
   with different text, the answer is `uncertain` / `client-id-collision` — even
   when an authenticated observation matches. The id no longer identifies one
   input, so promoting the slot to `observed` would claim exactly-once delivery
   for an id that demonstrably carried two different texts. The matching
   observation is surfaced in `evidence.serverMatched` and not used. This is the
   conservative reading of the acceptance criteria: a collision may cost one
   manual look; a false confirmation costs a dropped schedule nobody notices.
2. Unusable and unauthenticated observations resolve nothing.
3. No observation: `content-match-only`, `history-incomplete`,
   `history-unavailable`, `history-malformed`, or `absent-from-complete-history`.
4. Absence requires `complete: true` explicitly. A reader that does not say it
   read to the end cannot support "it never arrived".

`not-observed` is not a resend licence. Every decision carries
`resend: false` and `slot: 'preserved'`: the record's purpose is to stop one
uncertainty from becoming two deliveries. Resending is a decision for the owner
of the schedule, made with the reason in hand.

## Inputs that are data versus inputs that are bugs

The pending slot is ours: a record without `conversationId`,
`clientMessageId` or `text` throws `TypeError`, in the same style as
`admitScheduled`'s argument checks. History and the server observation come from
other systems: a bad shape there degrades to `uncertain` with
`history-malformed` / `server-observation-unusable`, because a remote reader
returning garbage is an operational condition, not a programming error.

## Restart

Reconciliation is a pure function of a record, so a slot reloaded from persisted
state reconciles identically to the in-memory one (REC-012). The function never
mutates its inputs and never writes. That keeps it usable from a startup path —
reconcile, report, and let the adapter decide — without a second persistence
path that could disagree with the controller's.

## Boundaries

- Does not fetch history, does not poll, does not retry, does not clear the slot.
- Does not decide what `authenticated` means for a given deployment; it records
  whether the caller vouched for the observation.
- Cannot detect a collision that happened outside the history window it is
  given. That limit is why absence needs `complete: true`, and why an
  observation is preferred over history for the positive answer.
