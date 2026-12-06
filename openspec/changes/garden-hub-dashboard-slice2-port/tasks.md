# Implementation plan: garden-hub-dashboard-slice2-port

## Preparation and gate

- Current implementation base is the public main after the needs-the-owner
  queue landed. Earlier checked items document work on the older isolated base;
  repeat the relevant tests and gate for this port on the current base.
- [x] Verify current public main and prepare an isolated checkout without
      modifying existing worktrees.
- [x] Record original intent's exact approval and hash, and the implementer's
      selected technical direction, without assuming approval of this rewritten intent.
- [x] Record the applicable approval and gate-plan verdict for the earlier
      plan as historical evidence. The later transport revision is not covered.
- [ ] Independently review this exact revised spec, design and plan, then run
      `orca gate-plan garden-hub-dashboard-slice2-port` and record the verdict
      with the reviewed hashes. A public issue and its approval must follow the
      applicable workflow before production; no public action is authorized here.
      Do not implement production while a required gate refuses.

## Task 1: Project HTTP route

**Test:** create `tools/ghub-dashboard-slice2.test.mjs` with a real ephemeral
loopback HTTP server, an allowed example repository and a fake runner returning
one issue and one PR. Assert status 200, repository, refresh time, projected
issue and PR, and one safe runner call.

- [x] Run `node --test tools/ghub-dashboard-slice2.test.mjs` on main before
      production; assert it fails because the route returns 404, not due to
      import, fixture or network setup.
- [x] After approval and a permitting gate, implement only the new projection
      and route in `tools/ghub-dashboard-github.mjs` and
      `tools/ghub-dashboard.mjs`; run the exact test to GREEN.
- [x] Refactor and retain current server behavior and headers.

## Task 2: Scope and process bounds

- [ ] RED tests for empty scope, invalid/non-allowlisted repo, malformed PR,
      no shell, bounded runner calls, timeout, output size, saturation and
      sanitized errors. Verify tests exercise real server validation.
- [ ] Implement minimum behavior after each RED; re-run affected tests.
- [x] Verify current events and works endpoints against existing response shapes,
      byte-cursor event and keyset work pagination, including same-file event append
      and work-row insertion between pages; check
      neutral defaults and configured label filtering with fixture data (SC-1).
- [x] Re-run `node --test tools/ghub-dashboard.test.mjs` and exercise the new
      routes with untrusted Host/Origin and non-GET methods; compare the current
      CSP, no-store and other security headers on both old and new routes (SC-1).

The current, not-yet-accepted `gh` runner uses an argument array and disables
the shell; a real fake-`gh` child verifies the received arguments. There is no
separate RED proving the absence of a shell, so the first checkbox remains
open. The proposed Node HTTPS transport does not call `gh` or a shell.
The event append control covers one event file; it does not establish behavior
when monthly event files are reordered concurrently.

Open: the actual CLI follows redirects across the configured repository
boundary. The redirect RED is not fixed; Project and Review are not accepted.
Do not run final gates until the transport is addressed and reviewed.

## Task 2a: Redirect-safe Node HTTPS transport (proposed plan)

The existing CLI integration is RED for repository-changing redirects. The
previous gate-plan does not cover this transport revision. Obtain independent
review of this exact design, spec and tasks, then run gate-plan again; do not
change production while its verdict refuses. Keep the recorded intent approval
and its scope unchanged.

The private exploratory transport is not the accepted implementation. The
actual port starts from the saved RED regressions in the clean worktree, then
implements only what each failing regression needs and reruns it GREEN. Retain
the prototype as private evidence, not as proof that the new plan passed; any
reused fragment enters production only after its corresponding RED is captured.

- [x] Save the real Project/Review redirect RED and a local TLS proxy control
      proving the current CLI sends a second request. The fixture uses fake
      credentials, an isolated configuration and loopback only.
- [ ] Extend the RED through the actual dashboard HTTP routes for every
      Project/Review fetch, using fake loopback TLS and fake credentials.
      Count requests server-side for self-, same-host other-repository and
      other-host redirects, covering 301/302/303/307/308; retain a `follow`
      positive control. Confirm invalid or untrusted destination inputs never
      reach the transport.
- [ ] RED a no-token public success and private unavailable response, both
      token environment names and precedence, an invalid-token no-fallback
      case, 403/429 unavailable or stale, missing CLI on PATH, and a credential-
      store access trap. Require no sensitive fields in HTTP responses or
      captured diagnostics.
- [ ] RED server-process-wide cooldown with two clients and a Review refresh
      that can make six GETs. With a controlled clock, test 429 and 403 with
      remaining zero or Retry-After; separately test permission 403, 404 and
      5xx do not cool down unrelated requests. Test valid Retry-After and
      x-ratelimit-reset, missing/malformed deadlines, multiple deadlines,
      repeated limits, the one-hour fallback cap, the 24-hour server cap and
      counter reset after a complete success. Assert no new GitHub GET during
      cooldown, no automatic transport retry, and no sensitive diagnostics.
      Include zero, elapsed, extremely large and non-finite values; show
      arithmetic never produces an immediate retry or a permanent cooldown.
      With a barrier, return a 429 to one of two active Review clients and
      prove the other cannot issue its next GET after cooldown begins; GETs
      already submitted before the 429 are explicitly outside that guarantee.
