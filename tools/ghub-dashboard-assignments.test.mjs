// ghub-dashboard-assignments tests - authenticated assignment writes and the
// read model over HTTP.
// Run: node --test tools/ghub-dashboard-assignments.test.mjs
//
// The server is reached over a Unix socket in a temporary directory, so these
// tests never need a TCP port. Every write carries a bearer token that the
// server exchanges for an identity; nothing here dispatches work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardServer } from './ghub-dashboard.mjs';

const ORCHESTRATOR_TOKEN = 'orchestrator-token-0001';
const COLONY_TOKEN = 'colony-agent-token-0001';
const HARNESS_TOKEN = 'harness-agent-token-0001';

const IDENTITIES = [
  { token: ORCHESTRATOR_TOKEN, meshId: 'mesh-orchestrator', harness: 'orchestra', role: 'orchestrator' },
  { token: COLONY_TOKEN, meshId: 'mesh-alex', harness: 'colony', role: 'reviewer' },
  { token: HARNESS_TOKEN, meshId: 'mesh-alex', harness: 'harness', role: 'worker' },
];

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghd-assign-api-${name}-`));
}

async function start(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function send(socketPath, path, { method = 'GET', token, origin = 'http://127.0.0.1:7000', body } = {}) {
  const headers = { host: '127.0.0.1:7000' };
  if (origin !== null) headers.origin = origin;
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function withServer(fn, options = {}) {
  const assignmentsDir = tmpdirFor('state');
  const running = await start({ assignmentsDir, assignmentIdentities: IDENTITIES, ...options });
  try {
    return await fn(running, assignmentsDir);
  } finally {
    await running.close();
  }
}

async function register(socketPath, token, meshId, harness) {
  return send(socketPath, '/api/agents', {
    method: 'POST',
    token,
    body: { mesh_id: meshId, harness },
  });
}

async function assign(socketPath, token, body) {
  return send(socketPath, '/api/assignments', { method: 'POST', token, body });
}

// --- authenticated writes -------------------------------------------------

test('ASSIGN-API-1: an unauthenticated write is refused and stores nothing', async () => {
  await withServer(async ({ socketPath }) => {
    const response = await assign(socketPath, undefined, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'Unauthorized' });

    const list = await send(socketPath, '/api/assignments');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.assignments, []);
  });
});

test('ASSIGN-API-2: a write without an exact loopback origin is refused', async () => {
  await withServer(async ({ socketPath }) => {
    const noOrigin = await send(socketPath, '/api/assignments', {
      method: 'POST',
      token: ORCHESTRATOR_TOKEN,
      origin: null,
      body: { assignee: { meshId: 'mesh-alex', harness: 'colony' }, taskDescription: 't' },
    });
    assert.equal(noOrigin.status, 403);
    const foreign = await send(socketPath, '/api/assignments', {
      method: 'POST',
      token: ORCHESTRATOR_TOKEN,
      origin: 'https://outside.example',
      body: { assignee: { meshId: 'mesh-alex', harness: 'colony' }, taskDescription: 't' },
    });
    assert.equal(foreign.status, 403);
  });
});

test('ASSIGN-API-3: the assigner creates an assignment and receives a receipt', async () => {
  await withServer(async ({ socketPath }) => {
    const response = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      idempotentId: 'asgn-fixed',
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review pull request 42',
      reference: 'https://github.com/example/repo/pull/42',
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.source, 'available');
    assert.equal(response.body.id, 'asgn-fixed');
    assert.equal(response.body.receipt.duplicate, false);
    assert.deepEqual(response.body.assigner, { meshId: 'mesh-orchestrator', harness: 'orchestra' });
    assert.deepEqual(response.body.assignee, { meshId: 'mesh-alex', harness: 'colony' });
    assert.equal(response.body.state, 'assigned');
    assert.doesNotMatch(response.text, /orchestrator-token/);
  });
});

test('ASSIGN-API-4: a repeat of the same id answers with the original receipt', async () => {
  await withServer(async ({ socketPath }) => {
    const body = {
      idempotentId: 'asgn-fixed',
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'First wording',
    };
    const first = await assign(socketPath, ORCHESTRATOR_TOKEN, body);
    const second = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      ...body,
      taskDescription: 'Different wording',
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.receipt.duplicate, true);
    assert.equal(second.body.task_description, 'First wording');
  });
});

test('ASSIGN-API-5: an agent that is not the assignee cannot report on the assignment', async () => {
  await withServer(async ({ socketPath }) => {
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    const intruder = await send(socketPath, `/api/assignments/${created.body.id}/reports`, {
      method: 'POST',
      token: HARNESS_TOKEN,
      body: { state: 'working', source: 'assignee' },
    });
    assert.equal(intruder.status, 403);
    const detail = await send(socketPath, `/api/assignments/${created.body.id}`);
    assert.equal(detail.body.state, 'assigned');
    assert.deepEqual(detail.body.reports, []);
  });
});

test('ASSIGN-API-6: an accepted message does not become acceptance; only a report does', async () => {
  await withServer(async ({ socketPath }) => {
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    // Nothing was reported yet, so the state stays assigned.
    const before = await send(socketPath, `/api/assignments/${created.body.id}`);
    assert.equal(before.body.state, 'assigned');

    const accepted = await send(socketPath, `/api/assignments/${created.body.id}/reports`, {
      method: 'POST',
      token: COLONY_TOKEN,
      body: { state: 'accepted', source: 'assignee' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.state, 'accepted');
    assert.equal(accepted.body.source, 'assignee');
    assert.deepEqual(accepted.body.reporter, { meshId: 'mesh-alex', harness: 'colony' });
  });
});

test('ASSIGN-API-7: only the assigner cancels an assignment', async () => {
  await withServer(async ({ socketPath }) => {
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    const refused = await send(socketPath, `/api/assignments/${created.body.id}/cancel`, {
      method: 'POST',
      token: COLONY_TOKEN,
      body: {},
    });
    assert.equal(refused.status, 403);
    const cancelled = await send(socketPath, `/api/assignments/${created.body.id}/cancel`, {
      method: 'POST',
      token: ORCHESTRATOR_TOKEN,
      body: { reason: 'Superseded' },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.current.state, 'cancelled');
  });
});

test('ASSIGN-API-8: the dashboard stays GET-only for every other path', async () => {
  await withServer(async ({ socketPath }) => {
    assert.equal((await send(socketPath, '/api/works', { method: 'POST' })).status, 405);
    assert.equal((await send(socketPath, '/api/queue', { method: 'POST' })).status, 405);
    assert.equal((await send(socketPath, '/api/roster', { method: 'POST' })).status, 405);
  });
});

// --- the read model -------------------------------------------------------

test('ASSIGN-API-9: two agents sharing a first name appear as two roster entries', async () => {
  await withServer(async ({ socketPath }) => {
    assert.equal((await register(socketPath, COLONY_TOKEN, 'mesh-alex', 'colony')).status, 200);
    assert.equal((await register(socketPath, HARNESS_TOKEN, 'mesh-alex', 'harness')).status, 200);
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Colony only',
    });
    const roster = await send(socketPath, '/api/roster');
    assert.equal(roster.status, 200);
    assert.equal(roster.body.source, 'available');
    assert.equal(roster.body.agents.length, 2);
    const colony = roster.body.agents.find((agent) => agent.harness === 'colony');
    const harness = roster.body.agents.find((agent) => agent.harness === 'harness');
    assert.equal(colony.role, 'reviewer');
    assert.equal(harness.role, 'worker');
    assert.deepEqual(colony.open_assignments.map((entry) => entry.id), [created.body.id]);
    assert.deepEqual(harness.open_assignments, []);
    assert.equal(colony.free, false);
    assert.equal(harness.free, true);
    assert.ok(Number.isFinite(Date.parse(roster.body.observed_at)));
    for (const assignment of colony.open_assignments) {
      assert.equal(typeof assignment.state_source, 'string');
      assert.ok(Number.isFinite(Date.parse(assignment.state_observed_at)));
    }
  });
});

test('ASSIGN-API-10: no report inside the window is shown as no-report and never free', async () => {
  let clockMs = Date.parse('2026-12-01T09:00:00.000Z');
  const now = () => new Date(clockMs);
  await withServer(async ({ socketPath }) => {
    assert.equal((await register(socketPath, COLONY_TOKEN, 'mesh-alex', 'colony')).status, 200);
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Long task',
    });
    clockMs += 2 * 60 * 60 * 1000;
    const roster = await send(socketPath, '/api/roster');
    const colony = roster.body.agents.find((agent) => agent.harness === 'colony');
    assert.equal(colony.open_assignments.length, 1);
    assert.equal(colony.open_assignments[0].id, created.body.id);
    assert.equal(colony.open_assignments[0].state, 'assigned');
    assert.equal(colony.open_assignments[0].report_status, 'no-report');
    assert.equal(colony.free, false);
  }, { now, staleAfterSeconds: 3600 });
});

test('ASSIGN-API-11: a stale source is never rendered as done or as free', async () => {
  let clockMs = Date.parse('2026-12-01T09:00:00.000Z');
  const now = () => new Date(clockMs);
  await withServer(async ({ socketPath }) => {
    assert.equal((await register(socketPath, COLONY_TOKEN, 'mesh-alex', 'colony')).status, 200);
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Long task',
    });
    await send(socketPath, `/api/assignments/${created.body.id}/reports`, {
      method: 'POST',
      token: COLONY_TOKEN,
      body: { state: 'working', source: 'assignee' },
    });
    clockMs += 2 * 60 * 60 * 1000;
    const roster = await send(socketPath, '/api/roster');
    const colony = roster.body.agents.find((agent) => agent.harness === 'colony');
    assert.equal(colony.open_assignments[0].state, 'working');
    assert.equal(colony.open_assignments[0].report_status, 'stale');
    assert.equal(colony.free, false);
  }, { now, staleAfterSeconds: 3600 });
});

test('ASSIGN-API-12: a done assignment is not reopened by a late working report', async () => {
  await withServer(async ({ socketPath }) => {
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    await send(socketPath, `/api/assignments/${created.body.id}/reports`, {
      method: 'POST',
      token: COLONY_TOKEN,
      body: { state: 'done', source: 'assignee', observedAt: '2026-12-01T12:00:00.000Z' },
    });
    await send(socketPath, `/api/assignments/${created.body.id}/reports`, {
      method: 'POST',
      token: COLONY_TOKEN,
      body: { state: 'working', source: 'assignee', observedAt: '2026-12-01T11:00:00.000Z' },
    });
    const detail = await send(socketPath, `/api/assignments/${created.body.id}`);
    assert.equal(detail.body.state, 'done');
    assert.equal(detail.body.open, false);
    assert.deepEqual(detail.body.reports.map((report) => report.state), ['working', 'done']);
  });
});

test('ASSIGN-API-13: an unavailable assignment store is unavailable, not empty', async () => {
  const server = await start({ assignmentIdentities: IDENTITIES });
  try {
    const roster = await send(server.socketPath, '/api/roster');
    assert.equal(roster.status, 200);
    assert.equal(roster.body.source, 'unavailable');
    assert.deepEqual(roster.body.agents, []);
    const write = await assign(server.socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 't',
    });
    assert.equal(write.status, 503);
  } finally {
    await server.close();
  }
});

test('ASSIGN-API-14: public responses carry no tokens or paths', async () => {
  await withServer(async ({ socketPath }, assignmentsDir) => {
    await register(socketPath, COLONY_TOKEN, 'mesh-alex', 'colony');
    const created = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 'Review the change',
    });
    for (const path of ['/api/roster', '/api/assignments', `/api/assignments/${created.body.id}`]) {
      const response = await send(socketPath, path);
      assert.equal(response.status, 200);
      assert.doesNotMatch(response.text, /orchestrator-token|colony-agent-token|harness-agent-token/);
      assert.equal(response.text.includes(assignmentsDir), false);
      assert.equal(response.text.includes(tmpdir()), false);
    }
  });
});

test('ASSIGN-API-15: a malformed write body is refused without changing state', async () => {
  await withServer(async ({ socketPath }) => {
    const badJson = await send(socketPath, '/api/assignments', {
      method: 'POST',
      token: ORCHESTRATOR_TOKEN,
      body: 'not an object',
    });
    assert.equal(badJson.status, 400);
    const missing = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
    });
    assert.equal(missing.status, 400);
    const badReference = await assign(socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 't',
      reference: 'https://evil.example/a/b/issues/1',
    });
    assert.equal(badReference.status, 400);
    const list = await send(socketPath, '/api/assignments');
    assert.deepEqual(list.body.assignments, []);
  });
});

test('ASSIGN-API-16: a corrupt store is unavailable, never an empty success', async () => {
  const assignmentsDir = tmpdirFor('corrupt');
  writeFileSync(join(assignmentsDir, 'assignments.json'), 'not json');
  const server = await start({ assignmentsDir, assignmentIdentities: IDENTITIES });
  try {
    const roster = await send(server.socketPath, '/api/roster');
    assert.equal(roster.status, 200);
    assert.equal(roster.body.source, 'unavailable');
    assert.deepEqual(roster.body.agents, []);
    const list = await send(server.socketPath, '/api/assignments');
    assert.equal(list.status, 200);
    assert.equal(list.body.source, 'unavailable');
    assert.deepEqual(list.body.assignments, []);
    const write = await assign(server.socketPath, ORCHESTRATOR_TOKEN, {
      assignee: { meshId: 'mesh-alex', harness: 'colony' },
      taskDescription: 't',
    });
    assert.equal(write.status, 503);
  } finally {
    await server.close();
  }
});
