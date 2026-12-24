# Intent: Confirmed PR operation receipts

## Problem
The lifecycle signal module has no production producer for repository operations.

## Desired outcome
A successful Hub PR create or repository-confirmed merge reports current activity to the explicitly configured session sidecar.

## Constraints
Use the existing authenticated GitHub App write path and sidecar heartbeat. No model, retry loop, new heartbeat or timer. No credentials or free text in reports. Optional integration; a reporting failure must preserve the operation result.

## Scope
PR create and merge through Garden Hub MCP. Other harness operation paths remain separate.

## Intent Approval
Status: APPROVED

Approved issue: https://github.com/rfcclub/garden-hub/issues/215

## Success Criteria
- SC-1: Successful PR creation reports an allowlisted reference.
- SC-2: Merge is reported only after matching repository evidence.
- SC-3: Missing or rejected sidecar preserves the operation result.
