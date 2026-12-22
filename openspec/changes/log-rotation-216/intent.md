# Intent: log-rotation-216

## Raw Request
Garden Hub #216 — Test log rotation, duplicate reads, partial final lines, malformed records and missing or stale sources.

## Problem
After atomic replacement with matching size and modification time the session list can report a previous session as current and complete.

## Desired Outcome
The next bounded read observes the replacement even when metadata matches.

## Scope
Only the rotation defect in the existing JSONL tail reader. Other signal adapters and reporting remain separate.

## Success Criteria

- A warm reader returns the replacement session on the next read with unchanged size and mtime.

## Intent Approval
Status: APPROVED

Approved by: delegated maintainer
Date: 2026-12-22
