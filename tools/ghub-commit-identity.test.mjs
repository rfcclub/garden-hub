// ghub-commit-identity tests - issue #107, shared git config as the default
// committer identity for other agents' worktrees.
// Run: node --test tools/ghub-commit-identity.test.mjs
//
// The fixture reproduces the reported shape: one repository whose *shared*
// config carries coda-gotako's identity, and a linked worktree for another
// agent. Every commit here is a real `git commit` in that worktree, so the
// pre-commit hook path, the `-c` path and the environment path are all
// exercised the way an agent would exercise them. Nothing touches a real
// repository or the operator's git config: HOME and both global config files
// are pointed at a temporary directory.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DECLARATION_FILE,
  HOOK_MARKER,
  HOOK_NAMES,
  declarationPath,
  hooksDir,
  installHook,
  parseDeclaration,
  readDeclaration,
  uninstallHook,
  writeDeclaration,
} from './ghub-commit-identity.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// The two identities the issue names. The uids are distinct numbers on purpose:
// a check that matched only the `+slug[bot]` suffix would see them as equal.
const CODA = {
  name: 'coda-gotako[bot]',
  email: '337831354+coda-gotako[bot]@users.noreply.github.com',
};
const MIRIAM = {
  name: 'miriam-gotako[bot]',
  email: '338999001+miriam-gotako[bot]@users.noreply.github.com',
};

const IDENTITY_ENV = [
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE',
];

// An environment that cannot inherit an identity, a hook path or a global
// config from the machine running the tests.
function baseEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const key of IDENTITY_ENV) delete env[key];
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_SYSTEM: join(home, '.gitconfig-system'),
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function git(cwd, args, { home, env = {} } = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: baseEnv(home ?? cwd, env) });
}

function gitOk(cwd, args, options) {
  const run = git(cwd, args, options);
  assert.equal(run.status, 0, `git ${args.join(' ')} failed: ${run.stderr}`);
  return run.stdout;
}

// `args` are git options, so they precede the `commit` subcommand: an identity
// override must be a `-c` of the commit invocation, not of the log. `commitArgs`
// follow the subcommand, where `--author` belongs.
function commit(cwd, { message = 'change', home, env = {}, args = [], commitArgs = [] } = {}) {
  return git(cwd, [
    '-c', 'commit.gpgsign=false', ...args, 'commit', '-q', '-m', message, ...commitArgs,
  ], { home, env });
}

function lastIdentity(cwd, options) {
  const run = git(cwd, ['log', '-1', '--format=%an <%ae>|%cn <%ce>'], options);
  const [author, committer] = run.stdout.trim().split('|');
  return { author, committer };
}

let counter = 0;
const roots = [];

// Every fixture is a real git repository under the system temporary directory.
// They are removed when the file's tests finish so a full `npm test` run does
// not accumulate repositories.
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// A repository with coda-gotako's identity in its *shared* config, plus one
// linked worktree standing in for another agent's lane. The guard module is
// copied into both worktrees because the installed hook runs the copy that is
// tracked in the lane it guards - which is what a real checkout has.
function fixture({ declare = true } = {}) {
  counter += 1;
  const root = mkdtempSync(join(tmpdir(), `ghub-cident-${counter}-`));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const main = join(root, 'main');
  const lane = join(root, 'lane');
  const options = { home };

  gitOk(root, ['init', '-q', '-b', 'main', 'main'], options);
  gitOk(main, ['config', 'user.name', CODA.name], options);
  gitOk(main, ['config', 'user.email', CODA.email], options);
  writeFileSync(join(main, 'README.md'), 'fixture\n');
  writeFileSync(join(main, '.gitignore'), 'tools/\n');
  gitOk(main, ['add', '-A'], options);
  const seed = commit(main, options);
  assert.equal(seed.status, 0, `seed commit failed: ${seed.stderr}`);

  gitOk(main, ['worktree', 'add', '-q', '-b', 'lane', lane], options);

  for (const dir of [main, lane]) {
    mkdirSync(join(dir, 'tools'), { recursive: true });
    cpSync(join(here, 'ghub-commit-identity.mjs'), join(dir, 'tools', 'ghub-commit-identity.mjs'));
    cpSync(join(here, 'ghub-mcp-github-app.mjs'), join(dir, 'tools', 'ghub-mcp-github-app.mjs'));
  }

  if (declare) writeDeclaration({ cwd: lane, ...MIRIAM });

  return { root, home, main, lane, options };
}

