#!/usr/bin/env node
// ghub-commit-identity - refuse a commit that would be attributed to another
// agent because of the shared git config (garden-hub#107).
//
// The repository config can carry one agent's `user.name`/`user.email`, and
// every linked worktree resolves it unless the worktree overrides it. An agent
// who commits without passing `-c user.email=...` is then recorded as whoever
// last wrote the shared config, and the work is credited to the wrong agent on
// a public repository. Passing `-c` on every commit depends on every agent
// remembering, which is the property that failed.
//
// This module makes the expected identity a fact each worktree *declares*,
// stored beside that worktree in the git directory, and refuses a commit whose
// identity is anything else. Nothing here writes shared config:
// `core.hooksPath`/`.git/hooks` belong to the owner, so `install` is an
// explicit owner action and `declare` writes only into the calling worktree.
//
// What is pinned, and why:
//
//   - The declaration lives at `git rev-parse --git-path
//     ghub-commit-identity.json`, which is `.git/worktrees/<name>/...` for a
//     linked worktree. Each lane declares its own identity without
//     `extensions.worktreeConfig`, so this works on a checkout that has never
//     been reconfigured.
//   - A `...@users.noreply.github.com` address must carry a *numeric* app id.
//     A check that matched only the `+<slug>[bot]@users.noreply.github.com`
//     suffix let a wrong uid through, so the number is part of the comparison,
//     not decoration.
//   - The identity is read with `git var GIT_AUTHOR_IDENT`/`GIT_COMMITTER_IDENT`,
//     so values reported through the environment and through `-c` are seen
//     exactly as the commit would use them. Reading `git config user.email`
//     instead would miss both.
//   - The *committer* is the agent acting now, so it must equal the declaration
//     in name and email. The author may be preserved from elsewhere (a rebase or
//     a cherry-pick keeps the original author), so an author is refused only
//     when it names a *different* bot uid - the misattribution this guards.
//   - Every unreadable, missing or malformed declaration refuses the commit.
//     A guard that opens when its own input is broken is the defect again.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readGithubAppConfig, noreplyIdentityOf } from './ghub-mcp-github-app.mjs';

export const DECLARATION_FILE = 'ghub-commit-identity.json';
export const HOOK_MARKER = '# ghub-commit-identity hook v1';

// `<numeric id>+<login or slug>[bot]@users.noreply.github.com`. The numeric id
// is captured on purpose: two different Apps can share a slug shape, and only
// the number distinguishes one agent from another.
export const NOREPLY_IDENTITY =
  /^([1-9][0-9]*)\+([A-Za-z0-9._-]+(?:\[bot\])?)@users\.noreply\.github\.com$/;

const DEFAULT_NO_UID =
  'a GitHub noreply identity must carry the numeric app id it belongs to: '
  + 'expected "<app-id>+<slug>@users.noreply.github.com", for example '
  + '"338374253+aura-gotako[bot]@users.noreply.github.com"';

// One command runner, so every git read has the same shape and the same
// failure text. Nothing here writes to the repository.
function git(cwd, args) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (run.error) {
    throw new Error(`cannot run git ${args.join(' ')}: ${run.error.message}`);
  }
  return {
    status: run.status,
    stdout: String(run.stdout ?? ''),
    stderr: String(run.stderr ?? ''),
  };
}

