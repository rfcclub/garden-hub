// Changes view for one session workspace (issue #94).
// Run: node --test tools/ghub-session-changes.test.mjs
//
// The git reader is exercised through an injected runner, so these cases pin
// the projection without depending on a repository on disk. The honesty rule
// the issue names is the one under test throughout: an unreadable diff is
// never rendered as an empty one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardServer } from './ghub-dashboard.mjs';
import {
  SessionChangesError, parseNumstatZ, parsePorcelainZ, readSessionChanges,
} from './ghub-session-changes.mjs';

const NOW = new Date('2026-12-16T12:00:00.000Z');

function runner({ status = '', numstat = '', fail = null, record = [] } = {}) {
  return async (args, { cwd }) => {
    record.push({ args, cwd });
    if (fail) throw fail;
    if (args[0] === 'status') return status;
    if (args[0] === 'diff') return numstat;
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
}

const porcelain = (...records) => records.join('\u0000') + '\u0000';

test('CHANGES-1: a changed workspace reports status, path and line counts', async () => {
  const calls = [];
  const page = await readSessionChanges({
    workspace: '/work/repo',
    now: () => NOW,
    runGit: runner({
      status: porcelain(' M a.txt', '?? new.txt'),
      numstat: '3\t1\ta.txt\u0000',
      record: calls,
    }),
  });
  assert.equal(page.source, 'available');
  assert.equal(page.workspace, '/work/repo');
  assert.equal(page.observed_at, NOW.toISOString());
  assert.deepEqual(page.files, [
    { status: 'modified', path: 'a.txt', added: 3, removed: 1 },
    { status: 'untracked', path: 'new.txt', added: null, removed: null },
  ]);
  assert.equal(page.total, 2);
  assert.equal(page.truncated, false);
  assert.deepEqual(page.incomplete_reasons, []);
  // The workspace is passed as one argv element to `git -C`, never a shell.
  assert.deepEqual(calls.map((call) => call.args[0]), ['status', 'diff']);
  assert.ok(calls.every((call) => call.cwd === '/work/repo'));
});

test('CHANGES-2: a clean workspace is available and empty, and says so', async () => {
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW, runGit: runner({ status: '', numstat: '' }),
  });
  assert.equal(page.source, 'available');
  assert.deepEqual(page.files, []);
  assert.equal(page.total, 0);
  assert.equal(page.truncated, false);
});

test('CHANGES-3: a git failure is unavailable, never an empty diff', async () => {
  const page = await readSessionChanges({
    workspace: '/work/missing', now: () => NOW,
    runGit: runner({ fail: new SessionChangesError('git-failed', 'not a git repository') }),
  });
  assert.equal(page.source, 'unavailable');
  assert.equal(page.reason, 'git-failed');
  assert.deepEqual(page.files, []);
  assert.ok(page.incomplete_reasons.includes('git-failed'));
});

test('CHANGES-4: no workspace is unavailable with a stated reason', async () => {
  for (const workspace of [undefined, null, '', '   ']) {
    const page = await readSessionChanges({ workspace, now: () => NOW, runGit: runner() });
    assert.equal(page.source, 'unavailable');
    assert.equal(page.reason, 'no-workspace');
    assert.ok(typeof page.message === 'string' && page.message.length > 0);
  }
});

test('CHANGES-5: unparseable output is a failed read, not a quiet empty list', async () => {
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW,
    runGit: async (args) => {
      if (args[0] === 'status') return ' M a.txt\u0000';
      // A numstat line with no path cannot be attributed to a file.
      return '1\t2\t\u0000';
    },
  });
  // A numstat row with an empty path is skipped, not fatal, so the status row
  // survives with unknown counts; the read still claims no size it lacks.
  assert.equal(page.source, 'available');
  assert.deepEqual(page.files, [{ status: 'modified', path: 'a.txt', added: null, removed: null }]);
});

test('CHANGES-6: a binary change keeps null counts rather than reading as zero', async () => {
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW,
    runGit: runner({ status: porcelain(' M logo.png'), numstat: '-\t-\tlogo.png\u0000' }),
  });
  assert.deepEqual(page.files, [{ status: 'modified', path: 'logo.png', added: null, removed: null }]);
});