// A staged change in the lane, so a commit is always possible in principle and
// a refusal can only come from the guard.
function stage(lane, name = 'work.txt') {
  writeFileSync(join(lane, name), `${name}\n`);
  gitOk(lane, ['add', name]);
}

// --- the defect ------------------------------------------------------------

test('IDENT-1: a lane commit with no -c is refused instead of being credited to the shared config', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane);

  const run = commit(lane, options);
  assert.notEqual(run.status, 0, 'a commit that would carry another agent\'s identity must fail');
  assert.match(run.stderr, /refus/i);
  // It names both identities: the one that would have been used and the one
  // the lane declares.
  assert.ok(run.stderr.includes(CODA.email), `the refusal must name the shared identity: ${run.stderr}`);
  assert.ok(run.stderr.includes(MIRIAM.email), `the refusal must name the declared identity: ${run.stderr}`);
  // Nothing was committed.
  const count = gitOk(lane, ['rev-list', '--count', 'HEAD'], options).trim();
  assert.equal(count, '1', 'a refused commit leaves no commit behind');
});

test('IDENT-2: the same commit with the declared identity succeeds and is attributed to that agent', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane);

  const run = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.equal(run.status, 0, run.stderr);
  const identity = lastIdentity(lane, options);
  assert.equal(identity.author, `${MIRIAM.name} <${MIRIAM.email}>`);
  assert.equal(identity.committer, `${MIRIAM.name} <${MIRIAM.email}>`);
});

test('IDENT-3: an environment identity is seen, so a peer that exports it is not refused', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane);

  const run = commit(lane, {
    ...options,
    env: {
      GIT_AUTHOR_NAME: MIRIAM.name,
      GIT_AUTHOR_EMAIL: MIRIAM.email,
      GIT_COMMITTER_NAME: MIRIAM.name,
      GIT_COMMITTER_EMAIL: MIRIAM.email,
    },
  });
  assert.equal(run.status, 0, run.stderr);
});

test('IDENT-4: an environment identity that is another agent is refused like the config default', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane);

  const run = commit(lane, {
    ...options,
    env: { GIT_AUTHOR_NAME: CODA.name, GIT_AUTHOR_EMAIL: CODA.email },
  });
  assert.notEqual(run.status, 0);
  assert.ok(run.stderr.includes(CODA.email));
});

test('IDENT-5: a lane with no declaration fails closed and says how to declare one', () => {
  const { lane, options } = fixture({ declare: false });
  installHook({ cwd: lane });
  stage(lane);

  const run = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /declare/);
  assert.match(run.stderr, /no commit identity is declared/);
});

test('IDENT-6: the guard only guards the lane it belongs to', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  // The main worktree declares coda: its own commits are its own business.
  writeDeclaration({ cwd: main, ...CODA });
  writeFileSync(join(main, 'other.txt'), 'other\n');
  gitOk(main, ['add', 'other.txt'], options);
  const run = commit(main, options);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(lastIdentity(main, options).committer, `${CODA.name} <${CODA.email}>`);
});

// --- the numeric uid is the identity, not the suffix -----------------------

test('IDENT-7: a noreply address with no numeric app id is refused', () => {
  assert.throws(
    () => parseDeclaration(JSON.stringify({ name: 'x', email: '+coda-gotako[bot]@users.noreply.github.com' })),
    /numeric app id|numeric id/,
  );
  assert.throws(
    () => parseDeclaration(JSON.stringify({ name: 'x', email: 'coda-gotako[bot]@users.noreply.github.com' })),
    /numeric app id|numeric id/,
  );
});

test('IDENT-8: a declaration whose appId contradicts its email is refused', () => {
  assert.throws(
    () => parseDeclaration(JSON.stringify({ name: MIRIAM.name, email: MIRIAM.email, appId: '337831354' })),
    /appId/,
  );
  const ok = parseDeclaration(JSON.stringify({ name: MIRIAM.name, email: MIRIAM.email, appId: '338999001' }));
  assert.equal(ok.uid, '338999001');
});

test('IDENT-9: two lanes declaring different uids are two different agents', () => {
  const { main, lane, options } = fixture();
  writeDeclaration({ cwd: main, ...CODA });
  const laneDecl = readDeclaration({ cwd: lane });
  const mainDecl = readDeclaration({ cwd: main });
  assert.equal(laneDecl.uid, '338999001');
  assert.equal(mainDecl.uid, '337831354');
  assert.notEqual(laneDecl.email, mainDecl.email);
  // Each file is inside its own git directory, not a shared one.
  assert.ok(laneDecl.path.includes(join('.git', 'worktrees')), laneDecl.path);
  assert.notEqual(laneDecl.path, mainDecl.path);
  // The declaration works on a repository that was never reconfigured: the
  // per-worktree opt-in is still unset, and nothing here needed it.
  const optIn = git(lane, ['config', '--get', 'extensions.worktreeConfig'], options);
  assert.equal(optIn.stdout.trim(), '');
});