function gitOk(cwd, args) {
  const run = git(cwd, args);
  if (run.status !== 0) {
    const detail = run.stderr.trim() || `exit status ${run.status}`;
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
  return run.stdout;
}

// `--git-path` answers where git itself would look, so a linked worktree gets
// its own file and the main worktree keeps its own. A relative answer is
// relative to the cwd the command ran in.
export function declarationPath({ cwd }) {
  const answer = gitOk(cwd, ['rev-parse', '--git-path', DECLARATION_FILE]).trim();
  if (!answer) throw new Error('git rev-parse --git-path returned nothing');
  return answer.startsWith('/') ? answer : join(cwd, answer);
}

// A path as the filesystem spells it, so `--git-common-dir`'s answer and a
// configured `core.hooksPath` are compared by where they point, not by how they
// were typed. A path that does not exist is compared as written: refusing an
// install over a missing directory would be a guess, and the caller still gets
// a real answer.
function resolveDir(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function hooksDir({ cwd }) {
  const common = gitOk(cwd, ['rev-parse', '--git-common-dir']).trim();
  if (!common) throw new Error('git rev-parse --git-common-dir returned nothing');
  const commonPath = common.startsWith('/') ? common : join(cwd, common);
  const shared = join(commonPath, 'hooks');
  // A hook in a per-worktree hooks directory would only guard that worktree,
  // and the trap is that the *shared* config is what every worktree reads. A
  // `core.hooksPath` already pointing at the shared directory is the same
  // place under another name, so it is accepted; anything else is named and
  // refused rather than written where git will not look.
  const configured = git(cwd, ['config', '--get', 'core.hooksPath']);
  const hooksPath = configured.status === 0 ? configured.stdout.trim() : '';
  if (hooksPath !== '') {
    const resolved = hooksPath.startsWith('/') ? hooksPath : join(cwd, hooksPath);
    if (resolveDir(resolved) !== resolveDir(shared)) {
      throw new Error(
        `core.hooksPath is set to "${hooksPath}", so a hook in ${shared} would never run. `
        + 'Point core.hooksPath back at the common hooks directory, or install this guard '
        + 'there yourself.',
      );
    }
  }
  return shared;
}

// --- the declared identity -------------------------------------------------

export function parseDeclaration(text, { source = DECLARATION_FILE } = {}) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not valid JSON; rewrite it with \`declare\``);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source} must be a JSON object with "name" and "email"`);
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const email = typeof value.email === 'string' ? value.email.trim() : '';
  if (!name) throw new Error(`${source} has no usable "name"`);
  if (!email) throw new Error(`${source} has no usable "email"`);
  if (email.includes(' ') || email.includes('<') || email.includes('>')) {
    throw new Error(`${source} holds something that is not an email address: ${email}`);
  }
  const uid = numericUid(email, { source });
  if (value.appId !== undefined) {
    const declared = String(value.appId).trim();
    if (declared !== uid) {
      throw new Error(
        `${source} declares appId ${declared} but its email carries uid ${uid === null ? '(none)' : uid}; `
        + 'the number and the address must name the same app',
      );
    }
  }
  return {
    name,
    email,
    ...(uid === null ? {} : { uid }),
  };
}

// The number in a noreply address is what makes it an identity rather than a
// pattern. An address of that shape without one is refused instead of matched
// by suffix.
function numericUid(email, { source }) {
  if (!email.endsWith('@users.noreply.github.com')) return null;
  const match = NOREPLY_IDENTITY.exec(email);
  if (!match) {
    throw new Error(`${source}: ${DEFAULT_NO_UID} (got "${email}")`);
  }
  return match[1];
}

export function readDeclaration({ cwd }) {
  const path = declarationPath({ cwd });
  if (!existsSync(path)) {
    throw new Error(
      `no commit identity is declared for this worktree (${path} is missing). `
      + 'Declare the identity you commit as, then retry: '
      + '`node tools/ghub-commit-identity.mjs declare --name "<your name>"` '
      + '(it reads the app id and slug of your own GHUB_MCP_GITHUB_APP_* settings).',
    );
  }
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error.message}`);
  }
  const declaration = parseDeclaration(text, { source: path });
  return { ...declaration, path };
}

// Atomic, per-worktree, not tracked: the file lives in the git directory.
export function writeDeclaration({ cwd, name, email }) {
  const declaration = parseDeclaration(JSON.stringify({ name, email }), { source: 'the identity to declare' });
  const path = declarationPath({ cwd });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ name: declaration.name, email: declaration.email }, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  renameSync(temporary, path);
  return { ...declaration, path };
}

