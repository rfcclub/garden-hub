# Implementation plan: dashboard-project-review-45

## Step 1: RED tests
- [ ] Add `tools/ghub-dashboard-project-review-45.test.mjs` covering:
  - 429/rate-limit 403/cooldown returning `503` with `reason: 'rate-limited'` and partial Review `incompleteReasons` containing `'rate-limited'`, with zero secret/error leakage.
  - 401 returning `503` with `reason: 'auth-failed'` and partial Review `incompleteReasons` containing `'auth-failed'`, with zero secret/error leakage.
  - Project, Review, and Milestones UI displaying distinct rate-limit and auth-failure messages (both uncached and stale cached).
  - Review UI showing `titleTruncated`, `bodyMissing`/`bodyTruncated`, `reviewsPartial` warnings and review `submittedAt` timestamps.
  - Empty `repositories: []` disabling `#githubProjectRefresh` and `#overview-milestone-refresh`, while failed repo load keeps them enabled.
- [ ] Add `tools/ghub-dashboard-browser.test.mjs` driving headless Chrome via CDP against a real loopback `createDashboardServer`, verifying Floor -> Project -> repo switch -> Review -> inert XSS -> rate-limit/auth-failed stale transition -> desktop & mobile layout.
- [ ] Run the new tests on baseline before production edits and observe expected RED failures.

## Step 2: Implement and verify GREEN
- [ ] Update `tools/ghub-github-transport.mjs`, `tools/ghub-dashboard-github.mjs`, `tools/ghub-dashboard.mjs`, `dashboard/app.js`, `package.json`, and `README.md`.
- [ ] Run `tools/ghub-dashboard-project-review-45.test.mjs`, `tools/ghub-dashboard-browser.test.mjs`, `npm test`, `npm run test:orca`, `npm run test:wake`, and `tests/client-auto-wake/specs` + `tests/github-issue-approval-action` to GREEN.
