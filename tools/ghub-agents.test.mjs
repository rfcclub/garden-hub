// Agent status view (issue #173): read-only runtime and registry adapters.
// Run: node --test tools/ghub-agents.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentRegistrySource, createAgentRuntimeSource, projectAgents, readAgents,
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