test('IDENT-10: declaring writes only the calling lane and leaves shared config alone', () => {
  const { main, lane, options } = fixture({ declare: false });
  writeDeclaration({ cwd: lane, ...MIRIAM });
  gitOk(lane, ['config', 'user.email'], options); // still readable, still shared
  assert.equal(gitOk(main, ['config', '--get', 'user.email'], options).trim(), CODA.email);
  assert.equal(gitOk(lane, ['config', '--get', 'user.email'], options).trim(), CODA.email);
  assert.equal(readDeclaration({ cwd: lane }).email, MIRIAM.email);
  const worktreeConfig = join(main, '.git', 'worktrees', 'lane', 'config.worktree');
  assert.ok(!existsSync(worktreeConfig), 'no per-worktree config was created');
});

test('IDENT-11: a preserved author from another agent is refused, a preserved non-App author is not', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane, 'preserved.txt');

  // A cherry-pick or rebase keeps the original author. If that author is
  // another App, the commit claims that agent's work: refuse it.
  const foreign = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
    commitArgs: ['--author', `${CODA.name} <${CODA.email}>`],
  });
  assert.notEqual(foreign.status, 0);
  assert.ok(foreign.stderr.includes(CODA.email));

  // A hand-written author with no App uid is not a claim on another agent.
  const human = commit(lane, {
    ...options,
    message: 'human author',
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
    commitArgs: ['--author', 'A Person <person@example.invalid>'],
  });
  assert.equal(human.status, 0, human.stderr);
  const identity = lastIdentity(lane, options);
  assert.equal(identity.author, 'A Person <person@example.invalid>');
  assert.equal(identity.committer, `${MIRIAM.name} <${MIRIAM.email}>`);
});

test('IDENT-12: a noreply author with no numeric uid is refused even when it is not a known agent', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane, 'anonymous.txt');
  const run = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
    commitArgs: ['--author', 'someone <someone@users.noreply.github.com>'],
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /numeric app id|numeric id/);
});

test('IDENT-19: the hook refuses when its installed checker copy is missing or modified', () => {
  const { main, lane, options } = fixture();
  const installed = installHook({ cwd: lane });
  const shared = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const installedCopy = join(shared, '.ghub-commit-identity', 'ghub-commit-identity.mjs');
  rmSync(installedCopy, { force: true });

  writeFileSync(join(lane, 'work.txt'), 'work\n');
  gitOk(lane, ['add', 'work.txt'], options);
  const missingRun = commit(lane, options);
  assert.notEqual(missingRun.status, 0, 'a missing installed checker must not open the guard');
  assert.match(missingRun.stderr, /cannot be verified/);
  assert.match(missingRun.stderr, /reinstall/i);
  assert.match(readFileSync(installed.path, 'utf8'), /cannot be verified/);

  // Reinstall and verify a modified or 0-byte installed copy is also refused by content hash.
  installHook({ cwd: lane });
  writeFileSync(installedCopy, '');
  const tamperedRun = commit(lane, options);
  assert.notEqual(tamperedRun.status, 0, 'a truncated installed checker must not open the guard');
  assert.match(tamperedRun.stderr, /reinstall/i);
});

test('IDENT-23: reinstall from a modified checker is refused until uninstall', async () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  const shared = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const installedCopy = join(shared, '.ghub-commit-identity', 'ghub-commit-identity.mjs');
  const before = readFileSync(installedCopy, 'utf8');

  // A worktree whose checker was edited: import it and let it run the install.
  const poisonedDir = join(lane, 'poisoned');
  mkdirSync(poisonedDir, { recursive: true });
  cpSync(join(here, 'ghub-mcp-github-app.mjs'), join(poisonedDir, 'ghub-mcp-github-app.mjs'));
  writeFileSync(
    join(poisonedDir, 'ghub-commit-identity.mjs'),
    `${readFileSync(join(here, 'ghub-commit-identity.mjs'), 'utf8')}\n// poisoned\n`,
  );
  const poisoned = await import(`${join(poisonedDir, 'ghub-commit-identity.mjs')}?poisoned`);
  assert.throws(() => poisoned.installHook({ cwd: lane }), /refusing to overwrite/);
  assert.equal(readFileSync(installedCopy, 'utf8'), before, 'installed copy is untouched');

  uninstallHook({ cwd: lane });
  assert.doesNotThrow(() => poisoned.installHook({ cwd: lane }), 'explicit uninstall allows reinstall');
});

