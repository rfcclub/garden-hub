# Intent: Garden Hub dashboard slice 2 on current main

## Problem

The current dashboard serves a read-only event and blocked-work view, but its
Project and Review screens cannot show current GitHub issues, pull requests,
head-specific review context, or diffs. The previously selected dashboard
design and its isolated implementation are not present on the current main
tree. Replacing the current server with the earlier one would lose newer
configuration, privacy, loopback, and pagination guarantees.

## Desired Outcome

Restore the previously selected dashboard design and add read-only live
Project and Review views, integrated with the current dashboard server.
Review presents identifiable intent context when available, or explicitly
says it is unavailable; a PR description alone is not proof of an intent.
The current events and works UI, data endpoints, cursors, configuration,
security headers, and existing wake and messaging behavior remain usable.

## Scope

- Expose read-only GitHub projections only for repositories in the operator's
  explicit configuration; an empty configuration starts normally and exposes
  an unavailable or empty GitHub scope without invoking the GitHub runner.
  The earlier approval records two initial operator-selected repositories in
  a private provenance receipt; it does not authorize hardcoded defaults or a
  change to any running configuration.
- Show the selected repository, refresh state, pull request head, review commit
  identity, and incomplete or stale data clearly. Treat remote text as untrusted.
- Restore the selected visual design without restoring hardcoded local
  identities, repository defaults, private paths, or controls that claim
  unsupported writes. Keep Meeting and Shift honestly marked as snapshots.
- Preserve the current events and works views and keyset pagination, and the
  current default-deny security and neutral-label behavior.

## Non-Goals

- No GitHub writes, issue creation, review submission, approval, merge, task
  dispatch, or claim that displaying a diff is a review.
- No service installation, restart, live cutover, public publication, or
  changes to the app-server and MCP protocol.
- No data migration, new GitHub permission, external hosting, or new live
  data source for Meeting or Shift.

## Constraints

- Retain loopback-only serving, GET-only API, Host and Origin validation,
  current content security policy, no-store and other security headers.
- Use a bounded, validated server-side GitHub runner without a shell; never
  return credentials, stderr, local paths, or unsanitized error details.
- Bound runtime, response sizes, concurrency and refresh; report failures,
  partial results, stale cache and a changed head without overstating evidence.
- Work in an isolated checkout. Test first and capture evidence before
  implementing. Publication and deployment are separate decisions.

## Success Criteria

- Current events and works endpoints, pagination, neutral defaults, security
  checks and current wake and MCP regression tests remain intact.
- A real HTTP test with a fake GitHub runner proves a configured Project
  request returns bounded issue and pull-request projections, and rejects
  invalid or non-allowlisted repositories before a runner call.
- Review identifies the selected PR, head and review commits, shows sourced
  intent context when available, and marks unavailable or ambiguous intent,
  truncated data, or head-changing diff data incomplete.
- The restored design renders external content safely and distinguishes
  loading, empty, stale, partial and unavailable states; Meeting and Shift
  are disclosed snapshots.
- An isolated browser observation captures both Project and Review with
  permitted real GitHub data; old archive screenshots are not port acceptance.

## Risks

An incomplete port could relax the newer main's privacy or pagination
contracts. A remote head may change while being read. The archived design
contains sample content and inline styles that must not be copied as live data
or require weakening the current CSP.

## Approval Provenance

The original slice-2 intent records owner approval on 2026-11-08 for the
selected design and read-only GitHub-backed Project and Review, with no
deployment or live change. Its recorded SHA-256 is
`075355b494b5fb9e1e8b38d298218c006e8589cdd82a5a528f7b85ca815b7626`.
The implementer selected the technical path that preserves the original design
while retaining current-main events, works and security. That technical choice
and the original approval do not by themselves certify this rewritten intent
or a new gate result.

## Intent Approval

Status: APPROVED

Approval was reported under owner delegation on 2026-12-02.
Reported intent preimage SHA-256:
`7f225f1cfa0e556f6f1d2a5145cdb9bc1ad2b82ffb7d3d72a530d2e8bb64687a`.
The preimage bytes are unavailable for independent verification.

Approval covers isolated implementation and local testing only. It does not
authorize publication, merge, installation, restart or a live change. Plan
review and independent code review remain distinct.
