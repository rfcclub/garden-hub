# Intent: Garden Hub operational overview

## Problem

The dashboard's Floor does not show the working lane, active projects, work
in review, or milestone progress together. An absent work source can be
mistaken for an empty lane, and the Project view does not expose milestones.

## Desired Outcome

Show these four areas directly on the read-only Floor using the configured
work database and GitHub repository allowlist. A visitor can see which source
was observed, when, and whether a result is unavailable or incomplete.

## Scope

- Display observed non-terminal work by recorded state and repository.
- List active configured repositories and work in the review states.
- Display bounded milestone counts and progress for a selected allowed
  repository, without claiming an empty source when it is unavailable.
- Preserve the existing owner queue, Project, Review, security and pagination.

## Non-Goals

- No work dispatch, issue mutation, approval, GitHub write or deployment.
- Do not infer current worker presence from a stored work state.
- Do not change the work database or a running service or its configuration.

## Constraints

- Read only, loopback only, configured allowlist only; external text is inert.
- Bound rows, requests and refresh, and label cutoff and unavailable states.
- Scope, credential handling and cooldown from the Project/Review transport
  continue to apply to milestone reads.
- Implement and verify in an isolated checkout; release is a separate step.

## Success Criteria

- Floor visibly names the working lane, active projects, review-stage work and
  milestone progress and distinguishes unavailable from a verified empty set.
- The work projection is bounded, repository-scoped, read-only and explicitly
  describes recorded states rather than making a claim about live workers.
- Milestones use the selected allowed repository's GitHub data and report
  uncertainty, truncation and zero-item progress honestly.
- Tests cover real HTTP responses with synthetic work data, safe text rendering,
  invalid scope, unavailable data and bounded projections; existing tests pass.

## Risks

- Database observations can be stale and list caps may omit entries: disclose
  observation time and truncation.
- GitHub quotas are shared: reuse the process-wide transport and cadence.

## Intent Approval

Status: APPROVED

The owner directly requested the four visible areas and authorized continued
Garden Hub work. This covers isolated implementation and testing, not a
service change or publication.