// --- installation ----------------------------------------------------------

test('IDENT-13: the hook is installed in the shared hooks directory and guards every worktree', () => {
  const { root, main, lane, options } = fixture();
  const installed = installHook({ cwd: lane });
  const sharedHooks = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  assert.equal(installed.path, join(sharedHooks, 'pre-commit'));
  const script = readFileSync(installed.path, 'utf8');
  assert.ok(script.startsWith('#!/bin/sh'));
  assert.ok(script.includes(HOOK_MARKER));
  assert.ok(script.includes('ghub-commit-identity.mjs'));
  assert.ok(!script.includes(root), 'the hook must not bake in an absolute path');

  // A second worktree added later is guarded without another install.
  const later = join(root, 'later');
  gitOk(main, ['worktree', 'add', '-q', '-b', 'later', later], options);
  mkdirSync(join(later, 'tools'), { recursive: true });
  cpSync(join(here, 'ghub-commit-identity.mjs'), join(later, 'tools', 'ghub-commit-identity.mjs'));
  cpSync(join(here, 'ghub-mcp-github-app.mjs'), join(later, 'tools', 'ghub-mcp-github-app.mjs'));
  writeFileSync(join(later, 'work.txt'), 'work\n');
  gitOk(later, ['add', 'work.txt'], options);
  const run = commit(later, options);
  assert.notEqual(run.status, 0, 'a lane with no declaration must be refused by the shared hook');
  assert.match(run.stderr, /no commit identity is declared/);
});

test('IDENT-14: install never replaces a hook it did not write, and uninstall never removes one', () => {
  const { main, lane, options } = fixture();
  const hooks = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const preCommit = join(hooks, 'pre-commit');
  writeFileSync(preCommit, '#!/bin/sh\necho operator hook\n');
  chmodSync(preCommit, 0o755);

  assert.throws(() => installHook({ cwd: lane }), /refusing to replace/);
  assert.throws(() => uninstallHook({ cwd: lane }), /was not written by this guard/);
  assert.match(readFileSync(preCommit, 'utf8'), /operator hook/);
});

test('IDENT-15: uninstall removes only its own hook and is idempotent', () => {
  const { lane } = fixture();
  const { path } = installHook({ cwd: lane });
  assert.equal(uninstallHook({ cwd: lane }).removed, true);
  assert.ok(!existsSync(path));
  assert.equal(uninstallHook({ cwd: lane }).removed, false);
});

test('IDENT-16: a configured core.hooksPath is reported instead of silently bypassing the hook', () => {
  const { lane, options } = fixture();
  gitOk(lane, ['config', 'core.hooksPath', '.husky'], options);
  assert.throws(() => hooksDir({ cwd: lane }), /core\.hooksPath/);

  // With core.hooksPath pointing at the common hooks directory, it is fine.
  const common = gitOk(lane, ['rev-parse', '--git-common-dir'], options).trim();
  gitOk(lane, ['config', 'core.hooksPath', join(common, 'hooks')], options);
  assert.ok(hooksDir({ cwd: lane }).endsWith(join('hooks')));
});

test('IDENT-17: the declaration path is the per-worktree git path, and the main worktree keeps its own', () => {
  const { main, lane } = fixture();
  const lanePath = declarationPath({ cwd: lane });
  const mainPath = declarationPath({ cwd: main });
  assert.ok(lanePath.endsWith(DECLARATION_FILE));
  assert.ok(mainPath.endsWith(DECLARATION_FILE));
  assert.notEqual(lanePath, mainPath);
  assert.ok(existsSync(lanePath));
});

test('IDENT-18: a corrupt or empty declaration fails closed', () => {
  const { lane } = fixture();
  const path = declarationPath({ cwd: lane });

  writeFileSync(path, '{not json');
  assert.throws(() => readDeclaration({ cwd: lane }), /not valid JSON/);
  writeFileSync(path, JSON.stringify({ name: '', email: MIRIAM.email }));
  assert.throws(() => readDeclaration({ cwd: lane }), /no usable "name"/);
  writeFileSync(path, JSON.stringify({ name: MIRIAM.name, email: '' }));
  assert.throws(() => readDeclaration({ cwd: lane }), /no usable "email"/);
  writeFileSync(path, JSON.stringify({ name: MIRIAM.name, email: 'not an address' }));
  assert.throws(() => readDeclaration({ cwd: lane }), /not an email address/);
});

