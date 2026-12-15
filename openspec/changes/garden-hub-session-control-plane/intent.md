# Intent: session control-plane backend (slice 1)

Issue #56 asks for a backend the existing dashboard can call to show agent
sessions and, in later slices, answer questions, interrupt, resume, show
changes, attach a terminal and enforce a deterministic command policy. It builds
on #23 (the authenticated transport host) and the read-only dashboard from
#48/#47.

This record implements **slice 1 only**: a read-only session list behind one
existing read source, with honest provenance. It does not start, stop, answer or
resume anything, and it does not choose a production runtime for any harness.

## Scope of this change

- One neutral adapter interface over the existing append-only event log.
- Stable session identifiers namespaced by their source.
- Every state carries its source, observation time and completeness.
- A missing/stale/disconnected source, or a session without an id, is unknown or
  incomplete; it never becomes `done` and never becomes a trusted empty list.
- No personal paths, tokens, prompts or transcripts in any response.
- `GET` only; later capabilities are reported as `unsupported`.
- The route requires an authenticated host: a bearer token configured out of
  band. The loopback `Host`/`Origin` pattern check is **not** authentication and
  is not described as such.

## Deliberately out of scope

Answer/permission prompts, interrupt and resume, the changes view, terminal
attach and the policy layer. Each is its own intent and pull request with its own
tests. See `design.md` for the reference mapping and what is not copied.