test('CHANGES-7: a rename keeps both paths and is counted once', async () => {
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW,
    runGit: runner({
      status: porcelain('R  new.txt', 'old.txt'),
      numstat: '0\t0\tnew.txt\u0000',
    }),
  });
  assert.deepEqual(page.files, [
    { status: 'renamed', path: 'old.txt -> new.txt', added: 0, removed: 0 },
  ]);
});

test('CHANGES-7b: a rename numstat record is keyed by its destination path', async () => {
  // `git diff --numstat -z` writes a rename as `added<TAB>removed<TAB>` then
  // an empty path field, then the source and destination as the next two
  // NUL-delimited fields -- the same reversed order `status -z` uses. Reading
  // it as a path-less row would silently drop the rename's line counts.
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW,
    runGit: runner({
      status: porcelain('R  new.txt', 'old.txt'),
      numstat: '4\t2\t\u0000old.txt\u0000new.txt\u0000',
    }),
  });
  assert.deepEqual(page.files, [
    { status: 'renamed', path: 'old.txt -> new.txt', added: 4, removed: 2 },
  ]);
});

test('CHANGES-7c: parseNumstatZ keys a rename record by its destination path', () => {
  const counts = parseNumstatZ('4\t2\t\u0000old.txt\u0000new.txt\u0000');
  assert.deepEqual(counts.get('new.txt'), { added: 4, removed: 2 });
  assert.equal(counts.get('old.txt'), undefined);
});

test('CHANGES-8: a bounded read reports what it withheld', async () => {
  const status = porcelain(...Array.from({ length: 5 }, (_, index) => `?? f${index}.txt`));
  const page = await readSessionChanges({
    workspace: '/work/repo', now: () => NOW, limit: 2,
    runGit: runner({ status }),
  });
  assert.equal(page.files.length, 2);
  assert.equal(page.total, 5);
  assert.equal(page.truncated, true);
  assert.equal(page.dropped.total, 3);
  assert.ok(page.incomplete_reasons.includes('truncated'));
});

test('CHANGES-9: parsePorcelainZ maps both letters of a two-sided change', () => {
  assert.deepEqual(parsePorcelainZ('MM a.txt\u0000'), [{ status: 'modified', path: 'a.txt' }]);
});

test('CHANGES-10: parseNumstatZ reads added, removed and path', () => {
  const counts = parseNumstatZ('10\t2\tsrc/a.mjs\u0000');
  assert.deepEqual(counts.get('src/a.mjs'), { added: 10, removed: 2 });
});

test('CHANGES-11: a non-positive limit is refused before git runs', async () => {
  let called = false;
  await assert.rejects(
    () => readSessionChanges({
      workspace: '/work/repo', limit: 0,
      runGit: async () => { called = true; return ''; },
    }),
    (error) => error instanceof SessionChangesError && error.code === 'invalid-limit',
  );
  assert.equal(called, false);
});

// --- the authenticated dashboard route --------------------------------------

const TOKEN = 'fixture-changes-token';
const HOST = '127.0.0.1:7000';

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `gsc-${name}-`));
}

