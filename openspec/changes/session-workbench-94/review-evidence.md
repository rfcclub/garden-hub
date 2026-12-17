# Review evidence: session workbench reconcile (#94)

## Reproduction

    npm ci
    npm test

Result at this head (no injected fault): `tests 980`, `pass 980`, `fail 0`.
Without `npm ci`, the jsdom-based suites fail to import `jsdom`; that is a missing
dependency, not a code failure.

## Scope of the reconciliation

- Merges origin/main (#139, #140, #130 fixes) into the workbench branch.
- Session changes: `tools/ghub-session-changes.mjs` and its test.
- Transport: `tools/ghub-transport-host.mjs`, `tools/ghub-transport-policy.mjs`,
  `tools/ghub-transport-acp.mjs` and their tests.
- Sessions and dashboard: `tools/ghub-sessions.mjs`, `tools/ghub-dashboard.mjs`.
- Answer disclosure: `tools/ghub-answer-disclosure.test.mjs`.

## Focused tests

    node --test tools/ghub-session-changes.test.mjs tools/ghub-transport-host.test.mjs \
      tools/ghub-transport-policy.test.mjs tools/ghub-sessions.test.mjs \
      tools/ghub-answer-disclosure.test.mjs
