# Design: Honest GitHub failure reasons, Review UI fidelity, and browser check (#45)

## Coarse transport failure classification

`tools/ghub-github-transport.mjs` exports `GithubTransportError extends Error` with `message = 'unavailable'` and `reason` restricted to the closed enum `'rate-limited' | 'auth-failed' | 'unavailable'`:
- `rate-limited`: HTTP `429`, HTTP `403` with `x-ratelimit-remaining: 0` or `retry-after`, active process cooldown (`performance.now() < blockedUntil`), or deferred reads after low-quota reserve (`<= 6` remaining).
- `auth-failed`: HTTP `401` rejected credentials.
- `unavailable`: all other failures (3xx redirects, permission 403 without rate-limit headers, 404, 5xx, TLS errors, timeouts, encoding/parse failures, input validation errors).

No upstream body, header value, URL, or token ever crosses `GithubTransportError`.

## Server and projection surface

- `tools/ghub-dashboard.mjs` keeps status `503` for GitHub transport failures. When `error.reason` is `'rate-limited'` or `'auth-failed'`, it returns `{ error: 'GitHub data unavailable', reason }`; otherwise it returns `{ error: 'GitHub data unavailable' }` (preserving existing exact-body assertions for malformed data and generic failures).
- `tools/ghub-dashboard-github.mjs` keeps `review.intent` unchanged (`{ status: 'unavailable' }` on failure) and appends `'rate-limited'` or `'auth-failed'` to `incompleteReasons` if a partial Review sub-request (`reviews`, `diff`, `intent`, or final head/base check) failed for that reason after initial PR metadata succeeded.

## Dashboard client UI (`dashboard/app.js`)

- `fetchJSON` preserves safe coarse `reason` (`'rate-limited'` | `'auth-failed'`) parsed from non-OK JSON responses without reading arbitrary error strings.
- `githubFailureMessage(kind, error, stale)` maps `'rate-limited'` and `'auth-failed'` to distinct honest status messages on Project, Review, and Floor Milestones while retaining cached stale views when prior data exists.
- `renderReview` displays `Title truncated.` (`titleTruncated`), `PR description unavailable.` (`bodyMissing`), `PR description truncated.` (`bodyTruncated`), `Review history is partial.` (`reviewsPartial`), and formatted `submittedAt` timestamps (`time unknown` if missing/invalid).
- When `/api/github/repos` succeeds with `[]`, `#githubProjectRefresh` and `#overview-milestone-refresh` are disabled; when `/api/github/repos` fails or returns non-empty repositories, they remain enabled.
- `pagehide` clears `refreshTimer` so hidden/closed pages do not keep pending GitHub refresh timers.

## Real browser check

`tools/ghub-dashboard-browser.test.mjs` drives an installed Chrome/Chromium binary headlessly via Chrome DevTools Protocol (using Node 26's built-in `WebSocket`) against a real loopback `createDashboardServer`. If no browser executable is installed in the test environment (for example, minimal CI containers), the test skips with an explicit reason so `npm test` stays portable while running the full real-browser check on macOS/desktop workstations.