// --- the identity the commit would actually carry --------------------------

const IDENT = /^(.*[^ ]) <([^<>]+)> [0-9]+ [+-][0-9]{4}$/;

// `git var` reports what the commit would use: environment values and `-c`
// overrides are already applied, which `git config user.email` would not show.
export function resolveIdentity({ cwd, kind }) {
  if (kind !== 'AUTHOR' && kind !== 'COMMITTER') {
    throw new Error(`identity kind must be AUTHOR or COMMITTER, got ${kind}`);
  }
  const variable = `GIT_${kind}_IDENT`;
  const answer = git(cwd, ['var', variable]);
  if (answer.status !== 0) {
    const detail = answer.stderr.trim() || `exit status ${answer.status}`;
    throw new Error(
      `git could not report ${variable} (${detail}). Set user.name and user.email, `
      + 'or pass -c user.name=... -c user.email=... on the commit.',
    );
  }
  const line = answer.stdout.trim();
  const match = IDENT.exec(line);
  if (!match) {
    throw new Error(`git var ${variable} returned an unreadable identity: "${line}"`);
  }
  return { name: match[1], email: match[2] };
}

function sameIdentity(a, b) {
  return a.name === b.name && a.email === b.email;
}

// Returns the check result, or throws with the refusal text. The message names
// both identities: the committing agent needs to see which agent would have
// been credited, otherwise the failure reads as an arbitrary refusal.
export function checkCommitIdentity({ cwd }) {
  const declared = readDeclaration({ cwd });
  const committer = resolveIdentity({ cwd, kind: 'COMMITTER' });
  const author = resolveIdentity({ cwd, kind: 'AUTHOR' });

  if (!sameIdentity(committer, declared)) {
    throw new Error(
      `this commit would be committed as ${committer.name} <${committer.email}>, `
      + `but this worktree declares ${declared.name} <${declared.email}>. `
      + 'Commit with that identity (-c user.name=... -c user.email=...), or redeclare '
      + 'the worktree if the declared identity is wrong.',
    );
  }

  // The author may be preserved from a commit that came from elsewhere, so it
  // need not equal the declaration. It may not name a *different* agent's
  // noreply address: that is the misattribution this guard exists for, in
  // whichever direction it happens.
  if (!sameIdentity(author, declared)) {
    const authorUid = NOREPLY_IDENTITY.exec(author.email)?.[1] ?? null;
    const declaredUid = declared.uid ?? null;
    if (authorUid !== null && authorUid !== declaredUid) {
      throw new Error(
        `the author of this commit is ${author.name} <${author.email}>, whose app id ${authorUid} `
        + `is not this worktree's app id ${declaredUid ?? '(none)'}. A commit may not be authored `
        + 'as another agent.',
      );
    }
    if (author.email.endsWith('@users.noreply.github.com') && authorUid === null) {
      throw new Error(
        `the author of this commit is ${author.name} <${author.email}>, which names a GitHub `
        + `noreply identity without a numeric app id. ${DEFAULT_NO_UID}`,
      );
    }
  }

  return { ok: true, declared, author, committer };
}

// --- the hook --------------------------------------------------------------

function hookScript() {
  return [
    '#!/bin/sh',
    HOOK_MARKER,
    '# Installed by `node tools/ghub-commit-identity.mjs install`. Removed by `uninstall`.',
    '# Refuses a commit whose identity is not the one this worktree declares, so a',
    '# peer who commits without -c is not credited to whoever wrote the shared config.',
    'set -eu',
    'top=$(git rev-parse --show-toplevel)',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "ghub-commit-identity: node is required to verify the commit identity; refusing the commit" >&2',
    '  exit 1',
    'fi',
    '# A lane checked out at a commit that predates this tool has no checker to run.',
    '# Refusing is the point: the alternative is committing as whoever wrote the',
    '# shared config, which is the trap the hook exists for.',
    'if [ ! -f "$top/tools/ghub-commit-identity.mjs" ]; then',
    '  echo "ghub-commit-identity: this checkout has no tools/ghub-commit-identity.mjs, so the commit identity cannot be verified; refusing the commit (rebase this worktree onto a branch that has the guard)" >&2',
    '  exit 1',
    'fi',
    'exec node "$top/tools/ghub-commit-identity.mjs" check',
    '',
  ].join('\n');
}