- [ ] RED successful quota headers at remaining six and above six, reset in
      the future, missing/malformed remaining and reset, and remaining zero.
      Verify a low-quota success is usable, the next GET is deferred in both
      token and public modes, and a reset allows later requests. Exercise the
      six-GET Review path and more than one client; when identity is known,
      assert its deferred reviews/diff/intent/head are reported incomplete.
      State that other processes and already-sent requests cannot be coordinated.
- [ ] RED exact HTTPS origin and repository/path construction, untrusted TLS
      even with `NODE_TLS_REJECT_UNAUTHORIZED=0`, malformed and oversized
      output, streamed body cancellation and an absolute request timeout, strict
      UTF-8 including a cut multibyte prefix, saturation, and no CLI fallback.
      Use a dedicated TLS-verifying agent and test behavior when the default
      global agent would use an environment proxy. Test with a trusted fake CA
      and trap all non-loopback traffic. A fixture seam must not create a
      public production host override.
- [ ] RED a deadline starting before DNS/connect/TLS with an injected lookup
      that does not invoke its callback, a peer that never completes TLS, a
      TLS peer that never sends headers, and a body that trickles bytes past
      the deadline. Use a short injected fixture deadline; assert destruction,
      released semaphore, unavailable and no late result even if lookup later
      returns. The test seam must not permit arbitrary production destinations.
- [ ] RED both browser views for a hung local response: after 70 seconds they
      abort the request, clear the per-selection flight and show unavailable or
      stale, and an eventual late result cannot replace the current selection.
      Verify a subsequent user refresh can recover without overlapping requests.
- [ ] RED the ten-minute automatic Project/Review cadence with and without a
      token, including hidden/re-entered views and multiple selections; verify
      manual refresh works after one minute without causing a duplicate timer.
- [ ] RED both Project's valid-looking JSON and Review's valid-looking diff
      under HTTP 206 and under 200 plus Content-Range; neither is complete.
      Test premature close after a valid prefix with a longer declared length,
      and require real end plus response.complete, not parse success alone.
- [ ] RED real HTTPS list responses with valid next, malformed and previous-only
      Link headers: the Project list contains both issue and pull-request rows
      and its entire projection is partial; review lists are partial, changed-file
      intent is unavailable, and no Link destination is requested. RED a gzip response
      despite `Accept-Encoding: identity`; it must not be parsed as data.
- [ ] RED changed-file listings without Link headers at both sides of the bound:
      exactly 100 files cannot establish unique intent, while 99 otherwise-valid
      files containing exactly one intent source may establish it.
- [ ] Use a fake HTTPS endpoint which rejects a missing User-Agent or an
      incorrect JSON/diff Accept header; assert the application supplies a
      stable non-private User-Agent and the correct Accept per endpoint.
- [ ] After approval and a permitting gate, replace the child transport with
      in-process Node built-in `https.request` and a dedicated verifying agent,
      apply the scoped design, and rerun each exact regression GREEN. Preserve
      diff truncation, metadata provenance, stale UI semantics and existing
      host/origin/GET checks.
- [ ] Document owner-provided fine-grained read-only token scope and rotation,
      public-only best-effort mode, per-operation GET counts and cadence,
      shared IP quota, cooldown caps including the unusually-long-server-delay
      tradeoff and cross-process limit, the gh keychain incompatibility,
      TLS/proxy trust, observed Node/platform versions and limits. Do not
      claim isolated tests prove live deployment or other platforms.

## Task 3: Review provenance

- [x] RED real HTTP review tests for reviewed SHA, changed head, missing diff,
      truncation and intent-context availability. With no provable source,
      assert intent is unavailable even when the PR has a description.
- [ ] Implement minimal bounded review and separately sourced intent projections,
      repeat the exact tests GREEN. Never widen repository scope or describe the
      multi-request fetch as an atomic snapshot.

## Task 4: Restored interface

- [ ] Retain the needs-the-owner queue and all its existing refresh, timeout,
      stale-response and safe-link contracts. Run the existing queue HTTP and
      client tests on the final port rather than replacing them with snapshots.
- [x] RED UI fixture tests for design navigation and current event/work page
      availability. Render issue, PR, review and diff strings containing tags,
      event handlers and script-like text; assert the content is inert text and
      no injected element or handler executes (SC-4).
- [x] With controlled network fixtures, assert loading, empty, unavailable,
      partial and stale states are visibly distinct; after selection changes,
      resolve an older request last and assert it cannot replace the new view.
      Assert Meeting and Shift display their snapshot disclosure (SC-4).
- [x] Restore the selected design and wire current/new APIs; avoid personal
      samples, simulated live writes and CSP relaxations. Pass focused tests.

## Task 5: Verification and review

- [ ] Run the full relevant real test suites, including current dashboard,
      MCP and wake tests. Run build if defined. Record command, exit status,
      runtime, actual output and source/diff hashes.
- [ ] Run `orca verify garden-hub-dashboard-slice2-port` as coverage
      bookkeeping; separately retain proof of executed tests. Run
      `orca gate-code garden-hub-dashboard-slice2-port`; preserve verdict.
- [ ] Run `graphify update .` only in this isolated checkout after code changes.
- [ ] Capture isolated-browser Project/Review evidence with permitted real data;
      do not claim archive screenshots validate the port.
- [ ] Obtain independent review of exact diff and run applicable publication
      checks before proposing any external publication. No merge, service
      install, restart, live cutover or push is authorized by this plan.
