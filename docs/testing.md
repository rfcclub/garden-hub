# Testing

## Tests

```sh
npm install
npm test            # event log, MCP, dashboard and channel-control unit tests (node --test)
npm run test:orca   # collaboration MCP spec tests
npm run test:wake   # wake contract tests (offline)
npm run test:watch-probe  # does this host's fs.watch deliver callbacks?
```

### Dashboard performance baseline

```sh
npm run bench -- --out head.json          # about a minute; needs Node and Chrome
npm run bench:compare -- base.json head.json
npm run bench:check -- head.json          # fails when a metric is over its budget
```

Run `npm run bench -- --out base.json` on the base commit and again on the head commit, then compare. The bench generates all data itself (small: 10 threads and 5 agents; large: 1000 threads and 30 agents) and starts a throwaway dashboard. It measures p50, p95 and response size of `/api/mail/threads` (mail threads), `/api/agents` (status) and `/api/github/project` (approvals), plus the time to draw every agent on the floor view and to draw the first message of a chat dialog, in the headless Chrome the browser test uses (`CHROME_PATH` overrides it; `--no-browser` skips the redraw part). Redraw times run from the start of the page load (floor) or the click (chat) to the next paint, so they include the requests.

Budgets are in `tools/ghub-perf-budgets.json`. They were set from the first run: bytes at 1.1 times the measurement, milliseconds at 4 times it (at least 10). Time is noisy across machines, so compare two runs on one machine for small changes and use the budget to catch large ones.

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
