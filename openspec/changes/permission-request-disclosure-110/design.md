# Design: permission-request-disclosure-110

## Two facts, not one state

`answer` means "the host can execute `session-answer` for a pending question".
`permissionRequests` means "the transport can deliver an agent-initiated
permission request to the adapter". A peer can satisfy the first and not the
second, so the second is a separate field rather than a new `answer` state.

```js
capabilities: () => ({
  answer: !configured || typeof adapter?.answerQuestion !== 'function'
    ? 'unsupported' : enabled.has('session-answer') ? 'available' : 'available-but-disabled',
  permissionRequests: !configured
    || adapter?.capabilities?.methods?.['session-request-permission'] !== true
    ? 'unsupported' : 'available',
})
```

## Where the fact comes from

The host cannot see the peer. The adapter can. It already conditionally
subscribes to `peer.onRequest`, so it is the only layer that can truthfully
declare `session-request-permission`.

```js
const methods = { ...ACP_METHODS };
if (typeof peer.onRequest === 'function') methods['session-request-permission'] = true;
const capabilities = { options: { ...ACP_CAPABILITIES.options }, methods };
```

`ACP_METHODS` is the base every ACP transport supports. `ACP_CAPABILITIES`
keeps only the options, which are independent of the peer. The adapter returns
the per-peer `capabilities` object and includes it in `diagnostics()`.

## Why no fallback to `answerQuestion`

Falling back to `answerQuestion` would recreate the bug for adapters that do
not declare their transport methods. A missing declaration is `unsupported`,
not a guess. This also keeps the change disjoint from #100, which owns the
declaration/adapter-shape validation; this change only adds a fact derived
from whatever declaration is present.

## Why no `available-but-disabled` for permission requests

There is no enable/disable gate for receiving agent requests. The
`session-answer` command gates answering, not receipt, so the only meaningful
states are `available` and `unsupported`.

## Boundaries

- The answer command, question store, question projection, and receipt shape
  are untouched.
- The unconfigured-host semantics stay as they are, which keeps this disjoint
  from #97.
- The adapter's optional `onRequest` contract stays optional, as #83 already
  documented for the sibling `onClose` signal.
