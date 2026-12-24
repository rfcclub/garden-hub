// Read-only Review provenance over real loopback HTTP with a fake gh runner.
// Run: node --test tools/ghub-dashboard-slice2-review.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDashboardServer } from './ghub-dashboard.mjs';

const REPOSITORY = 'example-org/example-project';
const BEFORE_HEAD = 'a'.repeat(40);
const AFTER_HEAD = 'b'.repeat(40);
const REVIEWED_COMMIT = 'c'.repeat(40);
const BASE_HEAD = 'd'.repeat(40);

async function startServer(options) {
  const server = createDashboardServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () => new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())),
  };
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(3000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.on('error', reject);
    req.end();
  });
}

test('Review HTTP: changed head and review on another commit are explicit', async () => {
  let metadataReads = 0;
  const calls = [];
  const githubRunner = async (args) => {
    assert.ok(Array.isArray(args), 'runner must receive argument arrays');
    calls.push(args);
    const endpoint = args.find((arg) => typeof arg === 'string' && arg.includes('/pulls/42'));
    assert.ok(endpoint, 'only the requested PR is queried');
    if (endpoint.includes('/files')) {
      return { text: JSON.stringify([]), truncated: false };
    }
    if (endpoint.includes('/reviews')) {
      return {
        text: JSON.stringify([{
          user: { login: 'reviewer' }, state: 'APPROVED',
          body: 'Earlier review', commit_id: REVIEWED_COMMIT,
        }]),
        truncated: false,
      };
    }
    if (args.some((arg) => typeof arg === 'string' && arg.includes('application/vnd.github.v3.diff'))) {
      return { text: 'diff --git a/example b/example\n', truncated: false };
    }
    metadataReads += 1;
    return {
      text: JSON.stringify({
        number: 42, title: 'Example change', body: 'Example intent',
        state: 'open', head: { sha: metadataReads === 1 ? BEFORE_HEAD : AFTER_HEAD },
      }),
      truncated: false,
    };
  };
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner,
  });
  try {
    const response = await get(server.port,
      '/api/github/review?repo=' + encodeURIComponent(REPOSITORY) + '&number=42');
    assert.equal(response.status, 200, 'allowed Review request must be served');
    const result = JSON.parse(response.body);
    assert.equal(result.repo, REPOSITORY);
    assert.equal(result.number, 42);
    assert.equal(result.head, BEFORE_HEAD);
    assert.equal(result.reviews[0].commit, REVIEWED_COMMIT);
    assert.equal(result.reviews[0].matchesHead, false);
    assert.equal(result.headChanged, true);
    assert.equal(result.complete, false);
    assert.ok(metadataReads >= 2, 'metadata must be read before and after');
  } finally {
    await server.close();
  }
});

test('Review HTTP: a PR description alone does not establish intent context', async () => {
  const githubRunner = async (args) => {
    assert.ok(Array.isArray(args), 'runner must receive argument arrays');
    const endpoint = args.find((arg) => typeof arg === 'string' && arg.includes('/pulls/42'));
    assert.ok(endpoint, 'only the requested PR is queried');
    if (endpoint.includes('/files') || endpoint.includes('/reviews')) {
      return { text: JSON.stringify([]), truncated: false };
    }
    if (args.some((arg) => typeof arg === 'string' && arg.includes('application/vnd.github.v3.diff'))) {
      return { text: 'diff --git a/example b/example\n', truncated: false };
    }
    return {
      text: JSON.stringify({
        number: 42, title: 'Example change', body: 'This is a PR description.',
        state: 'open', head: { sha: BEFORE_HEAD },
      }),
      truncated: false,
    };
  };
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner,
  });
  try {
    const response = await get(server.port,
      '/api/github/review?repo=' + encodeURIComponent(REPOSITORY) + '&number=42');
    assert.equal(response.status, 200, 'allowed Review request must be served');
    const result = JSON.parse(response.body);
    assert.equal(result.body, 'This is a PR description.');
    assert.equal(result.intent?.status, 'unavailable',
      'an unrelated description is not proven intent context');
    assert.notEqual(result.intent?.text, result.body);
  } finally {
    await server.close();
  }
});

