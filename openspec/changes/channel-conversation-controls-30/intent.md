# Intent: channel-conversation-controls-30

## Problem

Operators need to manage a persistent assistant conversation from a messaging channel. The channel needs explicit controls for starting a fresh conversation, preserving and compacting context, and selecting the model and its supported reasoning effort. A text command or a successful acknowledgement alone does not establish that the requested operation completed.

## Desired outcome

Add operator-only channel commands that report the outcome they actually observed:

- `/compact` compacts the current conversation and reports its actual outcome.
- `/new` selects a new conversation while preserving access to the old one.
- `/wrapup` runs the wrap-up workflow; `/wrap-up` is a text alias.
- `/summary` completes wrap-up first, then compacts that same conversation, reporting partial completion when the second step cannot run.
- `/model` displays the current model and catalog-advertised choices and accepts a selection.
- `/think` displays and selects reasoning-effort values applicable to the chosen model.

## Scope and constraints

- Controls are restricted to the authorized operator in the intended private chat; other text is preserved as a normal message and other slash text is reported unsupported.
- Model changes honor an applicable pause and are validated against the catalog. Listings are advertised catalog capabilities; account availability is not asserted.
- One operation slot per controller: an overlapping control is reported `busy` rather than queued, and an ambiguous outcome is reported `uncertain` and never replayed automatically.
- Every operation has a finite deadline; an overdue operation is closed out as uncertain and does not later claim success.
- State is persisted atomically in a single private JSON file, so a new conversation and confirmed model/effort selections survive restart, and a persisted in-flight operation is surfaced as uncertain on restart without being replayed.
- Wrap-up and compaction outcomes are reported separately, and compaction starts only after a verified wrap-up of the same conversation.
- Tests use isolated state roots, a scripted runtime and a fake messaging endpoint, including negative, concurrency, restart and uncertainty cases. Live activation is out of scope.