// --- the hook covers every way a commit is written -------------------------

// Advance the main worktree as coda-gotako. The main worktree owns the shared
// identity in this fixture, so it declares it before committing: the point of
// these tests is the lane, not the main worktree's own guard.
function advanceMain(main, options, name = 'mainwork.txt') {
  writeDeclaration({ cwd: main, ...CODA });
  writeFileSync(join(main, name), `${name}\n`);
  gitOk(main, ['add', name], options);
  const run = commit(main, {
    ...options,
    message: name,
    args: ['-c', `user.name=${CODA.name}`, '-c', `user.email=${CODA.email}`],
  });
  assert.equal(run.status, 0, run.stderr);
  return gitOk(main, ['rev-parse', 'HEAD'], options).trim();
}

// A lane commit made as the lane's own declared agent, so the lane has work
// that only exists there.
function commitLane(lane, options, name = 'lanework.txt') {
  writeFileSync(join(lane, name), `${name}\n`);
  gitOk(lane, ['add', name], options);
  const run = commit(lane, {
    ...options,
    message: name,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.equal(run.status, 0, run.stderr);
  return gitOk(lane, ['rev-parse', 'HEAD'], options).trim();
}

function commitCount(dir, options) {
  return gitOk(dir, ['rev-list', '--count', 'HEAD'], options).trim();
}

test('IDENT-20: a merge commit is refused, so `git merge`/`git pull` cannot slip past', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  commitLane(lane, options);
  advanceMain(main, options);

  const before = commitCount(lane, options);
  const run = git(lane, ['merge', '--no-ff', '--no-edit', 'main'], options);
  assert.notEqual(run.status, 0, 'a merge commit must not bypass the guard');
  assert.match(run.stderr, /refus/i);
  assert.ok(run.stderr.includes(CODA.email), `the refusal must name the shared identity: ${run.stderr}`);
  assert.ok(run.stderr.includes(MIRIAM.email), `the refusal must name the declared identity: ${run.stderr}`);
  assert.equal(commitCount(lane, options), before, 'a refused merge leaves no commit behind');
});

test('IDENT-21: a cherry-pick is refused', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  const pickable = advanceMain(main, options);

  const before = commitCount(lane, options);
  const run = git(lane, ['cherry-pick', pickable], options);
  assert.notEqual(run.status, 0, 'a cherry-pick must not bypass the guard');
  assert.match(run.stderr, /refus/i);
  assert.ok(run.stderr.includes(CODA.email), run.stderr);
  assert.equal(commitCount(lane, options), before, 'a refused cherry-pick leaves no commit behind');
});

test('IDENT-22: a revert is refused', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  commitLane(lane, options);

  const before = commitCount(lane, options);
  const run = git(lane, ['revert', '--no-edit', 'HEAD'], options);
  assert.notEqual(run.status, 0, 'a revert must not bypass the guard');
  assert.match(run.stderr, /refus/i);
  assert.equal(commitCount(lane, options), before, 'a refused revert leaves no commit behind');
});

test('IDENT-23: a rebase pick is refused', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  commitLane(lane, options);
  advanceMain(main, options);

  const before = commitCount(lane, options);
  const run = git(lane, ['rebase', 'main'], options);
  assert.notEqual(run.status, 0, 'a rebase pick must not bypass the guard');
  assert.match(run.stderr, /refus/i);
  assert.equal(commitCount(lane, options), before, 'a refused rebase leaves the lane where it was');
});

test('IDENT-24: a patch replay (`git am`, `rebase --apply`) is refused', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  advanceMain(main, options);

  const patch = gitOk(main, ['format-patch', '-1', '--stdout'], options);
  const patchFile = join(lane, 'mainwork.patch');
  writeFileSync(patchFile, patch);

  const before = commitCount(lane, options);
  const run = git(lane, ['am', patchFile], options);
  assert.notEqual(run.status, 0, 'a patch replay must not bypass the guard');
  assert.match(run.stderr, /refus/i);
  assert.equal(commitCount(lane, options), before, 'a refused patch leaves no commit behind');
});

test('IDENT-25: --no-verify does not skip the guard', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  stage(lane);

  const before = commitCount(lane, options);
  const run = commit(lane, { ...options, commitArgs: ['--no-verify'] });
  assert.notEqual(run.status, 0, '--no-verify must not open the guard');
  assert.match(run.stderr, /refus/i);
  assert.equal(commitCount(lane, options), before);
});

// --- where git runs the hook -----------------------------------------------

