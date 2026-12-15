## Why

Issue #45 (`Add live Project and Review views to the dashboard`) already had its core slice-2 routes, HTTPS transport, and UI ported in PR #50, leaving three concrete gaps against the issue acceptance criteria:
- Rate limits and authentication failures collapse into a generic `unavailable` error in both the HTTP response and the dashboard UI, so operators cannot tell a rate-limit cooldown or rejected token apart from a network outage.
- Review and empty-scope UI rendering omits several completeness and freshness cues already tracked by the server (`titleTruncated`, `bodyMissing`/`bodyTruncated`, `reviewsPartial`, per-review `submittedAt`), leaves the Project/Milestone refresh button enabled when no repositories are configured, and does not clear the Project/Review refresh timer on `pagehide`.
- Real-browser verification on `main` only covers the Floor first-run flow; there is no repeatable headless browser check exercising repository selection, Project/Review navigation, XSS inertness, and refresh state transitions end-to-end.

## What Changes

- Distinguish coarse, secret-free transport failure reasons (`rate-limited`, `auth-failed`, `unavailable`) in `tools/ghub-github-transport.mjs`, surface them safely on `/api/github/*` 503 payloads and partial Review `incompleteReasons`, and display distinct status messages in `dashboard/app.js`.
- Complete Review and empty-scope UI fidelity in `dashboard/app.js` (per-review timestamps, truncation/partial warnings, disabled refresh controls on empty allowlist, `pagehide` timer cleanup).
- Add automated unit/UI/HTTP tests (`tools/ghub-dashboard-project-review-45.test.mjs`) and a real headless Chrome CDP check (`tools/ghub-dashboard-browser.test.mjs`), and document Project/Review browser verification in `README.md`.

## Impact

- Dashboard GitHub transport, projection, HTTP error payload, static UI script, tests, and `README.md` only.
- Preserves `#56` `design.md` privacy boundaries (no prompts, transcripts, payloads, session fields, agent names, or tokens cross any route) and keeps the dashboard strictly read-only.
