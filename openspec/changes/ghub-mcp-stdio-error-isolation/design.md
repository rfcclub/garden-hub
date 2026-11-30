## Architecture

`runStdio` owns a safe dispatch helper. It invokes `server.handle` inside a try/catch and
converts any returned value to a promise with a rejection handler. Unexpected failures map to
JSON-RPC `-32603` with a fixed message and the request id; a member without an id maps to no
response. Both single and batch paths use this helper. `Promise.all` retains batch input order
after individual failures are contained. Method-specific tool errors remain as returned.

## Components

`tools/ghub-mcp-server.mjs`: stdio dispatch only.
`tests/ghub-mcp-stdio-error-isolation/stdio-regression.node.mjs`: real child process plus fake
handler subprocess tests, imported by the existing MCP suite.

## Data Model

No persisted data or request schema changes. A generic error contains only a code, a fixed
message, and the request id. Notifications produce no failure response.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| MALFORMED-BATCH | stdio-regression.node.mjs | real stdio child, malformed initialize and follow-up |
| HANDLER-BATCH | stdio-regression.node.mjs | fake handler child, sync throw, async rejection, notifications, ordering and redaction |
| HANDLER-SINGLE | stdio-regression.node.mjs | fake handler child, single sync and async failures and follow-up |

## Dependencies

Node built-ins only; no new dependency.

## Migration

No state migration or service installation. An indefinitely pending handler can still delay its
batch; deadlines and cancellation are outside this change.

## Rollback plan

Revert the commit containing the stdio dispatch change and rerun the MCP test suite. No persisted
state or schema needs to be reversed; reverting restores the earlier failure behavior.