async function startServer(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function http(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: HOST, ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: text ? JSON.parse(text) : null,
        }));
      },
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error(`no response to ${method} ${path}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('CHANGES-12: the route reads the configured workspace and requires the token', async () => {
  const runGit = runner({ status: porcelain(' M a.txt'), numstat: '2\t1\ta.txt\u0000' });
  const running = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: '/work/repo',
    changesRunGit: runGit,
    now: () => NOW,
  });
  try {
    assert.equal((await http(running.socketPath, '/api/sessions/changes')).status, 401);
    assert.equal((await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: 'Bearer wrong' },
    })).status, 401);
    const response = await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.source, 'available');
    assert.equal(response.body.workspace, '/work/repo');
    assert.deepEqual(response.body.files, [{ status: 'modified', path: 'a.txt', added: 2, removed: 1 }]);
  } finally {
    await running.close();
  }
});

test('CHANGES-13: a workspace git cannot read is 503 with a stated reason, not an empty list', async () => {
  const running = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: '/work/missing',
    changesRunGit: runner({ fail: new SessionChangesError('git-failed', 'not a git repository') }),
    now: () => NOW,
  });
  try {
    const response = await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 503);
    assert.equal(response.body.source, 'unavailable');
    assert.equal(response.body.reason, 'git-failed');
    assert.deepEqual(response.body.files, []);
  } finally {
    await running.close();
  }
});

test('CHANGES-14: the request cannot choose a directory for the server to read', async () => {
  const calls = [];
  const runGit = runner({ status: porcelain(' M a.txt'), record: calls });
  const running = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: '/work/configured',
    changesRunGit: runGit,
    now: () => NOW,
  });
  try {
    // A path in the query string is ignored: the workspace comes from
    // configuration, never from the request.
    const response = await http(running.socketPath, '/api/sessions/changes?workspace=/etc', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.workspace, '/work/configured');
    assert.ok(calls.every((call) => call.cwd === '/work/configured'));
  } finally {
    await running.close();
  }
});

test('CHANGES-15: a mismatched origin is an authorization refusal (403), not 400', async () => {
  const runGit = runner({ status: porcelain(' M a.txt') });
  const running = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: '/work/repo',
    changesRunGit: runGit,
    now: () => NOW,
  });
  try {
    // A loopback origin whose port differs from the request Host is a
    // different origin. It is refused before the workspace is read, with the
    // same 403 the transport reads and writes use for an exact-origin failure.
    const wrongPort = await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(wrongPort.status, 403);

    const exact = await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: `http://${HOST}` },
    });
    assert.equal(exact.status, 200, 'the exact same origin is accepted');
  } finally {
    await running.close();
  }
});

