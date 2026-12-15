# Intent: Complete Project and Review dashboard acceptance (#45)

## Problem

PR #50 ported the slice-2 GitHub Project and Review views to `main`, but issue #45 remains open because:
1. Rate limits and authentication failures are collapsed into generic `unavailable` responses, hiding actionable operator signals.
2. The Review UI omits server-provided truncation, missing-description, partial-review, and review-timestamp signals, and empty-repository scope leaves refresh buttons enabled as no-ops.
3. No real-browser verification exercises the Project and Review flows end-to-end.

## Desired Outcome

Satisfy all acceptance criteria of `rfcclub/garden-hub#45` on current `main` while preserving `#56` design constraints (`design.md` lines 63-66: no prompts, transcripts, payloads, session fields, or agent names on these routes):
- Operators can select an allowed repository, inspect live Project issues/PRs and PR Review context, and switch views reliably.
- Freshness, incomplete/truncated/partial data, rate limits, authentication failures, and unavailable sources are reported honestly without leaking tokens, headers, or upstream error bodies.
- Repository access stays allowlisted, untrusted GitHub strings render as inert text, and all requests remain read-only (`GET`).
- Automated HTTP, DOM, and real-browser tests verify the complete flow.

## Non-Goals

- No GitHub writes, no changes to `/api/sessions` or session control-plane adapters (#56/#73), no remote/Tailscale auth changes (#74), and no owner chat (#75).
- No live service install, restart, or production deployment cutover.
