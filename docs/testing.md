# Testing

## Tests

```sh
npm install
npm test            # event log, MCP, dashboard and channel-control unit tests (node --test)
npm run test:orca   # collaboration MCP spec tests
npm run test:wake   # wake contract tests (offline)
npm run test:watch-probe  # does this host's fs.watch deliver callbacks?
```

### Orca evidence for a change directory

`orca verify <change>` reads `openspec/changes/<change>/.traceability.yaml` and
executes the mapped file with vitest, so a change passes only when both halves
are right:

- every `scenario` key is the exact id Orca derives from the spec —
  `slugify(requirementTitle + " " + scenarioTitle)`. A short alias such as
  `turn-ends-normally` matches nothing and is silently discarded, and the gate
  then looks for `tests/<change>/<capability>/<id>.test.ts`.
- every `test` is a vitest file that produces exactly one executed assertion
  per id.

The behaviour lives in `node:test` files here, so a change maps its ids onto a
vitest wrapper under `tests/<change>/specs/` that shells out to the named Node
case and validates the TAP summary through `tests/support/node-case.mjs`. That
bridge rejects a Node child that reports a synthetic pass for a name it did not
match, so a renamed case is an infrastructure failure rather than a green gate.
Receipts are `.gitignore`d: a gate result is reproducible from a clean worktree
with `orca verify <change>`, never asserted from a committed file.
