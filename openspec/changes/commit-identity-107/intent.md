# Intent: a worktree commits as the agent it declares (issue 107)

Issue #107: "Shared git config makes Coda the default committer identity for
other agents' worktrees." The issue body is the intent of record; this folder
restates it so the proposal and the code agree.

## Problem

The repository's shared git config carried `coda-gotako[bot]` as
`user.name`/`user.email`, and `extensions.worktreeConfig` was unset. Every
linked worktree therefore resolved that identity unless it overrode it. An agent
who committed in their own worktree without passing `-c user.name=... -c
user.email=...` was committed as Coda, crediting the wrong agent on a public
repository.

Measured on the operator's machine, 2026-12-16:

| probe | result |
| --- | --- |
| `git config --get user.email` (repo checkout) | `337831354+coda-gotako[bot]@users.noreply.github.com` |
| `git config --get extensions.worktreeConfig` | unset |
| `git -C <any linked worktree> config --get user.email` | the same address |
| `.git/hooks` | only `*.sample` files |

The defect is latent, not observed: the distinct author emails across the last
40 commits of `origin/main` all resolve to the agent they name. It is a standing
trap, not a known incident.

## Desired outcome

A commit made in any agent's worktree carries that agent's identity, or fails
loudly. It never silently inherits whichever agent last wrote the shared config.

## Acceptance Criteria

- A commit in a worktree that would carry an identity other than the one that
  worktree declares is refused, and the refusal names both identities.
- A commit carrying the declared identity succeeds and is recorded under it.
- An identity passed with `-c` or exported through `GIT_AUTHOR_*`/
  `GIT_COMMITTER_*` is seen exactly as the commit would use it.
- A worktree with no declaration, or with a corrupt one, fails closed.
- A `@users.noreply.github.com` identity must carry a numeric app id; a
  declaration whose address lacks one, or whose `appId` contradicts it, is
  refused. Matching the `+<slug>[bot]@users.noreply.github.com` suffix alone is
  not sufficient: the issue records that a suffix-only check let a wrong uid
  through.
- The guard is per worktree and needs no `extensions.worktreeConfig`.
- Installing the hook covers every worktree from the common hooks directory,
  never replaces a hook it did not write, and reports a `core.hooksPath` that
  would bypass it instead of writing where git will not look.
- Shared config is never rewritten by this change.

## Non-goals

- Do not set `extensions.worktreeConfig` or `user.*` on the shared config. That
  is candidate fix 2 in the issue and is the owner's call; this change needs
  neither.
- Do not install the hook as part of a test, a build, or an MCP call. Installing
  is an explicit owner action on shared config, which is why the tests exercise
  it only inside temporary repositories.
- Do not police the author beyond the misattribution: a rebase or cherry-pick
  legitimately preserves an author that is not the committer.
- Do not change the GitHub App registration, `github_identity`, or any transport
  surface.
