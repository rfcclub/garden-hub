# Intent: drop-wake-hint-22

## Problem

A stdio host that cannot receive an on-wire wake has no channel-independent hint that mail is waiting. A hint must not be confused with a message or with proof of delivery.

## Desired outcome

Add an opt-in drop adapter that writes body-free best-effort hint files for eligible pending inbox messages at initialization, delivered message-directory watcher callbacks, and successful acknowledgements on the same connection. The store remains authoritative and `message_inbox` remains the read path.

## Scope and constraints

- Follow the current approved issue 22 body (21,049 bytes, SHA-256 `e1041a9f006ed979e53cb54645313117d28db941dd88aa5b01e8ac3b498eb2c8`) as the contract; its later body supersedes conflicting historical comments.
- Require a pre-existing operator-owned private directory outside the store, and document one directory per store as an operator obligation. Do not create it or follow a symlink at its configured path.
- Use full SHA-256 of the canonical store path only as a collision-resistant name label, not proof of store identity. Preserve the existing wake-recipient allowlist.
- Install a three-field envelope via an exclusively created, fsynced private temp and an atomic no-clobber hard link. Preserve and validate an existing final; remove only this attempt's own temp after comparing its open descriptor to the path. Never remove a final or another attempt's temp.
- Validate and arm the existing messages watcher before initial scan without creating the messages directory. A failed bind, watcher error, invalidated directory, unsupported hard link, or exhausted threshold disables drop for that connection and logs once; a new connection alone retries binding. A successful same-connection acknowledgement triggers reconciliation only while enabled.
- A configurable drop path selects drop in auto mode only for otherwise unknown clients; with no path existing behavior is unchanged. Drop never advertises an on-wire notification capability.
- Document that watcher events can be missed, hints can be lost or accumulate, the threshold is soft under concurrent producers, the directory entry is not fsynced, and neither store identity nor a receiver/end-to-end wake is proven. No receiver, pruning, deployment or store-layout change.

## Success criteria

- Real tests show private binding, full-tag no-clobber hints, safe collision and temp cleanup, bounded degradation, and the three triggers including fresh-connection recovery.
- Tests prove suppressed watcher callbacks do not produce a hint until a later eligible reconciliation, without claiming eventual delivery.
- Existing wake modes and their tests remain compatible; all drop failures leave the connection usable and do not delete mailbox data.

## Intent Approval

Status: APPROVED
Approved by: owner (`orca:approved` on issue 22)
Date: 2026-11-28

Implementation is authorized; gates, PR review, merge and deployment remain separate.
