// Real HTTP boundary tests for the isolated slice 2 port.
// Run: node --test tools/ghub-dashboard-slice2-boundaries.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDashboardServer } from './ghub-dashboard.mjs';

const REPOSITORY = 'example-org/example-project';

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

function send(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(3000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.on('error', reject);
    req.end();
  });
}

function setup(repositories) {
  const calls = [];
  const githubRunner = async (args) => {
    calls.push(args);
    throw new Error('The fixture GitHub runner must not be called');
  };
  return {
    calls,
    server: startServer({ config: { repositories }, githubRunner }),
  };
}

test('event pagination keeps its place when a record is appended to the same file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-page-events-'));
  const path = join(dir, 'events-2026-10.jsonl');
  const line = agent => JSON.stringify({
    event_id: randomUUID(), ts: '2026-10-13T12:00:00.000Z',
    type: 'TASK_CLAIMED', agent_id: agent, payload: {},
  }) + '\n';
  writeFileSync(path, ['first', 'second', 'third'].map(line).join(''));
  const server = await startServer({
    eventsDir: dir,
    config: { agents: ['first', 'second', 'third', 'new'], eventTypes: ['TASK_CLAIMED'] },
  });
  try {
    const page = async cursor => {
      const query = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1';
      const response = await send(server.port, '/api/events' + query);
      assert.equal(response.status, 200);
      return JSON.parse(response.body);
    };
    const before = await page();
    assert.deepEqual(before.events.map(event => event.agent), ['third']);
    assert.ok(before.next);
    appendFileSync(path, line('new'));
    const second = await page(before.next);
    assert.deepEqual(second.events.map(event => event.agent), ['second']);
    assert.ok(second.next);
    const third = await page(second.next);
    assert.deepEqual(third.events.map(event => event.agent), ['first']);
    const fresh = await page();
    assert.deepEqual(fresh.events.map(event => event.agent), ['new']);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHub routes retain Host, Origin and GET-only checks before the runner', async () => {
  const fixture = setup([REPOSITORY]);
  const server = await fixture.server;
  try {
    const path = '/api/github/project?repo=' + encodeURIComponent(REPOSITORY);
    const badHost = await send(server.port, path, { headers: { host: 'outside.invalid' } });
    const badOrigin = await send(server.port, path, {
      headers: { origin: 'http://outside.invalid' },
    });
    const post = await send(server.port, path, { method: 'POST' });
    assert.equal(badHost.status, 403);
    assert.equal(badOrigin.status, 403);
    assert.equal(post.status, 405);
    assert.deepEqual(fixture.calls, []);
  } finally {
    await server.close();
  }
});

test('existing and GitHub routes preserve the same restrictive security headers', async () => {
  const runner = async args => {
    const endpoint = args[1];
    if (args.some(arg => arg.includes('application/vnd.github.v3.diff'))) {
      return { text: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n' };
    }
    if (endpoint.includes('/pulls/') && !endpoint.includes('/reviews') && !endpoint.includes('/files')) {
      return { text: JSON.stringify({ number: 42, title: 'Change', state: 'open', body: null,
        head: { sha: 'a'.repeat(40), repo: { full_name: REPOSITORY } }, base: { sha: 'b'.repeat(40) } }) };
    }
    return { text: '[]' };
  };
  const server = await startServer({ config: { repositories: [REPOSITORY] }, githubRunner: runner });
  try {
    const paths = ['/api/works', '/api/events', '/api/github/repos',
      '/api/github/project?repo=' + encodeURIComponent(REPOSITORY),
      '/api/github/review?repo=' + encodeURIComponent(REPOSITORY) + '&number=42'];
    const responses = await Promise.all(paths.map(path => send(server.port, path)));
    assert.ok(responses.every(response => response.status === 200));
    const fields = ['cache-control', 'x-content-type-options', 'referrer-policy', 'content-security-policy'];
    for (const field of fields) {
      assert.ok(responses[0].headers[field], `${field} is present`);
      for (const response of responses.slice(1)) assert.equal(response.headers[field], responses[0].headers[field]);
    }
    assert.equal(responses[0].headers['cache-control'], 'no-store');
    assert.equal(responses[0].headers['x-content-type-options'], 'nosniff');
    assert.match(responses[0].headers['content-security-policy'], /default-src 'none'/);
  } finally { await server.close(); }
});

test('Project rejects a well-formed repository outside configured scope before running gh', async () => {
  const fixture = setup([REPOSITORY]);
  const server = await fixture.server;
  try {
    const response = await send(server.port,
      '/api/github/project?repo=' + encodeURIComponent('other-org/other-project'));
    assert.deepEqual(fixture.calls, [], 'out-of-scope input must not reach the runner');
    assert.match(String(response.status), /^(400|403)$/,
      'non-allowlisted repository must be refused by the route');
  } finally {
    await server.close();
  }
});

test('Project rejects a malformed repository before running gh', async () => {
  const fixture = setup([REPOSITORY]);
  const server = await fixture.server;
  try {
    const response = await send(server.port,
      '/api/github/project?repo=' + encodeURIComponent(REPOSITORY + ';not-a-repository'));
    assert.deepEqual(fixture.calls, [], 'malformed input must not reach the runner');
    assert.match(String(response.status), /^(400|403)$/,
      'malformed repository must be refused by the route');
  } finally {
    await server.close();
  }
});

test('empty GitHub scope does not stop current dashboard or invoke the runner', async () => {
  const fixture = setup([]);
  const server = await fixture.server;
  try {
    const works = await send(server.port, '/api/works');
    assert.equal(works.status, 200, 'current dashboard must still run');
    const scope = await send(server.port, '/api/github/repos');
    assert.deepEqual(fixture.calls, [], 'empty scope must not reach the runner');
    assert.match(String(scope.status), /^(200|503)$/,
      'scope must be explicitly empty or unavailable');
    if (scope.status === 200) {
      assert.deepEqual(JSON.parse(scope.body).repositories, []);
    }
  } finally {
    await server.close();
  }
});

test('Project limits rows and discloses incomplete results', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    number: index + 1, title: `Issue ${index + 1}`, state: 'open',
  }));
  const calls = [];
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async (args) => { calls.push(args); return { text: JSON.stringify(rows) }; },
  });
  try {
    const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY));
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.issues.length, 100);
    assert.equal(data.partial, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['api', `repos/${REPOSITORY}/issues?state=open&per_page=100`, '--hostname', 'github.com']);
  } finally {
    await server.close();
  }
});

