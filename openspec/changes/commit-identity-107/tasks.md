# Tasks: commit-identity-107

## Task 1: Failing tests (RED)

File: `tools/ghub-commit-identity.test.mjs` (node:test, real `git` in a
temporary repository with one linked worktree).

- [x] IDENT-1: a lane commit with no `-c` is refused and names both identities;
      no commit is left behind.
- [x] IDENT-2: the same commit with the declared identity succeeds and the
      author and committer are that agent.
- [x] IDENT-3: an environment identity is seen, so a peer that exports it is not
      refused.
- [x] IDENT-4: an environment identity that names another agent is refused.
- [x] IDENT-5: a lane with no declaration fails closed and says how to declare.
- [x] IDENT-6: the guard only guards the lane it is invoked in.
- [x] IDENT-7: a noreply address without a numeric app id is refused (the
      reported near-miss: a suffix-only check let a wrong uid through).
- [x] IDENT-8: a declaration whose `appId` contradicts its email is refused.
- [x] IDENT-9: two lanes with different uids are two different agents, and
      `extensions.worktreeConfig` is never needed.
- [x] IDENT-10: declaring writes only the calling lane and leaves shared config
      alone; no `config.worktree` is created.
- [x] IDENT-11: a preserved author from another App is refused; a preserved
      non-App author is not.
- [x] IDENT-12: a noreply author with no numeric uid is refused.
- [x] IDENT-13: the hook is installed in the common hooks directory and guards a
      worktree added later; the script bakes in no absolute path.
- [x] IDENT-14: install never replaces a hook it did not write; uninstall never
      removes one.
- [x] IDENT-15: uninstall removes only its own hook and is idempotent.
- [x] IDENT-16: a `core.hooksPath` elsewhere is reported; one pointing at the
      common hooks directory is accepted.
- [x] IDENT-17: the declaration path is the per-worktree git path, distinct for
      main and linked worktrees.
- [x] IDENT-18: a corrupt or empty declaration fails closed.
- [x] IDENT-19: the hook refuses when the lane's checkout has no copy of the
      checker to run, so an un-updated worktree cannot commit unguarded.
- [x] IDENT-19: the installed hook refuses when the lane has no copy of the
      checker to run, so a worktree checked out before this tool fails closed
      instead of committing as the shared config's identity.
- [x] Record the RED result: with the check body replaced by an unconditional
      pass (exports kept), IDENT-1, IDENT-4, IDENT-11 and IDENT-12 fail and the
      other fifteen pass, because they assert the surfaces rather than the
      refusal.

## Task 2: Implement the guard

File: `tools/ghub-commit-identity.mjs`.

- [x] `declarationPath` uses `git rev-parse --git-path`, so the file lands in
      `.git/worktrees/<name>/` for a linked worktree with no
      `extensions.worktreeConfig`.
- [x] `resolveIdentity` reads `git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT`,
      so `-c` and environment values are seen as the commit would use them.
- [x] `NOREPLY_IDENTITY` pins the numeric app id; a noreply address without one
      is refused rather than matched by suffix.
- [x] The committer must equal the declaration. The author may be preserved, but
      a different App uid or a uid-less noreply author is refused.
- [x] A missing, unreadable or malformed declaration refuses the commit.
- [x] `hooksDir` targets the common hooks directory and refuses a `core.hooksPath`
      that points elsewhere instead of writing where git will not look.
- [x] `install` refuses to replace a hook it did not write; `uninstall` refuses
      to remove one.
- [x] `declare` writes atomically into the calling worktree only, deriving the
      noreply address from the agent's own `GHUB_MCP_GITHUB_APP_*` settings by
      default rather than from the shared config under suspicion.

## Task 3: GREEN and regression

- [x] `node --test tools/ghub-commit-identity.test.mjs` → 19/19 pass.
- [x] `node --test tools/ghub-commit-identity.test.mjs tools/release-kit.test.mjs
      tools/ghub-mcp.test.mjs` → 67/67 pass, node v26.5.0.
- [x] Added the test file to the `npm test` list.
- [x] `npm test` before and after: the same 70 unique failing test names, all
      pre-existing and environmental (no `jsdom` installed, no permission to
      bind a loopback socket). 553 tests run after against 535 before, 482 pass
      after against 464 before: +18 is this file, and the 69 failing are the
      same names on both sides.
- [x] No shared git config was changed: no `core.hooksPath` was written, no hook
      was installed outside a temporary fixture, and
      `extensions.worktreeConfig` stays unset.

## Task 4: Documentation

- [x] `README.md`: a "Commit identity" section — what the trap is, the two
      commands, and the properties the guard pins.
- [x] `INSTALL.md`: the same for a shared checkout, with `$GHUB_DIR` paths.
- [x] `openspec/changes/commit-identity-107/`: intent, proposal, spec delta,
      tasks.

## Owner action still required

The guard is code; it refuses nothing until the owner, not a lane, runs
`node tools/ghub-commit-identity.mjs install` against the shared checkout.
Until then this change is a tested tool and a documented procedure, not an
enforced policy. That is deliberate: `install` writes shared config, which the
issue says is the owner's call.