function reviewFixture({ files = [], repository = REPOSITORY, diff = { text: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n' }, reviews = [], title = 'Change', body = 'PR description', state = 'open', headSha = BEFORE_HEAD, baseSha = BASE_HEAD, omitBody = false } = {}) {
  const calls = [];
  let metadataReads = 0;
  const runner = async (args) => {
    calls.push(args);
    const endpoint = args[1];
    if (endpoint.includes('/contents/')) {
      return { text: JSON.stringify({
        type: 'file', path: 'openspec/changes/example/intent.md', encoding: 'base64',
        content: Buffer.from('Intent: keep data accurate.').toString('base64'),
      }) };
    }
    if (endpoint.includes('/files')) return { text: JSON.stringify(files) };
    if (endpoint.includes('/reviews')) return { text: JSON.stringify(reviews) };
    if (args.some(value => typeof value === 'string' && value.includes('application/vnd.github.v3.diff'))) {
      if (diff instanceof Error) throw diff;
      return diff;
    }
    metadataReads++;
    const metadata = { number: 42, title, body, state, head: { sha: headSha, repo: { full_name: repository } }, base: { sha: baseSha } };
    if (omitBody) delete metadata.body;
    return { text: JSON.stringify(metadata) };
  };
  return { calls, runner, metadataReads: () => metadataReads };
}

async function requestReview(server, number = '42', repo = REPOSITORY) {
  return get(server.port, '/api/github/review?repo=' + encodeURIComponent(repo) + '&number=' + encodeURIComponent(number));
}

test('Review rejects invalid numbers and non-allowlisted repos without a GitHub call', async () => {
  const fixture = reviewFixture();
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    assert.equal((await requestReview(server, '0')).status, 400);
    assert.equal((await requestReview(server, '42;bad')).status, 400);
    assert.equal((await requestReview(server, '42', 'other-org/other-project')).status, 403);
    assert.deepEqual(fixture.calls, []);
  } finally { await server.close(); }
});

test('Review binds an unambiguous intent file to the selected same-repo head', async () => {
  const source = 'openspec/changes/example/intent.md';
  const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], reviews: [
    { user: { login: 'reviewer' }, state: 'APPROVED', commit_id: BEFORE_HEAD, body: null, submitted_at: null },
    { user: { login: 'other' }, state: 'COMMENTED', commit_id: null, body: null, submitted_at: null },
  ] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.deepEqual(data.intent, { status: 'available', sourcePath: source, head: BEFORE_HEAD,
      text: 'Intent: keep data accurate.', truncated: false });
    assert.equal(data.reviews[0].matchesHead, true);
    assert.equal(data.reviews[1].matchesHead, null);
    assert.equal(data.headChanged, false);
    assert.equal(data.complete, true);
    assert.equal(fixture.metadataReads(), 2);
    assert.ok(fixture.calls.some(args => args[1] === `repos/${REPOSITORY}/contents/${source}?ref=${BEFORE_HEAD}`));
  } finally { await server.close(); }
});

test('Review refuses ambiguous, unbounded and fork intent sources', async () => {
  const source = { filename: 'openspec/changes/example/intent.md', status: 'modified' };
  const cases = [
    { files: [source, { filename: 'openspec/changes/other/intent.md', status: 'added' }] },
    { files: [source, ...Array.from({ length: 99 }, (_, i) => ({ filename: `other/${i}`, status: 'modified' }))] },
    { files: [source], repository: 'other-org/other-project' },
  ];
  for (const config of cases) {
    const fixture = reviewFixture(config);
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const data = JSON.parse(response.body);
      assert.equal(data.intent.status, 'unavailable');
      assert.equal(data.complete, false);
      assert.equal(fixture.calls.some(args => args[1].includes('/contents/')), false);
    } finally { await server.close(); }
  }
});

test('Review resolves 99 changed files but refuses a full page of 100 without a Link header', async () => {
  const source = { filename: 'openspec/changes/example/intent.md', status: 'modified' };
  for (const [count, expected] of [[99, 'available'], [100, 'unavailable']]) {
    const files = [source, ...Array.from({ length: count - 1 }, (_, i) => ({ filename: `other/${i}`, status: 'modified' }))];
    const fixture = reviewFixture({ files });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).intent.status, expected, `${count} changed files`);
      assert.ok(fixture.calls.some(args => args[1] === `repos/${REPOSITORY}/pulls/42/files?per_page=100`));
      assert.equal(fixture.calls.some(args => args[1].includes('/contents/')), expected === 'available');
    } finally { await server.close(); }
  }
});