test('Project fails closed on oversized GitHub JSON, including with a test runner', async () => {
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async () => ({ text: JSON.stringify([{ number: 1, title: 'x'.repeat(1024 * 1024), state: 'open' }]) }),
  });
  try {
    const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY));
    assert.equal(response.status, 503);
    assert.ok(response.body.length < 1024);
  } finally {
    await server.close();
  }
});

test('Project does not expose runner error text or local paths', async () => {
  const sensitive = 'sample-secret /private/example/path';
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async () => { throw new Error(sensitive); },
  });
  try {
    const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY));
    assert.equal(response.status, 503);
    assert.ok(!response.body.includes('sample-secret'));
    assert.ok(!response.body.includes('/private/example/path'));
  } finally {
    await server.close();
  }
});

test('Project bounds concurrent runner calls and refuses excess without dispatch', async () => {
  const calls = [];
  const complete = [];
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async (args) => {
      calls.push(args);
      return await new Promise((resolve) => complete.push(resolve));
    },
  });
  const path = '/api/github/project?repo=' + encodeURIComponent(REPOSITORY);
  const active = Array.from({ length: 4 }, () => send(server.port, path));
  try {
    const deadline = Date.now() + 2000;
    while (calls.length < 4 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 4, 'four requests must enter the fake runner');
    const refused = await send(server.port, path);
    assert.equal(refused.status, 503);
    assert.equal(calls.length, 4, 'saturated request must not call the runner');
  } finally {
    for (const resolve of complete) resolve({ text: '[]' });
    await Promise.allSettled(active);
    await server.close();
  }
});

test('Project reads a valid configured repository whose name starts with a dot', async () => {
  const repository = 'example-org/.github';
  const calls = [];
  const server = await startServer({
    config: { repositories: [repository] },
    githubRunner: async (args) => { calls.push(args); return { text: '[]' }; },
  });
  try {
    const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(repository));
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).repo, repository);
    assert.deepEqual(calls, [['api', `repos/${repository}/issues?state=open&per_page=100`, '--hostname', 'github.com']]);
  } finally {
    await server.close();
  }
});

test('Project never dispatches dot-segment repository paths or duplicate parameters', async () => {
  const fixture = setup(['example-org/..', REPOSITORY]);
  const server = await fixture.server;
  try {
    const dot = await send(server.port, '/api/github/project?repo=' + encodeURIComponent('example-org/..'));
    const duplicate = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY) + '&repo=' + encodeURIComponent(REPOSITORY));
    assert.equal(dot.status, 400);
    assert.equal(duplicate.status, 400);
    assert.deepEqual(fixture.calls, []);
  } finally {
    await server.close();
  }
});

test('Project discloses partial results when a title is truncated', async () => {
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async () => ({ text: JSON.stringify([{ number: 1, title: 'x'.repeat(501), state: 'open' }]) }),
  });
  try {
    const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY));
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.issues[0].titleTruncated, true);
    assert.equal(data.partial, true);
  } finally { await server.close(); }
});

test('Project reports malformed required fields unavailable instead of returning misleading rows', async () => {
  const malformed = [
    { number: 1, title: 4, state: 'open' },
    { number: 1, title: 'Valid', state: null },
    { number: 1, title: 'Valid', state: 'unknown-state' },
    { number: 1, title: 'Valid', state: 'open', pull_request: 'not-an-object' },
    { number: 1, title: 'Valid', state: 'open', pull_request: [] },
    { number: 1, title: 'Valid', state: 'open', pull_request: null },
    { number: 0, title: 'Valid', state: 'open' },
  ];
  let next = 0;
  const server = await startServer({
    config: { repositories: [REPOSITORY] },
    githubRunner: async () => ({ text: JSON.stringify([malformed[next++]]) }),
  });
  try {
    for (const row of malformed) {
      const response = await send(server.port, '/api/github/project?repo=' + encodeURIComponent(REPOSITORY));
      assert.equal(response.status, 503, `malformed row must be unavailable: ${JSON.stringify(row)}`);
      assert.deepEqual(JSON.parse(response.body), { error: 'GitHub data unavailable' });
    }
  } finally { await server.close(); }
});
