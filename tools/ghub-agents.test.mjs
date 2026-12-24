// Agent status view (issue #173): read-only runtime and registry adapters.
// Run: node --test tools/ghub-agents.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentRegistrySource, createAgentRuntimeSource, createAgentMeshRegistrySource, projectAgents, readAgents,
  latestReports,
} from './ghub-agents.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';

const NOW = new Date('2026-12-19T12:00:00.000Z');
const clock = () => NOW;

const runtimeFetch = (agents, { calls = [], fail = false } = {}) => async (url, init) => {
  calls.push({ url: String(url), method: init?.method });
  if (fail) throw new Error('connect ECONNREFUSED');
  const body = String(url).endsWith('/health') ? { ok: true } : { agents };
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

function registryFile(agents) {
  const path = join(mkdtempSync(join(tmpdir(), 'ghagents-')), 'registry.json');
  writeFileSync(path, JSON.stringify({ agents }));
  return path;
}

test('AGENTS-1: runtime adapter only issues GET to health and agents', async () => {
  const calls = [];
  const source = createAgentRuntimeSource({
    baseUrl: 'http://runtime.test/', fetchImpl: runtimeFetch([], { calls }), now: clock,
  });
  await source.read();
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ['GET', 'http://runtime.test/health'], ['GET', 'http://runtime.test/agents'],
  ]);
});

test('AGENTS-2: unreachable runtime is incomplete with a reason, never an empty trusted list', async () => {
  const runtime = createAgentRuntimeSource({
    baseUrl: 'http://runtime.test', fetchImpl: runtimeFetch([], { fail: true }), now: clock,
  });
  const registry = createAgentRegistrySource({
    path: registryFile([{ id: 'a1', name: 'aura', online: true, harness: 'omp', cwd: '/w/a' }]),
  });
  const page = await readAgents({ sources: [runtime, registry], now: clock });
  assert.equal(page.complete, false);
  assert.deepEqual(page.incomplete_reasons, ['source-unavailable:agent-runtime']);
  assert.equal(page.unavailable[0].reason, 'connect ECONNREFUSED');
  assert.deepEqual(page.agents.map((a) => a.id), ['a1']);

  const none = await readAgents({ sources: [runtime], now: clock });
  assert.equal(none.complete, false);
  assert.deepEqual(none.agents, []);
  const unset = await readAgents({ sources: [], now: clock });
  assert.equal(unset.complete, false);
  assert.deepEqual(unset.incomplete_reasons, ['no-source-configured']);
});

test('AGENTS-3: an offline registry agent says offline and when it was last seen', () => {
  const [row] = projectAgents([{
    source: 'agent-registry', id: 'a1', name: 'aura', online: false, last_seen: '2026-12-19T10:00:00Z',
  }]);
  assert.equal(row.state, 'offline');
  assert.equal(row.last_seen, '2026-12-19T10:00:00.000Z');
});

test('AGENTS-4: a current work order is linked by order id', () => {
  const [row] = projectAgents([{
    source: 'agent-runtime', id: 'a1', state: 'working', order_id: 'ord_1',
  }]);
  assert.equal(row.state, 'working');
  assert.equal(row.order_id, 'ord_1');
});

test('AGENTS-5: an agent in both sources is one row naming both sources', () => {
  const rows = projectAgents([
    { source: 'agent-registry', id: 'a1', name: 'aura', harness: 'omp', cwd: '/w/a', online: true, last_seen: '2026-12-19T09:00:00Z' },
    { source: 'agent-runtime', id: 'a1', state: 'waiting', order_id: 'ord_2', last_seen: '2026-12-19T11:00:00Z' },
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].sources, ['agent-registry', 'agent-runtime']);
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].working_directory, '/w/a');
  assert.equal(rows[0].harness, 'omp');
  assert.equal(rows[0].last_seen, '2026-12-19T11:00:00.000Z');
});

