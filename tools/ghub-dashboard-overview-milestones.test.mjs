import test from 'node:test';
import assert from 'node:assert/strict';
import { createDashboardServer } from './ghub-dashboard.mjs';

const repository = 'fixture-org/fixture-project';
const endpoint = `repos/${repository}/milestones?state=all&per_page=100`;

async function withServer(runner, fn) {
  const server = createDashboardServer({ config: { repositories: [repository] }, githubRunner: runner });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('OVERVIEW-MILESTONE-1: selected repository yields bounded counts and honest zero progress', async () => {
  const calls = [];
  const runner = async args => {
    calls.push(args);
    return { text: JSON.stringify([
      { number: 3, title: 'Working milestone', state: 'open', open_issues: 3, closed_issues: 1 },
      { number: 4, title: '<img src=x onerror=alert(1)>', state: 'open', open_issues: 0, closed_issues: 0 },
    ]) };
  };
  await withServer(runner, async base => {
    const response = await fetch(`${base}/api/github/milestones?repo=${encodeURIComponent(repository.toUpperCase())}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.repo, repository);
    assert.equal(body.partial, false);
    assert.ok(Number.isFinite(Date.parse(body.fetchedAt)));
    assert.deepEqual(body.milestones.map(item => [item.number, item.open, item.closed, item.progress]),
      [[3, 3, 1, 0.25], [4, 0, 0, null]]);
    assert.equal(body.milestones[1].title, '<img src=x onerror=alert(1)>');
    assert.deepEqual(calls.map(args => args[1]), [endpoint]);
  });
});

test('OVERVIEW-MILESTONE-2: scope errors never invoke the GitHub reader', async () => {
  const calls = [];
  await withServer(async args => { calls.push(args); return { text: '[]' }; }, async base => {
    assert.equal((await fetch(`${base}/api/github/milestones?repo=${encodeURIComponent('outside/repo')}`)).status, 403);
    assert.equal((await fetch(`${base}/api/github/milestones?repo=bad`)).status, 400);
    assert.equal((await fetch(`${base}/api/github/milestones?repo=${repository}&repo=${repository}`)).status, 400);
    assert.deepEqual(calls, []);
  });
});

test('OVERVIEW-MILESTONE-3: Link or a full page is incomplete even without another fetch', async () => {
  const row = i => ({ number: i + 1, title: `Milestone ${i}`, state: 'open', open_issues: 0, closed_issues: 1 });
  for (const value of [{ rows: [row(0)], linkPresent: true }, { rows: Array.from({ length: 100 }, (_, i) => row(i)) }]) {
    const calls = [];
    await withServer(async args => { calls.push(args); return { text: JSON.stringify(value.rows), linkPresent: value.linkPresent }; }, async base => {
      const response = await fetch(`${base}/api/github/milestones?repo=${repository}`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).partial, true);
      assert.equal(calls.length, 1);
    });
  }
});

test('OVERVIEW-MILESTONE-4: malformed or inaccessible data is unavailable without private diagnostics', async () => {
  for (const runner of [
    async () => { throw new Error('private diagnostic'); },
    async () => ({ text: JSON.stringify([{ number: 1, title: 'x', state: 'open', open_issues: -1, closed_issues: 0 }]) }),
    async () => ({ text: '{not json' }),
  ]) {
    await withServer(runner, async base => {
      const response = await fetch(`${base}/api/github/milestones?repo=${repository}`);
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /private diagnostic|not json/);
    });
  }
});
