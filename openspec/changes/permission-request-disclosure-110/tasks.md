# Tasks: permission-request-disclosure-110

- [x] Derive `permissionRequests` from adapter-declared `session-request-permission`, not from `answerQuestion`.
- [x] Keep existing `answer` states (`unsupported`, `available-but-disabled`, `available`) unchanged.
- [x] Add regression test for peer without `onRequest`.
- [x] Update README capability disclosure text.
- [ ] Complete verification: `node --test tools/ghub-answer-disclosure.test.mjs` is blocked by missing `jsdom` in this worktree; install locally and re-run.