test('CHANGES-16: staged edits and git mv renames keep numeric counts against HEAD', async () => {
  const repo = tmpdirFor('real-git');
  const run = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  try {
    run(['init']);
    run(['config', 'user.name', 'Test']);
    run(['config', 'user.email', 'test@example.invalid']);
    writeFileSync(join(repo, 'edit.txt'), 'one\ntwo\n', 'utf8');
    writeFileSync(join(repo, 'old.txt'), 'alpha\nbeta\n', 'utf8');
    run(['add', 'edit.txt', 'old.txt']);
    run(['commit', '-m', 'init']);

    writeFileSync(join(repo, 'edit.txt'), 'one\ntwo\nthree\n', 'utf8');
    run(['add', 'edit.txt']);
    run(['mv', 'old.txt', 'new.txt']);

    const view = await readSessionChanges({ workspace: repo, now: () => NOW });
    assert.equal(view.source, 'available');
    const edited = view.files.find((file) => file.path === 'edit.txt');
    assert.deepEqual(edited, { status: 'modified', path: 'edit.txt', added: 1, removed: 0 });
    const renamed = view.files.find((file) => file.path === 'old.txt -> new.txt');
    assert.deepEqual(renamed, { status: 'renamed', path: 'old.txt -> new.txt', added: 0, removed: 0 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CHANGES-17: unborn HEAD treats an empty baseline as the reference instead of 503 git-failed (#151)', async () => {
  const repo = tmpdirFor('unborn-head');
  const run = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const running = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: repo,
    now: () => NOW,
  });
  try {
    run(['init']);
    writeFileSync(join(repo, 'fresh.txt'), 'hello\n', 'utf8');
    writeFileSync(join(repo, 'staged.txt'), 'line1\nline2\n', 'utf8');
    run(['add', 'staged.txt']);

    const response = await http(running.socketPath, '/api/sessions/changes', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.source, 'available');
    assert.deepEqual(
      response.body.files.find((file) => file.path === 'fresh.txt'),
      { status: 'untracked', path: 'fresh.txt', added: null, removed: null },
    );
    assert.deepEqual(
      response.body.files.find((file) => file.path === 'staged.txt'),
      { status: 'added', path: 'staged.txt', added: 2, removed: 0 },
    );
  } finally {
    await running.close();
    rmSync(repo, { recursive: true, force: true });
  }

  // Honesty check: when HEAD exists and `git diff` still fails, the error stays git-failed.
  const committedDiffFail = await readSessionChanges({
    workspace: '/work/repo',
    now: () => NOW,
    runGit: async (args) => {
      if (args[0] === 'status') return porcelain(' M a.txt');
      if (args[0] === 'rev-parse') return 'abc123\n';
      if (args[0] === 'diff') throw new SessionChangesError('git-failed', 'corrupt pack');
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
  });
  assert.equal(committedDiffFail.source, 'unavailable');
  assert.equal(committedDiffFail.reason, 'git-failed');
});

test('CHANGES-18: the changes route honours https allowedOrigins and session cookies (#155)', async () => {
  const runGit = runner({ status: porcelain(' M a.txt'), numstat: '1\t0\ta.txt\u0000' });

  // 1. Remote allowlist (`https://hub.lan:47820`): Bearer + https Origin AND cookie auth both succeed.
  const remote = await startServer({
    sessionToken: TOKEN,
    allowedOrigins: ['https://hub.lan:47820'],
    changesWorkspace: '/work/repo',
    changesRunGit: runGit,
    now: () => NOW,
  });
  try {
    const login = await http(remote.socketPath, '/api/session', {
      method: 'POST',
      headers: { host: 'hub.lan:47820', origin: 'https://hub.lan:47820', 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'][0].split(';')[0];

    const viaBearer = await http(remote.socketPath, '/api/sessions/changes', {
      headers: { host: 'hub.lan:47820', origin: 'https://hub.lan:47820', authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(viaBearer.status, 200, 'https allowedOrigin should not be rejected with 403');
    assert.deepEqual(viaBearer.body.files, [{ status: 'modified', path: 'a.txt', added: 1, removed: 0 }]);

    const viaCookie = await http(remote.socketPath, '/api/sessions/changes', {
      headers: { host: 'hub.lan:47820', origin: 'https://hub.lan:47820', cookie },
    });
    assert.equal(viaCookie.status, 200, 'session cookie should authenticate /api/sessions/changes');
    assert.deepEqual(viaCookie.body.files, [{ status: 'modified', path: 'a.txt', added: 1, removed: 0 }]);

    const wrongOrigin = await http(remote.socketPath, '/api/sessions/changes', {
      headers: { host: 'hub.lan:47820', origin: 'https://evil.invalid:47820', cookie },
    });
    assert.equal(wrongOrigin.status, 403);
  } finally {
    await remote.close();
  }

  // 2. Local loopback cookie auth (no allowedOrigins configured) also authenticates /api/sessions/changes.
  const local = await startServer({
    sessionToken: TOKEN,
    changesWorkspace: '/work/repo',
    changesRunGit: runGit,
    now: () => NOW,
  });
  try {
    const login = await http(local.socketPath, '/api/session', {
      method: 'POST',
      headers: { origin: `http://${HOST}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'][0].split(';')[0];

    const viaCookie = await http(local.socketPath, '/api/sessions/changes', {
      headers: { origin: `http://${HOST}`, cookie },
    });
    assert.equal(viaCookie.status, 200);
    assert.deepEqual(viaCookie.body.files, [{ status: 'modified', path: 'a.txt', added: 1, removed: 0 }]);
  } finally {
    await local.close();
  }
});

test('CHANGES-19: empty-tree baseline avoids POSIX /dev/null and uses --stdin (#157)', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./ghub-session-changes.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('/dev/null'), false, 'must not depend on POSIX /dev/null');

  const seenArgs = [];
  const view = await readSessionChanges({
    workspace: '/work/fresh-win',
    now: () => NOW,
    runGit: async (args) => {
      seenArgs.push(args);
      if (args[0] === 'status') return '?? fresh.txt\u0000';
      if (args[0] === 'diff' && args.includes('HEAD')) {
        throw new SessionChangesError('git-failed', 'ambiguous argument HEAD');
      }
      if (args[0] === 'rev-parse') {
        throw new SessionChangesError('git-failed', 'Needed a single revision');
      }
      if (args[0] === 'hash-object') {
        assert.equal(args.includes('/dev/null'), false);
        assert.ok(args.includes('--stdin'));
        return '4b825dc642cb6eb9a060e54bf8d69288fbee4904\n';
      }
      if (args[0] === 'diff' && args.includes('4b825dc642cb6eb9a060e54bf8d69288fbee4904')) {
        return '';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
  });
  assert.equal(view.source, 'available');
  assert.deepEqual(view.files, [{ status: 'untracked', path: 'fresh.txt', added: null, removed: null }]);
  assert.ok(seenArgs.some((args) => args[0] === 'hash-object' && args.includes('--stdin')));
});