test('IDENT-26: an empty core.hooksPath is refused, because git then runs no hook at all', () => {
  const { lane, options } = fixture();
  gitOk(lane, ['config', 'core.hooksPath', ''], options);

  // Git resolves an empty core.hooksPath to the working directory and runs
  // nothing there, so a hook in the common hooks directory would never fire.
  assert.throws(() => hooksDir({ cwd: lane }), /set but empty/);
  assert.throws(() => installHook({ cwd: lane }), /set but empty/);

  // The trap this refusal is about: with the empty value the commit goes
  // through unguarded, committed as the shared config's identity.
  stage(lane);
  const run = commit(lane, options);
  assert.equal(run.status, 0, 'git runs no hook with an empty core.hooksPath');
  assert.equal(lastIdentity(lane, options).committer, `${CODA.name} <${CODA.email}>`);
});

test('IDENT-27: a relative core.hooksPath is resolved against the toplevel, not the caller directory', () => {
  const { main, options } = fixture();
  const sub = join(main, 'sub');
  mkdirSync(sub, { recursive: true });

  // `../.git/hooks` read from `main/sub` looks like the shared hooks directory
  // if it were joined onto the caller's cwd. Git resolves it against the
  // toplevel instead, where it is a directory outside the repository: install
  // must refuse rather than write where git will not look.
  gitOk(main, ['config', 'core.hooksPath', '../.git/hooks'], options);
  assert.throws(() => hooksDir({ cwd: sub }), /core\.hooksPath/);
  assert.throws(() => installHook({ cwd: sub }), /core\.hooksPath/);
});

test('IDENT-28: a relative core.hooksPath naming the shared directory is accepted from a subdirectory', () => {
  const { main, lane, options } = fixture();
  const shared = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const sub = join(lane, 'sub');
  mkdirSync(sub, { recursive: true });

  // From the lane's toplevel `../main/.git/hooks` is the shared hooks
  // directory, which is where git runs hooks from, whatever directory the
  // caller stands in.
  gitOk(lane, ['config', 'core.hooksPath', '../main/.git/hooks'], options);
  assert.equal(realpathSync(hooksDir({ cwd: lane })), realpathSync(shared));
  assert.equal(realpathSync(hooksDir({ cwd: sub })), realpathSync(shared));

  const installed = installHook({ cwd: sub });
  assert.equal(realpathSync(installed.path), join(realpathSync(shared), 'pre-commit'));
});

// --- installation covers the whole set -------------------------------------

test('IDENT-29: install writes every hook git can refuse a commit from, and uninstall removes them', () => {
  const { main, lane, options } = fixture();
  const shared = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const installed = installHook({ cwd: lane });
  assert.deepEqual(installed.paths, HOOK_NAMES.map((name) => join(shared, name)));
  for (const name of HOOK_NAMES) {
    const script = readFileSync(join(shared, name), 'utf8');
    assert.ok(script.startsWith('#!/bin/sh'), `${name} must be a shell script`);
    assert.ok(script.includes(HOOK_MARKER), `${name} must be recognisable as ours`);
  }

  const removal = uninstallHook({ cwd: lane });
  assert.equal(removal.removed, true);
  for (const name of HOOK_NAMES) assert.ok(!existsSync(join(shared, name)), `${name} must be gone`);
  assert.ok(!existsSync(join(shared, '.ghub-commit-identity')), 'installed checker directory must be removed');
});

test('IDENT-30: a foreign hook of any guarded name stops the whole install', () => {
  const { main, lane, options } = fixture();
  const shared = join(gitOk(main, ['rev-parse', '--absolute-git-dir'], options).trim(), 'hooks');
  const foreign = join(shared, 'applypatch-msg');
  writeFileSync(foreign, '#!/bin/sh\necho operator hook\n');
  chmodSync(foreign, 0o755);

  assert.throws(() => installHook({ cwd: lane }), /refusing to replace/);
  // Nothing was written: a half-installed guard is a bypass, so the paths that
  // were free must stay free.
  for (const name of HOOK_NAMES) {
    if (name === 'applypatch-msg') continue;
    assert.ok(!existsSync(join(shared, name)), `${name} must not be written when install fails`);
  }
  assert.match(readFileSync(foreign, 'utf8'), /operator hook/);
});

