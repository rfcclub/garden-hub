# Design: Garden Hub dashboard slice 2 on current main

## Baseline and approval

Target the current public main at the verified baseline. Recheck the branch
before starting code and preserve the independent clone. The archived candidate
is design and behavior reference, not an ancestor, patch base or approval
for this rewritten intent. Its recorded intent approval and the implementer-
selected technical direction are described in intent.md.

## Architecture

Keep `createDashboardServer` and its existing configuration compiler,
loopback Host/Origin/method checks, neutral labels, static assets, headers,
needs-the-owner queue, and events and works pagination. Add a separate server-side GitHub projection
module and call it from GET routes only after the existing checks. Supply the
runner through an optional server construction seam for tests. The proposed
production transport is Node's built-in `https.request` in the server process,
using GET only, a dedicated TLS-verifying `https.Agent`, no shell and no
additional transport package. This replaces the previous child-CLI design; the
approved intent remains unchanged. Treat errors
as generic and never serialize credentials, response error bodies or local
paths.

Reuse current `repositories` configuration as the operator allowlist.
Empty scope must not throw, spawn a command, or prevent existing views
starting. Validate repository identifiers and positive PR numbers before any
runner call. Do not add hardcoded account names, private defaults or database
paths. Do not alter the existing work and event sanitization.

Provide `/api/github/repos`, `/api/github/project?repo=...` and
`/api/github/review?repo=...&number=...`. A successful project projection
contains the canonical repo, fetch timestamp, partial flag, issues and pull
requests. Reviews contain the selected PR and head, review commit identities,
a capped diff and explicit incomplete reasons. Include a separate intent
context field with availability, source path and head when known. A PR
description is labeled as a description and is not automatically an intent.
Identify a supported intent source only from an unambiguous, bounded
head-associated PR file listing; fetch it only if the source and selected
head can be proven within the configured repository scope. If a source is
missing, ambiguous, inaccessible, truncated, or cannot be bound to the head,
report unavailable or partial instead of guessing. Never widen the allowlist
to fetch from a fork. Treat the intent text as untrusted data.

Read PR metadata before and after diff, reviews and intent retrieval and flag a
changed head; this is not an atomic GitHub snapshot. A current-head review
match is not an approval decision.

## Proposed GitHub transport

Construct each URL from validated allowlisted repository segments and an
explicit supported endpoint shape. Require HTTPS with exact origin
`https://api.github.com`, no credentials in the URL, no alternate port, and
no arbitrary absolute URL or repository taken from response fields. Ignore
`GH_HOST` and gh host configuration. Do not follow redirects: destroy every
3xx response without reading its body and return unavailable. This includes
same-repository redirects: no second request is made. Renames or transfers
require an explicit operator configuration change. Send a fixed application
User-Agent without private information, and the GitHub JSON or diff Accept
header appropriate to the selected endpoint.

If `GH_TOKEN` or `GITHUB_TOKEN` is present and non-empty, use it only as a
bearer credential for this fixed API origin, with `GH_TOKEN` taking precedence.
If neither is present, try the same GET unauthenticated; public data may be
available, while private data or rate-limited requests report unavailable. A
failed authenticated request is not retried without authentication. The token
is held by the dashboard process in memory. Never inspect a credential store,
call `gh auth token`, expose a token in a URL or diagnostic, or fall back to
the redirect-following CLI. Existing gh keychain authentication alone will no
longer authorize this dashboard's GitHub views. Other dashboard/MCP behavior
is unchanged. This is a proposed change in the authentication contract and
needs an independent review of this exact design before implementation.
Credentials are optional and owner-controlled. If an owner chooses to supply a
token, recommend a fine-grained token limited to the configured repositories
with read-only contents, issues and pull-request permissions, delivered through
the service environment, rotated by the owner, and never passed in argv, URLs
or logs. No implementation or test may acquire, create, rotate or copy the
owner's credential. INSTALL must clearly say that existing `gh` keychain
authentication is not used; the private-view deployment decision is separate.

Unauthenticated GitHub REST requests normally share a 60-request/hour IP
allowance; other local or network clients can use the same budget. Without
redirects or retries, a Project refresh costs one GET and Review costs up to
six when it obtains intent. The default automatic refresh is ten minutes per
selected Project/Review view for both token and no-token modes; a user may
manually refresh a selection at most once per minute. Even a single ten-minute
Review can consume up to 36 GET/hour, so unauthenticated reads are best-effort,
not a quota guarantee. There is no cross-process coordination or response cache.

Maintain one process-wide cooldown for dashboard clients. A 429 always means
rate-limited; a 403 means rate-limited only with `x-ratelimit-remaining: 0` or
a `retry-after` header. Other 403s, 404s and 5xxs make that data unavailable
without blocking other repositories. Inspect quota headers on each completed
successful response: if a valid remaining count is six or less, defer future
GETs until a valid reset time, with a conservative fallback if absent. Treat
missing or malformed headers as unknown, never as evidence that quota remains.
If the first Review GET established PR identity, expose already-observed data
as incomplete when later GETs are deferred; never label missing reviews, diff,
intent or final head confirmation complete. Without PR identity, fail unavailable.

