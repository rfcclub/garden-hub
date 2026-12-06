# Design: operational overview

A compact operations desk uses the dashboard's existing typography and surfaces:
working states and active projects lead, followed by review-stage work and a
selected repository's milestones. Each section names the source condition and
never presents an inaccessible source as an empty result.

## Rollback procedure

Before deployment, retain the previous dashboard artifact, service
configuration and start command. The service owner can stop the candidate,
start the retained artifact with that configuration, and check the dashboard
health and owner queue. The work database is opened read-only and its schema
is not migrated, so no database rollback is needed.

## Work source

Add a separate GET projection using the existing configured database path and
repository allowlist. Open SQLite read-only and select only known non-terminal
states and case-insensitive allowed repositories, applying a bounded limit
plus one after filtering. Return only canonical repository, safe issue number,
known state and parsed source update time. Derive groups from those rows and
show the observation time; a truncated sample is labelled incomplete. This is
not evidence that a process is running. With no source or a read failure, return
unavailable rather than an empty success. No arbitrary paths leave the server.

## GitHub source

Add one fixed milestones endpoint to the existing fixed-origin transport and
allowlisted reader. Fetch a single page for the selected repository; any Link
header or full page makes it incomplete. Validate milestone number, title,
state and nonnegative safe-integer open/closed counts. Present no percentage
when both counts are zero. Network, malformed and quota failures are shown as
unavailable. Reuse the existing server-wide cooldown and keep automatic refresh
at ten minutes or slower; manual refresh is no more frequent than one minute.
Only the selected repository costs a GitHub request.

An already-started work or milestone request may complete while Floor is hidden;
its validated response or failure is cached without rendering. Returning to
Floor restores that result. Keep the in-flight identity and the attempt timestamp
so navigation does not create duplicate requests or bypass the refresh cadence.

## UI and tests

Use text nodes for remote values and build links from the approved repository
and numeric issue identifier. Preserve existing views and security headers.
Use synthetic SQLite and fake HTTPS or runners for HTTP, malicious text, cap,
scope, failure, empty, refresh and responsive layout tests. Test RED before
production; retain command output. A browser check uses an isolated preview,
not the running service. Small transitions respect reduced-motion preferences.
