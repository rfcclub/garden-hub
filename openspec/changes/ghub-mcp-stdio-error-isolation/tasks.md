# Implementation Plan: ghub-mcp-stdio-error-isolation

## Preparation

- [x] Review the approved intent, three spec scenarios, and the isolated test strategy.
- [x] Reproduce the malformed initialize failure on the unchanged PR head.

## Acceptance coverage

- SC-1 maps to MCP-005 and the preserved real-process reproduction: valid neighbors and a later
  request are answered while the malformed initialize returns a generic error.
- SC-2 maps to MCP-006, MCP-007, and both MCP-008 tests: ordered batch responses, notification
  silence, single-request recovery, and both synchronous and asynchronous failure paths.
- SC-3 maps to the planted parameter and exception markers checked in all five tests.
- SC-4 maps to the recorded RED run and the existing MCP and wake suites in Verification.

## Task 1: Add real RED regression evidence

**Tests:** `tests/ghub-mcp-stdio-error-isolation/stdio-regression.node.mjs`, imported by
`tools/ghub-mcp.test.mjs` so the existing default test command runs the same regressions.

- [x] Add `MCP-005: malformed initialize does not suppress batch neighbors`, which sends valid
  requests around an initialize with a non-coercible `clientInfo.name`, then a follow-up request.
  Assert child exit 0, ids 1, 2 and 3 appear in that order, follow-up id 4 is present, id 2 has
  error code `-32603`, and no planted parameter marker appears on stdout or stderr. There is no
  ordering guarantee between separate input lines.
- [x] Add `MCP-006: synchronous handler errors preserve ordered batch replies and notification
  silence` using an isolated child with an injected `runStdio` handler. Include delayed and
  immediate successes, an exception with a request id, and an exception in a notification. Assert
  only request ids in input order, the failed request's generic `-32603` error, and no marker.
- [x] Add `MCP-007: asynchronous handler rejections preserve ordered batch replies and notification
  silence` with the same assertions for rejected promises, including a rejecting notification.
- [x] Add `MCP-008 synchronous` and `MCP-008 asynchronous` as separately executed tests for a
  failing notification and request followed by a valid request; assert the generic error, later
  response, notification silence, and no exception marker.
- [x] Run `node --test --test-name-pattern 'MCP-00[5-8]' tools/ghub-mcp.test.mjs` on the unchanged
  production code. Capture five individually failing tests as the RED evidence.

## Task 2: Contain each dispatch failure

**Production file:** `tools/ghub-mcp-server.mjs`.

- [x] Inside `runStdio`, before the line handler, add this exact protected dispatch helper:

```js
  const dispatch = (request) => {
    const fail = () => request !== null && typeof request === 'object' &&
      Object.hasOwn(request, 'id')
      ? protocolError(request.id, -32603, 'Internal error')
      : undefined;
    try {
      return Promise.resolve(server.handle(request)).catch(fail);
    } catch {
      return Promise.resolve(fail());
    }
  };
```

- [x] Replace `server.handle(member)` with `dispatch(member)` in the batch `map`, and replace
  `Promise.resolve(server.handle(request)).then(send)` with `dispatch(request).then(send)` for
  single requests. Keep `Promise.all` so batch results remain in original order.
- [x] Rerun the five regression tests and the original reproduction. All must pass.

## Verification

- [x] Run `npm test`, `npm run test:orca`, and `npm run test:wake` in the isolated checkout.
- [x] Run `graphify update .` and inspect `git diff --check`.
- [x] Map all three spec scenarios to the named executable tests and run `orca verify`.
- [x] Use `tests/ghub-mcp-stdio-error-isolation/orca.test.ts` as the executable adapter for
  Orca's Vitest runner. Each mapped assertion runs the relevant Node regression tests and checks
  both their exit code and the number of tests executed. Replay the identical adapter and
  test-only harness against the original PR head.
- [ ] Run `orca gate-plan ghub-mcp-stdio-error-isolation` and
  `orca gate-code ghub-mcp-stdio-error-isolation`; preserve their actual verdicts and output.
- [ ] Before any push, compare isolated `--public --history` guard findings with current main,
  recheck both remote heads, and preserve the exact nonzero guard result.
- [ ] Coordinate a single batch update and fresh review; do not merge or deploy the PR.
