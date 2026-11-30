# Intent: Isolate stdio request failures

## Raw Request

Keep the failure of one MCP request from suppressing other responses in the same batch.

## Problem

An exception from an `initialize` member can escape during batch construction, terminate the
stdio process, and prevent otherwise valid requests from receiving their responses. A rejected
handler promise also has no rejection boundary in the batch and single-request transport paths.

## Desired Outcome

Every response-bearing request receives its own response even when another request fails.
Unexpected failures become generic JSON-RPC internal errors. Failed notifications stay silent,
and the stdio server remains available for subsequent requests.

## Users / Actors

- An MCP client sending requests or notifications over stdio.
- The MCP stdio transport dispatching requests to a server handler.

## Current Context

The stdio transport sends one JSON response per request. Existing batch responses preserve input
order. Tool-call failures already have their own tool-error result, which remains unchanged.

## Proposed Direction

Use one safe dispatch boundary for both batch and single requests. Catch synchronous exceptions
and asynchronous rejections individually, convert unexpected errors to a generic protocol error
for requests, and suppress replies to notifications. Collect batch responses in input order.

## Scope

- Request-level exception isolation in the MCP stdio transport.
- Isolated regression coverage for the real initialize failure and injected handler failures.

## Non-Goals

- Changes to authentication, wake selection, GitHub behavior, batching format, or live deployment.
- A new issue or a change to the method-specific tool-error contract.

## Constraints

- Preserve the current response order for batches and silence for notifications, including errors.
- Never echo request parameters, exception messages, or credentials in a generic transport error.
- Use isolated state and fake handlers for tests; do not contact GitHub or a real service.
- Preserve existing tests, and do not expose private local data in repository files.

## Success Criteria

- A malformed initialize request produces an error without terminating the stdio process or suppressing its valid batch neighbors and a subsequent request.
- Synchronous throws and asynchronous rejections produce generic per-request errors in original batch order, and failing notifications never produce a response.
- The generic error and captured stderr do not contain a planted exception or parameter marker.
- Existing MCP and wake suites pass, with genuine RED-first regression evidence.

## Risks

- A catch at only the promise boundary misses synchronous throws; invoke the handler inside the
  shared protected boundary and test both failure forms.
- Reordering results or replying to notifications breaks clients; assert both properties.

## Ambiguities

### Blocking

- None.

### Non-Blocking

- An indefinitely pending handler may still delay a batch; timeout policy is outside this fix.

## Assumptions

- An incoming JSON-RPC object without an `id` is a notification and receives no failure response.

## Spec Seeds

- WHEN a request handler throws or rejects, THEN return a generic internal error using its id.
- WHEN a notification handler throws or rejects, THEN emit no response for that member.
- WHEN a batch contains successful and failing members, THEN emit responses in request order.

## Intent Approval

Status: APPROVED

Approved by: delegated maintainer
Date: 2026-11-30