export function installHook({ cwd }) {
  const dir = hooksDir({ cwd });
  const path = join(dir, 'pre-commit');
  if (existsSync(path)) {
    const current = readFileSync(path, 'utf8');
    if (!current.includes(HOOK_MARKER)) {
      throw new Error(
        `${path} already exists and was not written by this guard; refusing to replace `
        + 'another hook. Chain it from your own pre-commit instead.',
      );
    }
  }
  writeFileSync(path, hookScript(), { encoding: 'utf8', mode: 0o755 });
  chmodSync(path, 0o755);
  return { path };
}

export function uninstallHook({ cwd }) {
  const path = join(hooksDir({ cwd }), 'pre-commit');
  if (!existsSync(path)) return { path, removed: false };
  if (!readFileSync(path, 'utf8').includes(HOOK_MARKER)) {
    throw new Error(`${path} was not written by this guard; leaving it alone`);
  }
  unlinkSync(path);
  return { path, removed: true };
}

// --- CLI -------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function die(command, message) {
  console.error(`ghub-commit-identity: ${message}`);
  process.exit(command === 'check' ? 1 : 2);
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const command = args._[0] ?? 'check';
  const cwd = process.cwd();

  if (command === 'check') {
    try {
      const result = checkCommitIdentity({ cwd });
      console.error(
        `ghub-commit-identity: committing as ${result.committer.name} <${result.committer.email}>`,
      );
      return;
    } catch (error) {
      die(command, `${error.message}\nRefusing the commit.`);
    }
  }

  if (command === 'show') {
    try {
      const declared = readDeclaration({ cwd });
      console.log(JSON.stringify({
        declaration: { name: declared.name, email: declared.email, path: declared.path },
        author: resolveIdentity({ cwd, kind: 'AUTHOR' }),
        committer: resolveIdentity({ cwd, kind: 'COMMITTER' }),
      }, null, 2));
    } catch (error) {
      die(command, error.message);
    }
    return;
  }

  if (command === 'declare') {
    const name = typeof args.name === 'string' ? args.name : '';
    if (!name.trim()) die(command, 'declare needs --name "<the identity you commit as>"');
    let email = typeof args.email === 'string' ? args.email.trim() : '';
    if (!email) {
      // The default is the agent's own App, because the app id is the number
      // that pins the identity. A hand-typed address is allowed but never
      // guessed from the shared config, which is the value under suspicion.
      try {
        const app = readGithubAppConfig();
        email = noreplyIdentityOf(app) ?? '';
      } catch (error) {
        die(
          command,
          `${error.message}\nOr pass --email "<your noreply address with its numeric id>".`,
        );
      }
      if (!email) {
        die(
          command,
          'GHUB_MCP_GITHUB_APP_SLUG is not set, so the app noreply address cannot be derived; '
          + 'pass --email "<your noreply address with its numeric id>".',
        );
      }
    }
    try {
      const written = writeDeclaration({ cwd, name, email });
      console.log(JSON.stringify({ declared: { name: written.name, email: written.email }, path: written.path }, null, 2));
    } catch (error) {
      die(command, error.message);
    }
    return;
  }

  if (command === 'install' || command === 'uninstall') {
    try {
      const result = command === 'install' ? installHook({ cwd }) : uninstallHook({ cwd });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      die(command, error.message);
    }
    return;
  }

  die(command, `unknown command: "${command}". Use: check | declare | install | uninstall | show`);
}

// Run the CLI only when invoked directly, so the module can be imported by a
// test without doing any work. Compare realpaths so a symlinked invocation
// also runs.
function isMainInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainInvocation()) main();
