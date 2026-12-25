# Intent: mesh-state-race-251

Issue: rfcclub/garden-hub#251

Generated from a bug issue. A bug fix needs no intent approval; the PR approval is the gate. The issue is the intent of record; its edit history is on GitHub.

## Problem

The Mesh state file is read, changed and written outside the ledger lock. `syncMesh` loads the state before it awaits the inbox and saves that snapshot afterwards, and `recordMeshSend` updates the file without the lock (`tools/ghub-dashboard-mail.mjs`).

## Repro steps

At commit a73c58dd, reproduced by a reviewer of pull request 250:

1. Start a sync and hold it inside `inbox()`.
2. Send a message while it waits.
3. Let the sync finish.

## Actual

The state file's `messages` object no longer holds the sent message. The local mail record stays at `accepted`, and its Mesh conversation link is lost, so later replies and delivery state cannot be tied to it.

## Expected

State changes are serialized like the receipt ledger's, or the state is reloaded and merged before saving, with a regression test that sends during a sync.

## Environment

`main` at a73c58dd, Node, dashboard mail tool (`tools/ghub-dashboard-mail.mjs`).

## Success Criteria

- A send completed while inbox polling or a stage lookup is pending retains its conversation link when sync completes.
- Overlapping syncs run sequentially, without blocking outbound sends.

## Intent Approval

Status: NOT REQUIRED (bug fix: the PR approval is the gate)

Date: 2026-12-25
