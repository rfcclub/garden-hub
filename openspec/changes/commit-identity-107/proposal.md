# Proposal: commit-identity-107

Issue: rfcclub/garden-hub#107. The issue body is the intent of record; this
proposal restates it so the change folder agrees with it.

## Why nothing in the issue's candidate list is enough on its own

The issue offers three fixes: a common `pre-commit` hook, `worktreeConfig` plus
per-worktree `user.*`, and per-commit `-c`. All three are reasonable; each needs
one missing piece.

- A hook that checks identity needs to know *which* identity is correct for the
  worktree it is running in. There is no such fact today.
- `extensions.worktreeConfig=true` gives each worktree its own config, but
  turning it on is a shared-config change that affects every lane at once, and
  it does not fail closed: a lane that never sets `user.*` still inherits the
  shared value.
- Per-commit `-c` is what the issue's author already does, and it is the
  property that failed.

## What changes

**`tools/ghub-commit-identity.mjs` (new)**

- `declare` writes `{name, email}` to `git rev-parse --git-path
  ghub-commit-identity.json`. For a linked worktree that is
  `.git/worktrees/<name>/ghub-commit-identity.json`, so each lane declares its
  own identity without `extensions.worktreeConfig`. The file is per lane,
  untracked and inside the git directory.
- `check` reads `git var GIT_AUTHOR_IDENT` and `GIT_COMMITTER_IDENT`, so `-c`
  and environment identities are seen exactly as the commit would use them, and
  refuses unless the committer equals the declaration and the author names no
  different App uid.
- `install`/`uninstall` write and remove three hooks in the repository's common
  hooks directory: `pre-commit`, `prepare-commit-msg` and `applypatch-msg`. One
  is not enough. Git runs no `pre-commit` for a merge, a cherry-pick, a revert
  or a rebase pick - exactly the operations that would carry the shared config's
  identity - while `prepare-commit-msg` runs for all of them and `--no-verify`
  does not skip it; the patch backends (`git rebase --apply`, `git am`) run only
  `applypatch-msg`. Installing is the owner's action: the tool checks all three
  names before writing any of them, refuses to replace a hook it did not write,
  and refuses a `core.hooksPath` that would make the hooks unreachable - one
  that points elsewhere, one that is empty (git then runs no hook at all), or a
  relative one that resolves (against the worktree toplevel, the way git
  resolves it) to a directory other than the common hooks directory.
- A noreply address must carry a numeric app id. The issue records that a
  suffix-only check let a wrong uid through, so the number is compared.

**`tools/ghub-commit-identity.test.mjs` (new)** — `IDENT-1..31`, each a real
`git commit`, merge, cherry-pick, revert, rebase or patch replay in a fixture
repository whose shared config carries another agent's identity.

**`package.json`** — the new test file joins `npm test`.

**`README.md`, `INSTALL.md`** — the mechanism, the three hooks and why one is
not enough, the numeric-uid requirement, the `core.hooksPath` handling, and the
fact that `install` is an owner action on shared config.

## Impact

No shared config is changed by this change: `declare` writes only into the
calling worktree's git directory, and `install` writes a hook the operator asked
for. `extensions.worktreeConfig` stays unset, so nothing about an existing
checkout's config resolution changes. Nothing runs unless the operator installs
the hook; a repository that does not install it is exactly as it is today.
