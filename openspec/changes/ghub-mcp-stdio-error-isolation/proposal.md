## Why

An unexpected handler failure can terminate the stdio transport or suppress unrelated batch
responses. Isolating each request makes error behavior match the batch response contract.

## What Changes

- Add a shared per-request transport boundary for synchronous and asynchronous failures.
- Return generic internal errors only for requests, retaining input order for batch responses.
- Add real-process and injected-handler regression coverage.

## Capabilities

### New Capabilities
- `ghub-mcp-stdio-error-isolation`: isolate failures of stdio requests and notifications.

### Modified Capabilities
- None.

## Impact

The MCP stdio dispatch path and its isolated tests; no new dependencies or live deployment.
