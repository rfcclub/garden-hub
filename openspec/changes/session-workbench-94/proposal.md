# Proposal: session-workbench-94

Issue: rfcclub/garden-hub#94, the container for the five workbench surfaces #47
named and no issue delivered.

## Why

Four of the five surfaces share one defect shape: the contract exists and the
capability does not. The transport host knows three command types and the ACP
adapter can create a session, but no route reached `session/new`; interrupt
asserted an outcome it cannot observe; the changes view and the policy layer did
not exist at all; terminal attach has no reader anywhere. Meanwhile the session
projection still listed `changes`, `interrupt` and `terminal` as unsupported,
which stopped being true for two of them the moment their owners landed.

## What changes

- `session-start` and `session-resume` become command types the operator can
  enable, reaching ACP `session/new` and `session/load` through the existing
  adapter. A harness that cannot honour a resume is reported `unknown`, never
  resumed.
- `session-cancel`'s receipt records `requested`, never `cancelled`.
- A deterministic policy layer (`ghub-transport-policy.mjs`) refuses a fixed,
  documented deny-list of destructive commands before an adapter sees them.
- A changes view (`ghub-session-changes.mjs`, `GET /api/sessions/changes`) reads
  one configured session workspace with `git status` and `git diff --numstat`.
- The session projection's unsupported list shrinks to `terminal`, the one
  surface re-scoped rather than delivered; the transport capabilities report
  names the host-derived surfaces only.

## Impact

Transport host, ACP adapter, a new policy module, a new changes reader and its
route, the session projection and dashboard copy, README and tests. No
production runtime is chosen (#7 is out of scope), and no write action #73 slice
4 does not authorize is added.
