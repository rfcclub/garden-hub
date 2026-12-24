// Garden Hub slice 2 port: HTTP contract tests against the current server.
// Run: node --test tools/ghub-dashboard-slice2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createDashboardServer } from './ghub-dashboard.mjs';

const ALLOWED_REPOSITORY = 'example-org/example-project';

async function startServer(options) {
  const server = createDashboardServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    close: () => new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())),
  };
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET' },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.setTimeout(3000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.on('error', reject);
    req.end();
  });
}

test('HTTP fixture: existing works endpoint is reachable and retains security headers', async () => {
  const server = await startServer({ config: { repositories: [ALLOWED_REPOSITORY] } });
  try {
    const response = await get(server.port, '/api/works');
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).source, 'unavailable');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
  } finally {
    await server.close();
  }
});

test('Project HTTP: an allowed repo returns real projected issues and pull requests', async () => {
  const calls = [];
  const githubRunner = async (args) => {
    calls.push(args);
    return {
      text: JSON.stringify([
        { number: 12, title: 'First issue', state: 'open', labels: [{ name: 'orca:intent' }] },
        { number: 13, title: 'First pull request', state: 'open', pull_request: {} },
      ]),
      truncated: false,
    };
  };
  const server = await startServer({
    config: { repositories: [ALLOWED_REPOSITORY] },
    githubRunner,
  });
  try {
    const response = await get(
      server.port,
      '/api/github/project?repo=' + encodeURIComponent(ALLOWED_REPOSITORY),
    );
    assert.equal(response.status, 200, 'allowed Project request must be served');
    const result = JSON.parse(response.body);
    assert.equal(result.repo, ALLOWED_REPOSITORY);
    assert.ok(Number.isFinite(Date.parse(result.fetchedAt)), 'refresh time must be parseable');
    assert.deepEqual(result.issues.map(({ number, title }) => ({ number, title })),
      [{ number: 12, title: 'First issue' }]);
    assert.deepEqual(result.pullRequests.map(({ number, title }) => ({ number, title })),
      [{ number: 13, title: 'First pull request' }]);
    assert.equal(result.issues[0].intentApprovalRequested, true);
    assert.equal(calls.length, 1);
    assert.ok(Array.isArray(calls[0]), 'GitHub runner receives an argument array');
  } finally {
    await server.close();
  }
});

test('STANDALONE-240-1 custom and disabled approval labels preserve GitHub project data', async () => {
  const githubRunner = async () => ({ text: JSON.stringify([
    { number: 1, title: 'Custom', state: 'open', labels: [{ name: 'pending' }] },
    { number: 2, title: 'Approved', state: 'open', labels: [{ name: 'pending' }, { name: 'accepted' }] },
    { number: 3, title: 'Default', state: 'open', labels: [{ name: 'orca:intent' }] },
    { number: 4, title: 'PR', state: 'open', pull_request: {} },
  ]) });
  for (const [approvalLabels, expected] of [[{ requested: 'pending', approved: 'accepted' }, [true, false, false]], [null, [null, null, null]]]) {
    const server = await startServer({ config: { repositories: [ALLOWED_REPOSITORY], approvalLabels }, githubRunner });
    try {
      const scope = JSON.parse((await get(server.port, '/api/github/repos')).body);
      assert.equal(scope.integrations.approvals, approvalLabels !== null);
      assert.equal(scope.integrations.lanes, false);
      const result = JSON.parse((await get(server.port, '/api/github/project?repo=' + encodeURIComponent(ALLOWED_REPOSITORY))).body);
      assert.deepEqual(result.issues.map(issue => issue.intentApprovalRequested), expected);
      assert.equal(result.pullRequests.length, 1);
    } finally { await server.close(); }
  }
});
