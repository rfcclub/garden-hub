# Implementation Plan

### Task 1 (SC-1): Configurable GitHub context
- [x] RED: HTTP tests custom and disabled labels, custom relative intent path and invalid path rejection.
- [x] GREEN: normalize approvalLabels and intentPath in ghub-dashboard.mjs; pass to createGithubReader; preserve existing default matching and unique exact-head file selection.

### Task 2 (SC-2): Optional panels
- [x] RED: DOM test disabled scope capabilities and visible repository and independent agent panels.
- [x] GREEN: extend repository scope with booleans for approvals and lanes; hide corresponding panels by attribute. Keep unavailable configured sources visible.

### Task 3 (SC-3): External producers
- [x] Document cliAgents registration and event payload contract in docs/dashboard.md.

### Task 4 (SC-4): Clean standalone
- [x] Add isolated CI job with GitHub token and no companion repositories; assert project issues and pull requests are arrays and dashboard serves HTML.
- [ ] Run focused and full tests, gdp-wired self-test, Orca verify and gate-code; record actual outcomes and publish guard.