test('Review exposes missing or truncated diff as incomplete', async () => {
  for (const diff of [new Error('local diagnostic: secret'), { text: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n', truncated: true }]) {
    const fixture = reviewFixture({ files: [{ filename: 'openspec/changes/example/intent.md', status: 'added' }], diff });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      assert.equal(response.body.includes('local diagnostic: secret'), false);
      const data = JSON.parse(response.body);
      assert.equal(data.complete, false);
      if (diff instanceof Error) assert.equal(data.diffAvailable, false);
      else assert.equal(data.diffTruncated, true);
    } finally { await server.close(); }
  }
});

test('Review marks a capped review list incomplete', async () => {
  const fixture = reviewFixture({ files: [{ filename: 'openspec/changes/example/intent.md', status: 'modified' }],
    reviews: Array.from({ length: 101 }, () => ({ state: 'COMMENTED', commit_id: BEFORE_HEAD })) });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.reviews.length, 100);
    assert.equal(data.reviewsPartial, true);
    assert.equal(data.complete, false);
  } finally { await server.close(); }
});

test('Review marks truncated PR and review text incomplete', async () => {
  const fixture = reviewFixture({ files: [{ filename: 'openspec/changes/example/intent.md', status: 'modified' }],
    title: 't'.repeat(501), body: 'p'.repeat(12001),
    reviews: [{ state: 'COMMENTED', commit_id: BEFORE_HEAD, body: 'r'.repeat(4001) }] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.titleTruncated, true);
    assert.equal(data.bodyTruncated, true);
    assert.equal(data.reviews[0].bodyTruncated, true);
    assert.equal(data.complete, false, 'bounded text must not be claimed complete');
    assert.ok(data.incompleteReasons.includes('pr-title-truncated'));
    assert.ok(data.incompleteReasons.includes('pr-description-truncated'));
    assert.ok(data.incompleteReasons.includes('review-body-truncated'));
  } finally { await server.close(); }
});

test('every Review, diff and intent fetch pins the configured public GitHub host', async () => {
  const fixture = reviewFixture({ files: [{ filename: 'openspec/changes/example/intent.md', status: 'modified' }] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).intent.status, 'available');
    assert.ok(fixture.calls.length >= 5);
    for (const args of fixture.calls) {
      const index = args.indexOf('--hostname');
      assert.notEqual(index, -1, `missing hostname: ${JSON.stringify(args)}`);
      assert.equal(args[index + 1], 'github.com');
    }
  } finally { await server.close(); }
});


test('Review rejects malformed PR metadata without disclosing upstream output', async () => {
  for (const fields of [{ title: 9 }, { state: null }, { state: 'mystery' }]) {
    const fixture = reviewFixture(fields);
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 503, 'malformed essential PR metadata must not be presented as complete');
      assert.doesNotMatch(response.body, /mystery|upstream|secret/i);
    } finally { await server.close(); }
  }
});

test('Review marks malformed review rows incomplete without treating unknown fields as facts', async () => {
  const source = 'openspec/changes/example/intent.md';
  const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], reviews: [{}] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const result = JSON.parse(response.body);
    assert.equal(result.complete, false);
    assert.equal(result.reviewsPartial, true);
    assert.ok(result.incompleteReasons.includes('reviews-partial'));
    assert.deepEqual(result.reviews, []);
  } finally { await server.close(); }
});

test('Review accepts nullable PR body and reviewer identity or commit as unknown', async () => {
  const source = 'openspec/changes/example/intent.md';
  const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], body: null, reviews: [
    { user: null, state: 'COMMENTED', body: null, commit_id: null, submitted_at: null },
  ] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const result = JSON.parse(response.body);
    assert.equal(result.complete, true);
    assert.equal(result.body, '');
    assert.equal(result.reviews[0].author, null);
    assert.equal(result.reviews[0].commit, null);
    assert.equal(result.reviews[0].matchesHead, null);
    assert.equal(result.reviews[0].body, '');
  } finally { await server.close(); }
});

test('Review treats malformed changed-file listings as unavailable intent, not a unique source', async () => {
  const source = { filename: 'openspec/changes/example/intent.md', status: 'modified' };
  const unexpected = [
    { filename: 'openspec/changes/other/intent.md', status: 'unrecognized' },
    { filename: 'openspec/changes/other/intent.md' },
    { filename: null, status: 'modified' },
    null,
    'not-a-row',
  ];
  for (const bad of unexpected) {
    const fixture = reviewFixture({ files: [source, bad] });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.intent.status, 'unavailable');
      assert.equal(result.complete, false);
      assert.ok(result.incompleteReasons.includes('intent-unavailable'));
      assert.equal(fixture.calls.some(args => args[1].includes('/contents/')), false);
    } finally { await server.close(); }
  }
});

test('Review ignores a valid removed intent file when resolving the unique source', async () => {
  const source = { filename: 'openspec/changes/example/intent.md', status: 'modified' };
  const removed = { filename: 'openspec/changes/old/intent.md', status: 'removed' };
  const fixture = reviewFixture({ files: [source, removed] });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const response = await requestReview(server);
    assert.equal(response.status, 200);
    const result = JSON.parse(response.body);
    assert.equal(result.intent.status, 'available');
    assert.equal(result.intent.sourcePath, source.filename);
  } finally { await server.close(); }
});


