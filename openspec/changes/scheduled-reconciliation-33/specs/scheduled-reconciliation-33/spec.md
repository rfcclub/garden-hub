# Spec: pending scheduled slot reconciliation

## ADDED Requirements

### Requirement: Conflicting history never confirms a pending input

Reconciliation SHALL NOT report a pending scheduled input as `observed` on the
strength of thread history, and SHALL treat a reused client-generated message id
as unresolvable.

#### Scenario: Different text under the same client id
- **WHEN** the history contains an entry with the pending slot's client id and
  different text
- **THEN** the decision is `uncertain` with `client-id-collision`, the slot is
  preserved, nothing is resent, and `contentSeen` is false

#### Scenario: A matching and a conflicting entry under one id
- **WHEN** the history contains both a matching entry and an entry with different
  text under the same client id
- **THEN** the decision is `uncertain` with `client-id-collision`, the matching
  entry is reported through `evidence.matchingEntries`, and the slot is not
  confirmed

#### Scenario: Several identical entries under one id
- **WHEN** the history contains the same client id with identical text more than
  once
- **THEN** the decision is `uncertain` with `content-match-only` and
  `evidence.matchingEntries` greater than one

### Requirement: Only an independent server-side observation establishes origin

A positive confirmation SHALL require an authenticated observation produced by
the receiving server, carrying the same client id and the same text.

#### Scenario: An authenticated observation confirms the slot
- **WHEN** the caller supplies an observation with `authenticated: true` and the
  pending slot's client id and text
- **THEN** the decision is `observed` with `origin: 'server'` and
  `reason: server-observation-matched`

#### Scenario: An unauthenticated or malformed observation does not confirm
- **WHEN** the observation is not an object, lacks the client id or the text, or
  is not marked `authenticated`
- **THEN** the decision is `uncertain`, `origin` is null, and no resend follows

#### Scenario: An observation with different text is a mismatch
- **WHEN** the observation carries the pending client id with different text
- **THEN** the decision is `uncertain` with `server-observation-mismatch`

### Requirement: Unusable history leaves the slot unresolved

Reconciliation SHALL report uncertainty rather than absence whenever the history
cannot be trusted to be complete and well formed.

#### Scenario: History unavailable or malformed
- **WHEN** the history is missing, marked unavailable, has a non-array `entries`,
  or contains a malformed entry
- **THEN** the decision is `uncertain` with `history-unavailable` or
  `history-malformed`, and nothing is resent

#### Scenario: Incomplete history cannot report absence
- **WHEN** the client id is absent from history that is not marked
  `complete: true`
- **THEN** the decision is `uncertain` with `history-incomplete`

#### Scenario: Absence from a complete history is not a resend
- **WHEN** the client id is absent from history marked `complete: true`
- **THEN** the decision is `not-observed` with `absent-from-complete-history` and
  `resend: false`

### Requirement: Reconciliation never mutates or replays the slot

A decision SHALL leave the pending record and the caller's state unchanged, and
no decision SHALL result in an automatic resend.

#### Scenario: The pending record is unchanged by reconciliation
- **WHEN** any decision is produced
- **THEN** the pending object is unchanged, `slot` is `preserved` and `resend` is
  false

#### Scenario: A slot reloaded after a restart reconciles identically
- **WHEN** a pending slot serialized to JSON is reconciled instead of the
  in-memory object
- **THEN** the decision is deep-equal to the one for the in-memory slot

#### Scenario: A pending record that cannot identify its input
- **WHEN** the pending record lacks `conversationId`, `clientMessageId` or `text`
- **THEN** a `TypeError` is thrown before any decision is produced

### Requirement: The decision names the evidence it used

A decision SHALL report separately what was seen in history and what, if
anything, established origin.

#### Scenario: A confirmation reports content seen and origin separately
- **WHEN** both a matching history entry and an authenticated observation exist
- **THEN** the decision reports `contentSeen: true`, `origin: 'server'`, and an
  `evidence` object holding `matchingEntries`, `conflictingEntries` and
  `serverMatched`
