## Why

Issue #33: a pending scheduled slot is reported as `observed` when the thread
history contains a different input with the same client-generated message id.
`admitScheduled` (#35) made the slot claim atomic, but it deliberately stops at
admission — it reports an outcome the workflow actually observed and never
consults a channel acknowledgement. The step that is still missing is the one
that decides, later, whether a lost submission did happen. That step, written
naively, is exactly where the false confirmation appears.

## What Changes

- Add `reconcileScheduled(pending, { history, serverObservation })` in
  `tools/ghub-scheduled-reconcile.mjs`, a pure function with no I/O.
- Return `observed` only for an authenticated, independent server-side
  observation of the same client id and the same text. History alone returns
  `uncertain` with `content-match-only`.
- Return `uncertain` for a client-id collision, including when a matching
  history entry is present, and keep the matching evidence visible in the result.
- Return `uncertain` for unavailable, malformed or incomplete history;
  `not-observed` for absence from a complete history — always with
  `resend: false` and `slot: 'preserved'`.
- Document in `README.md` which observations establish content-seen and which
  establish origin, and that age is not evidence either.
- Add the new test file to the `test` script in `package.json`.

## Capabilities

### Added Capabilities

- `scheduled-reconciliation-33`: a pending scheduled slot is resolved only from
  evidence that can establish origin; conflicts and gaps leave it unresolved and
  never trigger a resend.

## Impact

`tools/ghub-scheduled-reconcile.mjs` (new), its test file (new),
`openspec/changes/scheduled-reconciliation-33/**` (new), `README.md`,
`package.json`. No new dependency, no change to existing modules.