test('Review does not claim complete context if the PR base changes or cannot be verified', async () => {
  const source = 'openspec/changes/example/intent.md';
  for (const [beforeBase, afterBase, expected] of [
    [BASE_HEAD, 'e'.repeat(40), 'base-changed'],
    [null, BASE_HEAD, 'base-unverified'],
    [BASE_HEAD, null, 'base-unverified'],
  ]) {
    let metadataReads = 0;
    const runner = async args => {
      const endpoint = args[1];
      if (endpoint.includes('/contents/')) return { text: JSON.stringify({ type: 'file', path: source, encoding: 'base64', content: Buffer.from('Intent').toString('base64') }) };
      if (endpoint.includes('/files')) return { text: JSON.stringify([{ filename: source, status: 'modified' }]) };
      if (endpoint.includes('/reviews')) return { text: '[]' };
      if (args.some(value => typeof value === 'string' && value.includes('application/vnd.github.v3.diff'))) return { text: 'diff --git a/a b/a\n' };
      metadataReads++;
      const base = metadataReads === 1 ? beforeBase : afterBase;
      return { text: JSON.stringify({ number: 42, title: 'Change', body: null, state: 'open',
        head: { sha: BEFORE_HEAD, repo: { full_name: REPOSITORY } }, base: base ? { sha: base } : null }) };
    };
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.base, beforeBase);
      assert.equal(result.baseChanged, expected === 'base-changed' ? true : null);
      assert.equal(result.complete, false);
      assert.ok(result.incompleteReasons.includes(expected));
      assert.equal(result.intent.status, 'unavailable');
    } finally { await server.close(); }
  }
});

test('Review refuses empty or non-diff stdout instead of claiming complete diff', async () => {
  const source = 'openspec/changes/example/intent.md';
  for (const output of ['', '{"message":"unexpected metadata"}', '<html>wrong response</html>']) {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], diff: { text: output } });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.diffAvailable, false);
      assert.equal(result.complete, false);
      assert.ok(result.incompleteReasons.includes('diff-unavailable'));
      assert.equal(result.diff, '');
    } finally { await server.close(); }
  }
});


test('Review accepts SHA strings only, never coercible arrays', async (t) => {
  const source = 'openspec/changes/example/intent.md';
  for (const [label, fixtureOptions, expectedStatus, reason] of [
    ['head', { headSha: [BEFORE_HEAD] }, 503, null],
    ['base', { baseSha: [BASE_HEAD] }, 200, 'base-unverified'],
    ['review commit', { reviews: [{ state: 'APPROVED', user: null, body: null, submitted_at: null, commit_id: [BEFORE_HEAD] }] }, 200, 'reviews-partial'],
  ]) {
    await t.test(label, async () => {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], ...fixtureOptions });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, expectedStatus);
      if (reason) {
        const result = JSON.parse(response.body);
        assert.equal(result.complete, false);
        assert.ok(result.incompleteReasons.includes(reason));
        assert.ok(result.reviews.every(review => review.commit === null || typeof review.commit === 'string'));
      }
    } finally { await server.close(); }
    });
  }
});

test('Review reports absent metadata as incomplete, but explicit null remains a valid unknown', async (t) => {
  const source = 'openspec/changes/example/intent.md';
  for (const [label, fixtureOptions, reason] of [
    ['PR body absent', { omitBody: true }, 'pr-description-unavailable'],
    ...['user', 'body', 'submitted_at', 'commit_id'].map(key => {
      const row = { state: 'APPROVED', user: null, body: null, submitted_at: null, commit_id: null };
      delete row[key];
      return ['review ' + key + ' absent', { reviews: [row] }, 'reviews-partial'];
    }),
  ]) {
    await t.test(label, async () => {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], ...fixtureOptions });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.complete, false);
      assert.ok(result.incompleteReasons.includes(reason));
    } finally { await server.close(); }
    });
  }
});

test('Review does not claim complete for diff header without change structure', async () => {
  const source = 'openspec/changes/example/intent.md';
  for (const text of ['diff --git ', 'diff --git a/a b/a\n']) {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], diff: { text } });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.complete, false);
      assert.ok(result.incompleteReasons.includes('diff-unavailable'));
    } finally { await server.close(); }
  }
});