For rate-limit responses, the fallback minimum starts at one minute and doubles
on repeated limits, capped at one hour. Parse Retry-After and reset defensively,
choose the latest usable server deadline and fallback, and convert to a finite
monotonic deadline. Valid future server deadlines up to 24 hours are honored;
more distant or absurd values are capped at 24 hours, an explicit compromise
that can allow a later manual or scheduled attempt before an unusually long
server delay. Zero, elapsed, malformed and non-finite values use the fallback;
none may cause an immediate retry or permanent lock. Reset the repeated-limit
counter only after a successful complete GET. Check the cooldown immediately
before every outbound GET, including later requests within a Review projection;
a request already sent before the cooldown cannot be recalled. Never retry
automatically inside the transport; retain stale/unavailable status and do not
log response bodies, credentials or headers.

Create a dedicated `https.Agent` with `rejectUnauthorized: true`, and use it
for every request rather than the global agent or fetch dispatcher. An invalid
certificate or a transport that cannot establish verified TLS fails closed,
including when `NODE_TLS_REJECT_UNAUTHORIZED=0` is inherited. This direct
agent does not intentionally use an environment proxy; networks requiring one
may report unavailable. Normal Node trust roots and explicitly added roots
remain operator trust decisions; a trusted TLS interceptor, DNS manipulation
or a same-user process is outside this change's guarantee. Accept only the
expected HTTP 200 and reject any Content-Range, including on 200: these GETs
do not request a byte range. A complete transport response with status 206
does not prove a complete document. Non-200 responses, malformed output,
aborted or prematurely closed responses produce generic unavailable; require
both a real end event and response.complete before consuming the result.

Bound each complete request, from before DNS/connect/TLS through headers and
response streaming, to one absolute 10-second deadline that no data resets; cap
retained response bytes at 1 MiB JSON or 256 KiB diff, plus only what is needed
to detect overflow, and cap projected results at 100 rows. Request identity
encoding, and reject any response whose Content-Encoding is not absent or
identity before consuming its body. Stream and cancel on overflow or deadline;
disclose truncated or unavailable data, with strict UTF-8 handling. These
bounds do not promise a hard limit on every transient buffer inside Node or
the operating system. Do not follow response Link headers. Conservatively
mark Project or review lists partial when a Link header is present, including
malformed or previous-page-only values; a files list with a Link header cannot
prove a unique intent source and is unavailable. The file list uses the same
100-row bound as the other projections; a full page also makes intent
unavailable. Changes to that shared bound must re-evaluate both uses. This
intentionally permits false-partial results. Project's one issues response contains both issues and
pull requests; its partial flag covers both projections. Cap in-flight GitHub projections at four per server and
return unavailable when saturated. One Review may perform up to six sequential
GETs and therefore can take up to 60 seconds under the individual request
bounds. The browser waits at most 70 seconds per Project/Review request, aborts
and releases its per-selection in-flight marker on timeout, and rejects late
results; aborting the browser does not promise to cancel the server operation.
Each tab refreshes only while the relevant view is open, at the ten-minute
automatic cadence above. On failure preserve previous data only as stale.

## Interface

Restore the original selected visual design, adapting its data bindings to
the current queue, event/work endpoints and new GitHub routes. Preserve the
needs-the-owner queue, both current events and works pages and their pagination
as functional, discoverable views; keep the existing queue refresh, request
timeout, stale-result, and safe-link behavior.
The exact navigation location is implementation detail to be verified in the
browser; it does not authorize removing a current view. Keep original layout
while replacing hardcoded identity/sample data with neutral labels or
explicit unavailable states. Keep Meeting/Shift as prototype snapshots.
Adapt inline styles to external styles or equivalent CSP-compatible markup
instead of relaxing the current CSP. Do not display simulated writes as real.

All GitHub fields go into DOM text nodes; never use remote text as HTML or an
executable link. Show repo, fetched time, PR head and review commit, and
loading, empty, unavailable, stale, partial and truncated states. Use sequence
guards to reject responses for stale selections. A comparison of heads before
and after reading only detects observed changes; it cannot prove atomicity.

## Test Strategy

Use controlled fake runners and real HTTP on ephemeral loopback ports. The
first historical test expects an allowed Project response with projected
issue/PR data and failed against main's 404. The redirect regression must
also exercise both actual dashboard HTTP routes and the production transport
against a loopback TLS fixture with fake credentials: count destination requests
at the server, and provide a following-redirect negative control. Test redirects
at every Project/Review fetch, including same-repository, other-repository and
other-host locations; verify no second request. Verify public/no-auth, private
unavailable and fake-token paths, no CLI fallback, malformed data, byte caps,
strict UTF-8, actual abort/cancellation, concurrency, safe errors and changed
heads. Test list responses with next and malformed Link headers, no follow-up
pagination requests, and a file list whose intent must stay unavailable. Test
unsupported gzip despite the identity request header. Test an untrusted local
TLS certificate with `NODE_TLS_REJECT_UNAUTHORIZED=0`, positive trusted-CA
and global-proxy controls. Retain existing dashboard, MCP, wake and UI
regressions. Browser evidence uses isolated loopback and permitted real data
after implementation; old screenshots are archive evidence only. Record
commands, exit status and the diff/hash.

## Dependencies and Migration

Node's built-in `https.request` introduces no new production package or Go
toolchain. The isolated TLS and redirect primitives need verification on the
chosen Node version and operating system; other versions and systems need
their own verification. Deployment must
supply optional token credentials to the dashboard process if private data is
needed; gh's existing keychain login is not used by these views. No data
migration is planned. No application service is installed, restarted or
changed by this isolated candidate.

## Rollback procedure

Before any deployment, retain the previous dashboard artifact, service
configuration and start command. To roll back a deployment, the service owner
stops the candidate and starts the retained previous artifact with that saved
configuration, then checks the dashboard health and owner queue. This change
does not migrate or write the work database, so no database rollback is needed.
