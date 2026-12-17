## ADDED Requirements

### Requirement: A commit carries the identity its worktree declares

A commit made in a worktree SHALL be refused when the identity it would carry is
not the identity that worktree declares.

#### Scenario: Shared config default is refused

- **WHEN** the shared git config names another agent and a worktree declares its
  own identity
- **THEN** a commit in that worktree without an explicit identity is refused,
  the refusal names both the shared identity and the declared one, and no commit
  is created

#### Scenario: Declared identity commits

- **WHEN** the commit carries the declared identity, whether through `-c` or
  through the environment
- **THEN** the commit succeeds and both author and committer name the declaring
  agent

#### Scenario: No declaration

- **WHEN** a worktree has no declaration
- **THEN** the commit is refused and the refusal says how to declare an identity

### Requirement: A noreply identity is pinned by its numeric app id

A `@users.noreply.github.com` address SHALL be accepted only with the numeric app
id it belongs to, and that id SHALL be compared, not the suffix around it.

#### Scenario: Missing uid

- **WHEN** a declared or authored address has the noreply shape but no numeric
  app id
- **THEN** it is refused

#### Scenario: Different uid

- **WHEN** an address carries a numeric uid other than the declaring worktree's
- **THEN** it is refused as another agent's identity

#### Scenario: Preserved author

- **WHEN** an author is preserved from elsewhere by a rebase or cherry-pick and
  names no App uid
- **THEN** the commit is allowed, because it claims no other agent

### Requirement: The declaration is per worktree and is not shared config

Declaring an identity SHALL write only into the calling worktree's git directory.

#### Scenario: Two lanes, two identities

- **WHEN** two worktrees of one repository each declare a different identity
- **THEN** each reads back its own declaration and the shared `user.*` config is
  unchanged

#### Scenario: No worktree-config opt-in

- **WHEN** `extensions.worktreeConfig` is unset
- **THEN** every scenario above still holds

### Requirement: The guard fails closed

Every unreadable, missing or malformed declaration, and every unreadable git
identity, SHALL refuse the commit.

#### Scenario: Corrupt declaration

- **WHEN** the declaration is not valid JSON, or lacks a name or an email
- **THEN** the commit is refused

### Requirement: Every way of writing a commit is guarded

Install SHALL write `pre-commit`, `prepare-commit-msg` and `applypatch-msg` into
the repository's common hooks directory and SHALL refuse to replace a hook it
did not write.

`pre-commit` alone is not a guard: git runs no `pre-commit` for a merge, a
cherry-pick, a revert or a rebase pick, so those would write a commit as the
shared config's identity. `prepare-commit-msg` runs for all of them and
`--no-verify` does not skip it; the patch backends (`git rebase --apply`, `git
am`) run only `applypatch-msg`, so all three names are installed as a set.

#### Scenario: Later worktree

- **WHEN** a worktree is added after the hooks are installed
- **THEN** its commits are guarded without another install

#### Scenario: Merge, cherry-pick, revert, rebase pick

- **WHEN** a merge, cherry-pick, revert or rebase pick would carry an identity
  other than the declared one
- **THEN** it is refused and no commit is written

#### Scenario: Patch replay

- **WHEN** `git am` or `git rebase --apply` would carry an identity other than
  the declared one
- **THEN** it is refused and no commit is written

#### Scenario: `--no-verify`

- **WHEN** a commit is made with `--no-verify`
- **THEN** the guard still refuses an identity other than the declared one

#### Scenario: Foreign hook

- **WHEN** a hook of any of the three guarded names was written by someone else
- **THEN** install reports it and writes none of the three

### Requirement: The hooks run where git actually looks

Install SHALL write only where git runs hooks, and SHALL refuse a
`core.hooksPath` that would make the hooks unreachable.

#### Scenario: Empty `core.hooksPath`

- **WHEN** `core.hooksPath` is set but empty
- **THEN** install refuses, because git then runs no hook at all

#### Scenario: Relative `core.hooksPath`

- **WHEN** `core.hooksPath` is relative and names a directory other than the
  common hooks directory once resolved against the worktree toplevel, the way
  git resolves it
- **THEN** install reports it and writes nothing, even from a subdirectory