test('Review accepts recognizable patch, rename, mode and binary diff structures', async () => {
  const source = 'openspec/changes/example/intent.md';
  const samples = [
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n',
    'diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n',
    'diff --git a/a b/a\nold mode 100644\nnew mode 100755\n',
    'diff --git a/a b/a\nBinary files a/a and b/a differ\n',
    'diff --git a/a b/a\nGIT binary patch\nliteral 2\nKcmZQz0000\n',
  ];
  for (const text of samples) {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], diff: { text }, body: null });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const result = JSON.parse(response.body);
      assert.equal(result.diffAvailable, true);
      assert.equal(result.complete, true);
    } finally { await server.close(); }
  }
});

test('Review accepts actual Git patches for empty files and content starting with pluses', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-diff-fixture-'));
  const env = { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: dir, env, encoding: 'utf8' });
  const commit = (...args) => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', ...args);
  const source = 'openspec/changes/example/intent.md';
  async function expectComplete(text) {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], diff: { text } });
    const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
    try {
      const result = JSON.parse((await requestReview(server)).body);
      assert.equal(result.diffAvailable, true);
      assert.equal(result.complete, true);
    } finally { await server.close(); }
  }
  try {
    git('init', '-q');
    commit('--allow-empty', '-m', 'base');
    await t.test('new empty file', async () => {
      writeFileSync(join(dir, '.gitkeep'), '');
      git('add', '.gitkeep');
      const text = git('diff', '--cached', '--no-ext-diff', '--no-color');
      assert.match(text, /new file mode/);
      assert.doesNotMatch(text, /^@@/m);
      await expectComplete(text);
    });
    commit('-m', 'empty file');
    await t.test('deleted empty file', async () => {
      git('rm', '-q', '.gitkeep');
      const text = git('diff', '--cached', '--no-ext-diff', '--no-color');
      assert.match(text, /deleted file mode/);
      assert.doesNotMatch(text, /^@@/m);
      await expectComplete(text);
    });
    commit('-m', 'remove empty file');
    writeFileSync(join(dir, 'counter.cc'), 'int counter;\n');
    git('add', 'counter.cc');
    commit('-m', 'counter');
    await t.test('added code begins with two pluses', async () => {
      writeFileSync(join(dir, 'counter.cc'), 'int counter;\n++counter;\n');
      const text = git('diff', '--no-ext-diff', '--no-color');
      assert.match(text, /^\+\+\+counter;$/m);
      await expectComplete(text);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Review does not recognize a bare file-mode header without an empty-blob index', async () => {
  const source = 'openspec/changes/example/intent.md';
  const text = 'diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69dead\n';
  const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }], diff: { text } });
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: fixture.runner });
  try {
    const result = JSON.parse((await requestReview(server)).body);
    assert.equal(result.diffAvailable, false);
    assert.equal(result.complete, false);
  } finally { await server.close(); }
});

test('STANDALONE-240-2 custom intent path and disabled lookup preserve review context', async () => {
  const source = 'design/example/intent.md';
  for (const intentPath of ['design/{change}/intent.md', null]) {
    const fixture = reviewFixture({ files: [{ filename: source, status: 'modified' }] });
    const runner = async args => {
      const result = await fixture.runner(args);
      if (args[1].includes('/contents/')) {
        const body = JSON.parse(result.text);
        return { text: JSON.stringify({ ...body, path: source }) };
      }
      return result;
    };
    const server = await startServer({ config: { repositories: [REPOSITORY], intentPath }, githubRunner: runner });
    try {
      const response = await requestReview(server);
      assert.equal(response.status, 200);
      const data = JSON.parse(response.body);
      assert.equal(data.intent.status, intentPath === null ? 'disabled' : 'available');
      assert.equal(fixture.calls.some(args => args[1].includes('/files')), intentPath !== null);
      if (intentPath !== null) assert.equal(data.intent.sourcePath, source);
    } finally { await server.close(); }
  }
  for (const intentPath of ['../intent.md', '/intent.md', 'design/{change}/{change}.md', 'design/a?b.md']) {
    assert.throws(() => createDashboardServer({ config: { intentPath } }), /intentPath/);
  }
});

test('STANDALONE-240-5 disabled intent stays disabled when the PR base is unknown', async () => {
  const fixture = reviewFixture({ baseSha: null });
  const server = await startServer({ config: { repositories: [REPOSITORY], intentPath: null }, githubRunner: fixture.runner });
  try {
    const data = JSON.parse((await requestReview(server)).body);
    assert.equal(data.intent.status, 'disabled');
    assert.ok(data.incompleteReasons.includes('base-unverified'));
    assert.ok(!data.incompleteReasons.includes('intent-unavailable'));
    assert.equal(fixture.calls.some(args => args[1].includes('/files')), false);
  } finally { await server.close(); }
});
