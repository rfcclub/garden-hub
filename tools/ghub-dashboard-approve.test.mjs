import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createDashboardServer, normalizeConfig } from './ghub-dashboard.mjs';
import { createGithubReader } from './ghub-dashboard-github.mjs';
import { createGithubApprover } from './ghub-github-approve.mjs';
import { mayApprove } from './ghub-approve-rules.ts';

const repo = 'example/project';
const labels = { requested: 'orca:intent', approved: 'orca:approved', also: ['bug', 'enhancement'], skip: ['orca:backlog'] };
const stamp = '2026-01-02T03:04:05Z';
const issue = (extra = {}, names = ['bug']) => ({ number: 7, state: 'open', updated_at: stamp, labels: names.map(name => ({ name })), ...extra });

function github(current) {
  const calls = [];
  const request = async ({ method, path, body }) => {
    calls.push({ method, path, body });
    if (method === 'GET') return { status: 200, text: JSON.stringify(current) };
    return { status: 200, text: JSON.stringify(body.labels.map(name => ({ name }))) };
  };
  return { calls, request, writes: () => calls.filter(call => call.method !== 'GET') };
}

async function serve(t, fake, config = { approveFromDashboard: true }) {
  const server = createDashboardServer({
    config: { repositories: [repo], approvalLabels: labels, ...config },
    sessionToken: 'test-token', approveRequest: fake.request,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (body = { repo, number: 7, updatedAt: stamp }, headers = {}) => fetch(origin + '/api/github/approve', {
    method: 'POST',
    headers: { origin, authorization: 'Bearer test-token', 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { origin, post };
}

test('APPROVE-1 the server writes exactly when the proven rule allows, on every combination', async () => {
  for (let bits = 0; bits < 64; bits++) {
    const [open, pullRequest, approved, parked, requested, unchanged] = [0, 1, 2, 3, 4, 5].map(i => (bits >> i) & 1);
    const names = [requested && 'bug', approved && 'Orca:Approved', parked && 'Orca:Backlog'].filter(Boolean);
    const fake = github(issue({
      state: open ? 'open' : 'closed', updated_at: unchanged ? stamp : '2026-01-03T00:00:00Z',
      ...(pullRequest ? { pull_request: {} } : {}),
    }, names));
    const approver = createGithubApprover({ repositories: [repo], labels, request: fake.request });
    const answer = await approver.approve(repo, 7, stamp);
    const allowed = mayApprove(open, pullRequest, approved, parked, requested, unchanged) === 1;
    assert.equal(answer.status, allowed ? 'approved' : 'refused', String(bits));
    assert.equal(fake.writes().length, allowed ? 1 : 0, String(bits));
  }
});

test('APPROVE-2 an eligible issue gets exactly the approval label', async t => {
  const fake = github(issue());
  const { post } = await serve(t, fake);
  const response = await post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'approved' });
  assert.deepEqual(fake.writes(), [{ method: 'POST', path: '/repos/example/project/issues/7/labels', body: { labels: ['orca:approved'] } }]);
});

test('APPROVE-3 closed, pull request, approved, parked, unrequested and changed issues are not written', async t => {
  const cases = [
    ['closed', issue({ state: 'closed' })],
    ['pull-request', issue({ pull_request: {} })],
    ['already-approved', issue({}, ['bug', 'orca:approved'])],
    ['parked', issue({}, ['bug', 'orca:backlog'])],
    ['not-requested', issue({}, ['question'])],
    ['changed', issue({ updated_at: '2026-01-03T00:00:00Z' })],
  ];
  for (const [reason, current] of cases) {
    const fake = github(current);
    const { post } = await serve(t, fake);
    const response = await post();
    assert.equal(response.status, 409, reason);
    assert.deepEqual(await response.json(), { status: 'refused', reason });
    assert.deepEqual(fake.writes(), [], reason);
  }
});

test('APPROVE-4 other origins, missing credentials and malformed requests never reach GitHub', async t => {
  const fake = github(issue());
  const { post, origin } = await serve(t, fake);
  assert.equal((await post(undefined, { origin: 'http://other.example' })).status, 403);
  assert.equal((await fetch(origin + '/api/github/approve', { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post(undefined, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await post(undefined, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post({ repo: 'example/other', number: 7, updatedAt: stamp })).status, 403);
  assert.equal((await post({ repo, number: 7, updatedAt: stamp, label: 'x' })).status, 400);
  assert.equal((await post({ repo, number: '7', updatedAt: stamp })).status, 400);
  assert.equal((await post('not json')).status, 400);
  assert.deepEqual(fake.calls, []);
});

test('APPROVE-5 the route and the button are off unless configured', async t => {
  assert.equal(normalizeConfig({}).approveFromDashboard, false);
  assert.throws(() => normalizeConfig({ approveFromDashboard: 'yes' }));
  const fake = github(issue());
  const { post, origin } = await serve(t, fake, { approveFromDashboard: false });
  assert.equal((await post()).status, 405);
  const scope = await fetch(origin + '/api/github/repos').then(response => response.json());
  assert.equal(scope.integrations.approve, undefined);
  assert.deepEqual(fake.calls, []);
});

test('APPROVE-6 the list includes the extra labels and leaves parked and approved issues out', async () => {
  const rows = [['bug'], ['enhancement'], ['orca:intent'], ['bug', 'Orca:Backlog'], ['bug', 'Orca:Approved'], ['question']]
    .map((names, index) => ({ number: index + 1, title: 't', state: 'open', updated_at: stamp, labels: names.map(name => ({ name })) }));
  const reader = createGithubReader({ repositories: [repo], approvalLabels: labels, run: async () => ({ text: JSON.stringify(rows) }) });
  const project = await reader.project(repo);
  assert.deepEqual(project.issues.filter(row => row.intentApprovalRequested).map(row => row.number), [1, 2, 3]);
  assert.equal(project.issues[0].updatedAt, stamp);
});

test('APPROVE-7 the panel approves only the ticked rows and shows each answer', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
  const sent = [];
  dom.window.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body.number);
    return body.number === 1
      ? { ok: true, status: 200, json: async () => ({ status: 'approved' }) }
      : { ok: false, status: 409, json: async () => ({ status: 'refused', reason: 'changed' }) };
  };
  dom.window.eval(readFileSync(new URL('../dashboard/approve-all.js', import.meta.url), 'utf8'));
  let done = 0;
  const rows = [1, 2, 3].map(number => ({ repo, number, title: '<img src=x>', updatedAt: stamp }));
  const box = dom.window.GhubApproveAll.panel(rows, { onDone: () => done++, onClose: () => {} });
  dom.window.document.body.append(box);
  box.querySelector('.colony-approve-open').click();
  assert.equal(box.querySelector('img'), null);
  const ticks = [...box.querySelectorAll('input')];
  ticks[2].click();
  const confirm = box.querySelector('.colony-approve-confirm');
  assert.equal(confirm.textContent, 'Approve 2 issues');
  assert.deepEqual(sent, []);
  confirm.click();
  confirm.click();
  for (let i = 0; i < 50 && !done; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(sent, [1, 2]);
  assert.deepEqual([...box.querySelectorAll('li b')].map(node => node.textContent), ['approved', 'changed since listed', '']);
  assert.equal(box.querySelector('[role=status]').textContent, '1 approved, 1 not (see rows)');
});