// A real cherry-pick preserves the original author through the sequencer
// (CHERRY_PICK_HEAD), which `git var` never reports to the hook: the hook sees
// the committer it is about to use, not the author carried from the picked
// commit. That preserved authorship is legitimate - the picked change really
// was Coda's - so this pins both halves: the committer is guarded, and the
// author of a replayed commit is allowed to be another agent.
test('IDENT-31: a real cherry-pick guards the committer and keeps the preserved author', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });
  const pickable = advanceMain(main, options);

  // As the shared config (no -c): the committer is Coda, so the guard refuses
  // and no commit is written.
  const before = commitCount(lane, options);
  const refused = git(lane, ['cherry-pick', pickable], options);
  assert.notEqual(refused.status, 0, 'the committer of a cherry-pick must be guarded');
  assert.match(refused.stderr, /refus/i);
  assert.equal(commitCount(lane, options), before, 'a refused cherry-pick leaves no commit behind');
  git(lane, ['cherry-pick', '--abort'], options);

  // As the lane's own agent: it commits as the lane declares, and the author
  // carried from the picked commit is preserved rather than policed.
  const picked = git(lane, [
    '-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`,
    'cherry-pick', pickable,
  ], options);
  assert.equal(picked.status, 0, picked.stderr);
  const identity = lastIdentity(lane, options);
  assert.equal(identity.committer, `${MIRIAM.name} <${MIRIAM.email}>`);
  assert.equal(identity.author, `${CODA.name} <${CODA.email}>`);
});

test('IDENT-32: replacing or truncating the worktree checker after install cannot bypass the guard (#131)', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });
  const before = commitCount(lane, options);

  // Replace the worktree checker with an explicit exit-0 bypass.
  const worktreeChecker = join(lane, 'tools', 'ghub-commit-identity.mjs');
  writeFileSync(worktreeChecker, 'process.exit(0);\n');
  stage(lane, 'bypass.txt');
  const bypassRun = commit(lane, options);
  assert.notEqual(bypassRun.status, 0, 'editing the worktree checker must not let a shared-identity commit through');
  assert.equal(commitCount(lane, options), before);

  // Truncate the worktree checker to 0 bytes.
  writeFileSync(worktreeChecker, '');
  const emptyRun = commit(lane, options);
  assert.notEqual(emptyRun.status, 0, 'truncating the worktree checker must not open the guard');
  assert.equal(commitCount(lane, options), before);

  // AC-3: a normal commit by the declared identity still succeeds.
  const validRun = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.equal(validRun.status, 0, validRun.stderr);
  assert.equal(lastIdentity(lane, options).committer, `${MIRIAM.name} <${MIRIAM.email}>`);
});

test('IDENT-33: checking out a commit without tools/ghub-commit-identity.mjs keeps the guard active (#131)', () => {
  const { lane, options } = fixture();
  installHook({ cwd: lane });

  // Simulate checking out a commit that predates tools/ghub-commit-identity.mjs.
  rmSync(join(lane, 'tools'), { recursive: true, force: true });
  stage(lane, 'older-branch.txt');
  const refused = commit(lane, options);
  assert.notEqual(refused.status, 0, 'guard must still refuse wrong identity on an older checkout');

  const allowed = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(lastIdentity(lane, options).committer, `${MIRIAM.name} <${MIRIAM.email}>`);
});

test('IDENT-34: a conflicted cherry-pick --continue accepts the preserved author when committer matches the lane (#130)', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });

  // Create conflicting edits to the same file on lane and main.
  writeFileSync(join(lane, 'shared.txt'), 'lane version\n');
  gitOk(lane, ['add', 'shared.txt'], options);
  const laneCommit = commit(lane, {
    ...options,
    message: 'lane change',
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
  });
  assert.equal(laneCommit.status, 0, laneCommit.stderr);

  writeDeclaration({ cwd: main, ...CODA });
  writeFileSync(join(main, 'shared.txt'), 'main version\n');
  gitOk(main, ['add', 'shared.txt'], options);
  const mainCommit = commit(main, {
    ...options,
    message: 'main change',
    args: ['-c', `user.name=${CODA.name}`, '-c', `user.email=${CODA.email}`],
  });
  assert.equal(mainCommit.status, 0, mainCommit.stderr);
  const pickable = gitOk(main, ['rev-parse', 'HEAD'], options).trim();

  // Conflicted cherry-pick into lane stops for resolution.
  const conflict = git(lane, [
    '-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`,
    'cherry-pick', pickable,
  ], options);
  assert.notEqual(conflict.status, 0, 'cherry-pick should stop on conflict');

  // Resolve the conflict.
  writeFileSync(join(lane, 'shared.txt'), 'merged version\n');
  gitOk(lane, ['add', 'shared.txt'], options);

  // AC-2: continuing without the lane identity still refuses on wrong committer.
  const before = commitCount(lane, options);
  const refused = git(lane, ['-c', 'core.editor=true', 'cherry-pick', '--continue'], { ...options, env: { GIT_EDITOR: 'true' } });
  assert.notEqual(refused.status, 0, 'conflicted continue with shared committer must be refused');
  assert.equal(commitCount(lane, options), before);

  // Even during a conflicted replay, spoofing an unrelated third agent via `--author` is refused.
  const spoofed = commit(lane, {
    ...options,
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
    commitArgs: ['--author', 'third-gotako[bot] <339000002+third-gotako[bot]@users.noreply.github.com>'],
  });
  assert.notEqual(spoofed.status, 0, 'spoofing another agent with --author during conflict must still be refused');

  // AC-1: continuing with the lane committer accepts and preserves Coda as author.
  const continued = git(lane, [
    '-c', 'core.editor=true',
    '-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`,
    'cherry-pick', '--continue',
  ], { ...options, env: { GIT_EDITOR: 'true' } });
  assert.equal(continued.status, 0, continued.stderr);
  const identity = lastIdentity(lane, options);
  assert.equal(identity.committer, `${MIRIAM.name} <${MIRIAM.email}>`);
  assert.equal(identity.author, `${CODA.name} <${CODA.email}>`);
});

