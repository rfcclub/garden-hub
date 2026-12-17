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
//   - A `pre-commit` hook alone is not enough: git runs no `pre-commit` for a
//     merge, a cherry-pick, a revert or a rebase pick, so the very operations
//     that write a commit with the shared config's identity would slip past.
//     `prepare-commit-msg` runs for all of them and `--no-verify` does not skip
//     it; `applypatch-msg` covers the patch backends (`git rebase --apply`,
//     `git am`), which run neither of the other two. All three are installed.
//   - The hooks directory is whatever git itself answers for
//     `--path-format=absolute --git-path hooks`, so a relative
//     `core.hooksPath` is resolved against the toplevel (where git resolves
//     it), not against the caller's directory, and an empty `core.hooksPath`
//     - which makes git run no hook at all - is refused instead of treated as
//     unset.
//   - Every unreadable, missing or malformed declaration refuses the commit.
//     A guard that opens when its own input is broken is the defect again.

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readGithubAppConfig, noreplyIdentityOf } from './ghub-mcp-github-app.mjs';

export const DECLARATION_FILE = 'ghub-commit-identity.json';
export const HOOK_MARKER = '# ghub-commit-identity hook v1';
export const INSTALLED_CHECKER_DIR = '.ghub-commit-identity';
const INSTALLED_CHECKER_FILES = ['ghub-commit-identity.mjs', 'ghub-mcp-github-app.mjs'];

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
// its own file and the main worktree keeps its own. `--path-format=absolute`
// makes the answer independent of the directory the caller happens to stand
// in: a relative answer is anchored at the toplevel, not at the cwd.
export function declarationPath({ cwd }) {
  const answer = gitOk(cwd, ['rev-parse', '--path-format=absolute', '--git-path', DECLARATION_FILE]).trim();
  if (!answer) throw new Error('git rev-parse --git-path returned nothing');
  return answer;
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

// Where git itself would run a hook, in absolute form. `--git-path hooks`
// honours `core.hooksPath`, and its answer is what the hook run uses: a
// relative `core.hooksPath` is anchored at the toplevel, not at the directory
// the caller stands in. An empty `core.hooksPath` makes this fail, because git
// has no hook directory then - it runs no hook at all.
function gitHooksPath({ cwd }) {
  const run = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (run.status !== 0) {
    const detail = run.stderr.trim() || `exit status ${run.status}`;
    throw new Error(`cannot tell where git would run hooks (${detail})`);
  }
  const answer = run.stdout.trim();
  if (!answer) throw new Error('git rev-parse --git-path hooks returned nothing');
  return answer;
}

export function hooksDir({ cwd }) {
  const common = gitOk(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  if (!common) throw new Error('git rev-parse --git-common-dir returned nothing');
  const shared = join(common, 'hooks');
  // A hook in a per-worktree hooks directory would only guard that worktree,
  // and the trap is that the *shared* config is what every worktree reads. A
  // `core.hooksPath` already pointing at the shared directory is the same
  // place under another name, so it is accepted; anything else is named and
  // refused rather than written where git will not look.
  const configured = git(cwd, ['config', '--get', 'core.hooksPath']);
  const isSet = configured.status === 0;
  const setting = configured.stdout.trim();
  if (isSet) {
    if (setting === '') {
      throw new Error(
        `core.hooksPath is set but empty, so git runs no hook at all and a hook in ${shared} `
        + 'would never fire. Unset core.hooksPath (git config --unset core.hooksPath) and '
        + 'install this guard again.',
      );
    }
    let resolved;
    try {
      resolved = gitHooksPath({ cwd });
    } catch (error) {
      throw new Error(
        `core.hooksPath is set to "${setting}", which git cannot resolve (${error.message}). `
        + `Point it back at the common hooks directory (${shared}) and install this guard again.`,
      );
    }
    if (resolveDir(resolved) !== resolveDir(shared)) {
      throw new Error(
        `core.hooksPath is set to "${setting}", so git runs hooks from ${resolved} and a hook `
        + `in ${shared} would never run. Point core.hooksPath back at the common hooks directory, `
        + 'or install this guard there yourself.',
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

function gitAbsolutePath({ cwd, name }) {
  const answer = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', name]);
  if (answer.status !== 0) return null;
  const resolved = answer.stdout.trim();
  return resolved || null;
}

function commitAuthorAt({ cwd, rev }) {
  if (!/^[0-9a-f]{40,64}$/i.test(rev)) return null;
  const run = git(cwd, ['log', '-1', '--format=%an%n%ae', rev]);
  if (run.status !== 0) return null;
  const [name = '', email = ''] = run.stdout.trimEnd().split('\n');
  return name.trim() && email.trim() ? { name: name.trim(), email: email.trim() } : null;
}

function unquoteGitShellValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/'\\''/g, "'");
  }
  return trimmed;
}

function parseRebaseAuthorScript(text) {
  let name = '';
  let email = '';
  for (const line of text.split(/\r?\n/)) {
    const match = /^(GIT_AUTHOR_NAME|GIT_AUTHOR_EMAIL)=(.+)$/.exec(line);
    if (!match) continue;
    const value = unquoteGitShellValue(match[2]).trim();
    if (match[1] === 'GIT_AUTHOR_NAME') name = value;
    if (match[1] === 'GIT_AUTHOR_EMAIL') email = value;
  }
  return name && email ? { name, email } : null;
}

// During a conflicted cherry-pick or rebase --continue, git exposes the
// original commit's author in GIT_AUTHOR_IDENT while recording the authoritative
// replay source in sequencer state. Reading that source lets legitimate
// conflicted continues keep the original author without weakening `--author`.
export function preservedReplayAuthor({ cwd }) {
  const cherryPickHead = gitAbsolutePath({ cwd, name: 'CHERRY_PICK_HEAD' });
  if (cherryPickHead && existsSync(cherryPickHead)) {
    const sha = readFileSync(cherryPickHead, 'utf8').trim();
    const author = commitAuthorAt({ cwd, rev: sha });
    if (author) return author;
  }
  for (const rel of ['rebase-merge/author-script', 'rebase-apply/author-script']) {
    const scriptPath = gitAbsolutePath({ cwd, name: rel });
    if (scriptPath && existsSync(scriptPath)) {
      const author = parseRebaseAuthorScript(readFileSync(scriptPath, 'utf8'));
      if (author) return author;
    }
  }
  for (const rel of ['rebase-merge/stopped-sha', 'rebase-apply/original-commit']) {
    const revPath = gitAbsolutePath({ cwd, name: rel });
    if (revPath && existsSync(revPath)) {
      const author = commitAuthorAt({ cwd, rev: readFileSync(revPath, 'utf8').trim() });
      if (author) return author;
    }
  }
  return null;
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

  // The author may be preserved from a conflicted cherry-pick or rebase, so it
  // need not equal the declaration when git sequencer state proves the exact
  // preserved identity. It may never spoof another agent via `--author`.
  if (!sameIdentity(author, declared)) {
    const preserved = preservedReplayAuthor({ cwd });
    if (preserved && sameIdentity(author, preserved)) {
      return { ok: true, declared, author, committer };
    }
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

// --- the hooks -------------------------------------------------------------

// The hook names this guard installs. `pre-commit` covers an ordinary commit;
// git runs no `pre-commit` for a merge, a cherry-pick, a revert or a rebase
// pick, so on its own it would miss exactly the operations that write a commit
// from the shared config. `prepare-commit-msg` runs for all of those and is not
// skipped by `--no-verify`; the patch backends (`git rebase --apply`, `git am`)
// run only `applypatch-msg`. Installing all three is what makes the refusal
// hold for every way a commit is written.
export const HOOK_NAMES = ['pre-commit', 'prepare-commit-msg', 'applypatch-msg'];

// One script body for all three names: whichever hook runs, it asks the same
// question about the identity the commit would carry, so the three cannot drift
// apart. The hook arguments (a message file, a source) are not needed, because
// the identity is read the same way `check` reads it.

// What the hook was about to do, so the installed script says which operation
// it guards.
const HOOK_LABELS = {
  'pre-commit': 'commit',
  'prepare-commit-msg': 'commit',
  'applypatch-msg': 'patch replay',
};

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readInstalledSources() {
  const sourceDir = dirname(fileURLToPath(import.meta.url));
  return INSTALLED_CHECKER_FILES.map((name) => {
    const content = readFileSync(join(sourceDir, name));
    return { name, content, sha256: sha256Hex(content) };
  });
}

function writeFileAtomic(path, content, mode = 0o644) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { flag: 'wx', mode });
  renameSync(temporary, path);
  chmodSync(path, mode);
}

function hookBody(hashes = {}) {
  const checkerHash = hashes['ghub-commit-identity.mjs'] ?? '';
  const appHash = hashes['ghub-mcp-github-app.mjs'] ?? '';
  const lines = [
    'set -eu',
    'hook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `checker="$hook_dir/${INSTALLED_CHECKER_DIR}/ghub-commit-identity.mjs"`,
    `app_helper="$hook_dir/${INSTALLED_CHECKER_DIR}/ghub-mcp-github-app.mjs"`,
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "ghub-commit-identity: node is required to verify the commit identity; refusing the commit" >&2',
    '  exit 1',
    'fi',
    '# Run the checker copy installed under the hooks directory rather than the',
    '# editable worktree file, so replacing or truncating the worktree file (or',
    '# checking out another commit) cannot silently weaken or open the guard.',
    'if [ ! -s "$checker" ] || [ ! -s "$app_helper" ]; then',
    '  echo "ghub-commit-identity: the installed checker copy is missing, so the commit identity cannot be verified; refusing the commit (reinstall with node tools/ghub-commit-identity.mjs install)" >&2',
    '  exit 1',
    'fi',
  ];
  if (checkerHash && appHash) {
    lines.push(
      `node --input-type=commonjs -e 'const c=require("crypto"),f=require("fs");const ok=[[process.argv[1],"${checkerHash}"],[process.argv[2],"${appHash}"]].every(([p,h])=>c.createHash("sha256").update(f.readFileSync(p)).digest("hex")===h);if(!ok){console.error("ghub-commit-identity: the installed checker copy does not match the installed hash, so the commit identity cannot be verified; refusing the commit (reinstall with node tools/ghub-commit-identity.mjs install)");process.exit(1);}' "$checker" "$app_helper"`,
    );
  }
  lines.push('exec node "$checker" check');
  return lines;
}

export function hookScript(name = 'pre-commit', hashes = {}) {
  if (!HOOK_NAMES.includes(name)) {
    throw new Error(`unknown hook ${name}; expected one of ${HOOK_NAMES.join(', ')}`);
  }
  return [
    '#!/bin/sh',
    HOOK_MARKER,
    `# Guards the ${HOOK_LABELS[name]}: a commit or patch replay whose identity is not the`,
    '# one this worktree declares is refused, so a peer who commits or merges without',
    '# -c is not credited to whoever wrote the shared config.',
    ...hookBody(hashes),
    '',
  ].join('\n');
}

// Every path the guard owns in the hooks directory, so install and uninstall
// treat the set as one thing: a half-installed guard is a bypass.
function hookPaths({ cwd }) {
  const dir = hooksDir({ cwd });
  return {
    dir,
    checkerDir: join(dir, INSTALLED_CHECKER_DIR),
    targets: HOOK_NAMES.map((name) => ({ name, path: join(dir, name) })),
  };
}

// The hashes an installed hook recorded, or null when it records none.
function recordedHashes(hookPath) {
  const match = /\[process\.argv\[1\],"([0-9a-f]{64})"\],\[process\.argv\[2\],"([0-9a-f]{64})"\]/
    .exec(readFileSync(hookPath, 'utf8'));
  if (!match) return null;
  return { 'ghub-commit-identity.mjs': match[1], 'ghub-mcp-github-app.mjs': match[2] };
}

// The source files come from the calling worktree, which an agent can edit. An
// existing install is the trusted anchor: a reinstall whose source differs from
// the hashes it recorded is refused, so a poisoned worktree copy cannot replace
// the installed checker. Changing the checker takes an explicit uninstall first.
function refuseChangedReinstall(targets, sources) {
  for (const { path } of targets) {
    if (!existsSync(path)) continue;
    const recorded = recordedHashes(path);
    const changed = !recorded || sources.some(({ name, sha256 }) => recorded[name] !== sha256);
    if (changed) {
      throw new Error(
        `${path} was installed from a checker whose hash differs from the one now in this `
        + 'worktree (or records none); refusing to overwrite the installed copy. If the change is '
        + 'intended, run `uninstall` and then `install` again from a trusted checkout.',
      );
    }
  }
}

export function installHook({ cwd }) {
  const { checkerDir, targets } = hookPaths({ cwd });
  // Check every target before writing any of them: a foreign hook on the third
  // path must not leave the first two written.
  for (const { path } of targets) {
    if (!existsSync(path)) continue;
    if (!readFileSync(path, 'utf8').includes(HOOK_MARKER)) {
      throw new Error(
        `${path} already exists and was not written by this guard; refusing to replace `
        + 'another hook. Chain it from your own hook of that name instead.',
      );
    }
  }
  const sources = readInstalledSources();
  refuseChangedReinstall(targets, sources);
  mkdirSync(checkerDir, { recursive: true, mode: 0o755 });
  const hashes = {};
  for (const { name, content, sha256 } of sources) {
    writeFileAtomic(join(checkerDir, name), content, 0o644);
    hashes[name] = sha256;
  }
  for (const { name, path } of targets) {
    writeFileSync(path, hookScript(name, hashes), { encoding: 'utf8', mode: 0o755 });
    chmodSync(path, 0o755);
  }
  return { paths: targets.map(({ path }) => path), path: targets[0].path, checkerDir };
}

export function uninstallHook({ cwd }) {
  const { checkerDir, targets } = hookPaths({ cwd });
  for (const { path } of targets) {
    if (!existsSync(path)) continue;
    if (!readFileSync(path, 'utf8').includes(HOOK_MARKER)) {
      throw new Error(`${path} was not written by this guard; leaving it alone`);
    }
  }
  const removed = [];
  for (const { path } of targets) {
    if (!existsSync(path)) continue;
    unlinkSync(path);
    removed.push(path);
  }
  rmSync(checkerDir, { recursive: true, force: true });
  return { path: targets[0].path, paths: targets.map(({ path }) => path), removed: removed.length > 0, removedPaths: removed };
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