test('AGENTS-6: newest online registration of a session wins, older ones are offline history', () => {
  const rows = projectAgents([
    { source: 'agent-registry', id: 'r1', session: 's', name: 'aura', online: false, registered_at: '2026-12-19T08:00:00Z' },
    { source: 'agent-registry', id: 'r2', session: 's', name: 'aura', online: true, registered_at: '2026-12-19T09:00:00Z' },
    { source: 'agent-registry', id: 'r3', session: 's', name: 'aura', online: true, registered_at: '2026-12-19T10:00:00Z' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'r3');
  assert.deepEqual(rows[0].history.map((h) => [h.id, h.state]), [['r2', 'offline'], ['r1', 'offline']]);
});

test('AGENTS-7: the registry adapter never writes the file', async () => {
  const path = registryFile([{ id: 'a1', online: true }]);
  const before = readFileSync(path, 'utf8');
  await createAgentRegistrySource({ path, now: clock }).read();
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('AGENTS-8: /api/agents needs the token and serves the projected page', async () => {
  const server = createDashboardServer({
    config: { repositories: [], harnesses: [] },
    eventsDir: mkdtempSync(join(tmpdir(), 'ghagents-ev-')),
    sessionToken: 'tok',
    agentSources: [createAgentRegistrySource({ path: registryFile([{ id: 'a1', name: 'aura', online: true }]), now: clock })],
    now: clock,
  });
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghagents-sock-')), 's');
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const get = (headers) => new Promise((resolve, reject) => {
    request({ socketPath, path: '/api/agents', headers: { host: 'localhost', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    }).on('error', reject).end();
  });
  try {
    assert.equal((await get({})).status, 401);
    const ok = await get({ authorization: 'Bearer tok' });
    assert.equal(ok.status, 200);
    const page = JSON.parse(ok.body);
    assert.equal(page.complete, true);
    assert.equal(page.agents[0].id, 'a1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runtime source gives each request its own timeout signal', async () => {
  const signals = [];
  const fetchImpl = async (url, init) => {
    signals.push(init.signal);
    return { ok: true, text: async () => (String(url).endsWith('/health') ? '{"ok":true}' : '[]') };
  };
  const source = createAgentRuntimeSource({ baseUrl: 'http://runtime.test', fetchImpl, now: clock });
  await source.read();
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
});


test('AGENTS-217-1: registry presence is independent of observed activity', async () => {
  const requests = [];
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghagents-live-')), 's');
  const registry = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.end(JSON.stringify({ 'worker-a@host': { status: 'online', harness: 'cli' },
      'worker-b@host': { status: 'offline', harness: 'cli' } }));
  });
  await new Promise(resolve => registry.listen(socketPath, resolve));
  try {
    const page = await readAgents({ sources: [createAgentMeshRegistrySource({ socketPath, now: clock })], now: clock });
    assert.deepEqual(requests, ['GET /list']);
    assert.equal(page.complete, true);
    assert.deepEqual(page.agents.map(({ id, state, online, last_seen }) => ({ id, state, online, last_seen })), [
      { id: 'worker-a@host', state: 'unknown', online: true, last_seen: null },
      { id: 'worker-b@host', state: 'offline', online: false, last_seen: null },
    ]);
    const explicit = await readAgents({ sources: [createAgentRegistrySource({ path: registryFile([
      { id: 'a', online: true }, { id: 'b', online: true, state: 'idle' }, { id: 'c' },
    ]) })] });
    assert.deepEqual(explicit.agents.map(({ state, online }) => ({ state, online })), [
      { state: 'unknown', online: true }, { state: 'idle', online: true }, { state: 'unknown', online: null },
    ]);
  } finally { await new Promise(resolve => registry.close(resolve)); }
  const absent = await readAgents({ sources: [createAgentMeshRegistrySource({ socketPath, now: clock })], now: clock });
  assert.equal(absent.complete, false);
  assert.equal(absent.agents.length, 0);
  assert.equal(absent.unavailable[0].reason, 'registry unavailable');
});

test('AGENTS-217-2: unauthorized requests cannot read the configured registry socket', async () => {
  let calls = 0;
  const socketPath = join(mkdtempSync(join(tmpdir(), 'gha-live-')), 's');
  const registry = createServer((req, res) => { calls++; res.end(JSON.stringify({ a: { status: 'online' } })); });
  await new Promise(resolve => registry.listen(socketPath, resolve));
  const server = createDashboardServer({ config: { repositories: [] }, sessionToken: 'tok', agentRegistrySocket: socketPath });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/agents`;
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer wrong-token' } })).status, 401);
    assert.equal(calls, 0);
    const result = await fetch(url, { headers: { authorization: 'Bearer tok' } });
    assert.equal(result.status, 200);
    const page = await result.json();
    assert.equal(calls, 1);
    assert.equal(page.agents[0].state, 'unknown');
    assert.equal(page.agents[0].online, true);
  } finally { await new Promise(resolve => server.close(resolve)); await new Promise(resolve => registry.close(resolve)); }
});

test('AGENTS-217-3: malformed socket response is incomplete with independent source retained', async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'gha-bad-')), 's');
  const registry = createServer((req, res) => res.end(JSON.stringify({ a: { status: 'invalid' } })));
  await new Promise(resolve => registry.listen(socketPath, resolve));
  try {
    const page = await readAgents({ sources: [createAgentMeshRegistrySource({ socketPath }),
      createAgentRegistrySource({ path: registryFile([{ id: 'b', online: true }]) })] });
    assert.equal(page.complete, false);
    assert.deepEqual(page.agents.map(a => a.id), ['b']);
  } finally { await new Promise(resolve => registry.close(resolve)); }
});

test('AGENTS-217-5: live mesh reachability wins over conflicting runtime presence', () => {
  for (const reverse of [false, true]) {
    const rows = [
      { source: 'agent-runtime', id: 'a', state: 'working' },
      { source: 'mesh-registry', id: 'a', online: false },
      { source: 'agent-runtime', id: 'b', state: 'offline' },
      { source: 'mesh-registry', id: 'b', online: true },
      { source: 'agent-runtime', id: 'c', state: 'working' },
      { source: 'mesh-registry', id: 'c', online: true },
    ];
    assert.deepEqual(projectAgents(reverse ? rows.reverse() : rows).map(({ id, state, online }) => ({ id, state, online })), [
      { id: 'a', state: 'offline', online: false },
      { id: 'b', state: 'unknown', online: true },
      { id: 'c', state: 'working', online: true },
    ]);
  }
});

test('AGENTS-217-6: matching registration ids merge before explicit session history', () => {
  for (const reverse of [false, true]) {
    const records = [
      { source: 'agent-runtime', id: 'a@h', session: 's1', state: 'working' },
      { source: 'mesh-registry', id: 'a@h', online: false },
      { source: 'agent-runtime', id: 'old@h', session: 's1', state: 'offline' },
    ];
    const rows = projectAgents(reverse ? records.reverse() : records);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'a@h');
    assert.equal(rows[0].online, false);
    assert.equal(rows[0].state, 'offline');
    assert.deepEqual(rows[0].sources, ['agent-runtime', 'mesh-registry']);
    assert.deepEqual(rows[0].history.map(row => row.id), ['old@h']);
  }
});

test('AGENTS-217-7: the response limit retains online registrations before offline history', async () => {
  const records = Array.from({ length: 201 }, (_, i) => ({ id: `a-${i}`, online: false }));
  records.push({ id: 'z-live', online: true });
  const page = await readAgents({ sources: [{ id: 'mesh-registry', read: async () => ({ records }) }] });
  assert.equal(page.agents.length, 200);
  assert.equal(page.complete, false);
  assert.deepEqual(page.incomplete_reasons, ['truncated']);
  assert.equal(page.agents.find(row => row.id === 'z-live')?.online, true);
});

const roster = [
  { name: 'Rina', group: 'local', registration: 'rina-cli-1@mac' },
  { name: 'Lila', group: 'remote', registration: 'lila-cli-2@vps' },
];
const report = (agent_id, instance_id, ts, payload, type = 'HEARTBEAT') => ({ agent_id, instance_id, ts, type, payload });

test('REPORT-1: the newest report of each CLI registration wins', () => {
  const reports = latestReports([
    report('rina', 'rina-cli-1', '2026-12-19T11:50:00Z', { state: 'waiting', activity: 'newest', repo: 'o/r', issue: 7, pr: 0 }),
    report('rina', 'rina-cli-1', '2026-12-19T11:10:00Z', { state: 'working', activity: 'older' }),
    report('lila', 'lila-cli-2@vps', '2026-12-19T11:00:00Z', { activity: 'x'.repeat(500) }, 'TASK_CLAIMED'),
  ], roster, { now: NOW });
  assert.deepEqual(reports['rina-cli-1@mac'], {
    at: '2026-12-19T11:50:00.000Z', state: 'waiting', activity: 'newest', repo: 'o/r', issue: 7, pr: null,
  });
  assert.equal(reports['lila-cli-2@vps'].state, 'working');
  assert.equal(reports['lila-cli-2@vps'].activity.length, 160);
});

test('REPORT-2: a runtime agent of the same name never lights a CLI card', () => {
  const reports = latestReports([
    report('lila', 'lila-anima-9@mac', '2026-12-19T11:50:00Z', { state: 'working' }),
    report('lila', undefined, '2026-12-19T11:51:00Z', { state: 'working' }),
    // A bare local part must not stand in for a registration on another host.
    report('lila', 'lila-cli-2', '2026-12-19T11:52:00Z', { state: 'working' }),
  ], roster, { now: NOW });
  assert.deepEqual(reports, {});
});

test('REPORT-3: unknown states stay unstated and a future timestamp is ignored', () => {
  const reports = latestReports([
    report('rina', 'rina-cli-1', '2026-12-19T13:00:00Z', { state: 'working' }),
    report('rina', 'rina-cli-1', '2026-12-19T11:00:00Z', { state: 'thriving' }, 'TASK_COMPLETED'),
  ], roster, { now: NOW });
  assert.equal(reports['rina-cli-1@mac'].at, '2026-12-19T11:00:00.000Z');
  assert.equal(reports['rina-cli-1@mac'].state, null);
});

test('AGENTS-ACT-1: validated mesh heartbeat activity reaches the agent view', async () => {
  const good = { version: 1, activity: 'pr_opened', state: 'working', seq: 3, since: 1, observed_at: NOW.getTime() - 5000,
    received_at: NOW.getTime() - 4000, repo: 'o/r', pr: 9, freshness: 'fresh', prompt: 'never shown' };
  const list = {
    'a-cli-1@vps': { status: 'online', harness: 'pots', cwd: '/w', activity: good },
    'b-cli-2@vps': { status: 'online', harness: 'pots', cwd: '/w', activity: { ...good, state: 'dancing' } },
  };
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghact-')), 's.sock');
  const server = createServer((req, res) => res.end(JSON.stringify(list)));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const page = await readAgents({ sources: [createAgentMeshRegistrySource({ socketPath, now: clock })], now: clock });
    const byId = Object.fromEntries(page.agents.map((a) => [a.id, a]));
    assert.deepEqual(byId['a-cli-1@vps'].activity, {
      code: 'pr_opened', state: 'working', observed_at: new Date(NOW.getTime() - 5000).toISOString(),
      freshness: 'fresh', repo: 'o/r', issue: null, pr: 9,
    });
    assert.equal(byId['b-cli-2@vps'].activity, null);
  } finally {
    server.close();
  }
});