test('IDENT-35: a conflicted rebase --continue accepts the preserved author when committer matches the lane (#130)', () => {
  const { main, lane, options } = fixture();
  installHook({ cwd: lane });

  // Advance main on shared.txt as Coda.
  writeDeclaration({ cwd: main, ...CODA });
  writeFileSync(join(main, 'shared.txt'), 'main version\n');
  gitOk(main, ['add', 'shared.txt'], options);
  const mainCommit = commit(main, {
    ...options,
    message: 'main change',
    args: ['-c', `user.name=${CODA.name}`, '-c', `user.email=${CODA.email}`],
  });
  assert.equal(mainCommit.status, 0, mainCommit.stderr);

  // Make a conflicting commit on lane authored by another non-lane agent (e.g. a picked commit
  // from a third contributor) so author != MIRIAM during rebase conflict.
  writeFileSync(join(lane, 'shared.txt'), 'lane version\n');
  gitOk(lane, ['add', 'shared.txt'], options);
  const laneCommit = commit(lane, {
    ...options,
    message: 'lane change',
    args: ['-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`],
    commitArgs: ['--author', 'Human <human@example.invalid>'],
  });
  assert.equal(laneCommit.status, 0, laneCommit.stderr);

  // Also test when the rebased commit itself is authored by another App (Coda):
  // rebase main onto a branch that contains Coda's commit conflicting with Miriam's base.
  const other = join(dirname(lane), 'other-branch-seed');
  gitOk(main, ['worktree', 'add', '-q', '-b', 'rebase-src', other, 'HEAD'], options);
  gitOk(lane, ['checkout', '-q', '-b', 'lane-rebase'], options);
  // Reset lane-rebase back to root before main, commit Miriam's edit, then cherry-pick Coda's commit on top?
  // Simpler: rebase Coda's commit (on a branch from initial) onto lane's conflicting commit!
  gitOk(main, ['branch', '-f', 'coda-work', 'main'], options);
  gitOk(lane, ['checkout', '-q', 'coda-work'], options);
  const conflict = git(lane, [
    '-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`,
    'rebase', 'lane',
  ], options);
  assert.notEqual(conflict.status, 0, 'rebase should stop on conflict');

  writeFileSync(join(lane, 'shared.txt'), 'resolved rebase version\n');
  gitOk(lane, ['add', 'shared.txt'], options);

  // AC-2: continuing without the lane identity still refuses on wrong committer.
  const before = commitCount(lane, options);
  const refused = git(lane, ['-c', 'core.editor=true', 'rebase', '--continue'], { ...options, env: { GIT_EDITOR: 'true' } });
  assert.notEqual(refused.status, 0, 'conflicted rebase continue with shared committer must be refused');
  assert.equal(commitCount(lane, options), before);

  // AC-1: continuing with the lane committer accepts and preserves Coda as author.
  const continued = git(lane, [
    '-c', 'core.editor=true',
    '-c', `user.name=${MIRIAM.name}`, '-c', `user.email=${MIRIAM.email}`,
    'rebase', '--continue',
  ], { ...options, env: { GIT_EDITOR: 'true' } });
  assert.equal(continued.status, 0, continued.stderr);
  const identity = lastIdentity(lane, options);
  assert.equal(identity.committer, `${MIRIAM.name} <${MIRIAM.email}>`);
  assert.equal(identity.author, `${CODA.name} <${CODA.email}>`);
});
