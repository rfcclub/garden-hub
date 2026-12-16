// Transport seam, ACP adapter, authenticated host and idempotent receipts
// (issue #23). Run: node --test tools/ghub-transport.test.mjs
//
// The adapter tests replay captured protocol streams through a substituted
// transport peer, so only the transport is faked. The host tests speak HTTP
// over a Unix socket like the dashboard tests, and pin the acceptance rules:
// an unsupported option is refused before anything starts, state comes from
// protocol events only, an unauthenticated or wrong-origin connection is
// refused, and a replayed command id has no second effect.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  TransportError, assertOptionsSupported, assertTransportAdapter, projectTransportEvent,
} from './ghub-transport.mjs';
import { createAcpAdapter, createReplayPeer } from './ghub-transport-acp.mjs';
import { TransportHostError, createTransportHost, checkExactOrigin } from './ghub-transport-host.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';

const TOKEN = 'fixture-transport-token';
const HOST = '127.0.0.1:7000';
const ORIGIN = `http://${HOST}`;
const NOW = new Date('2026-12-13T10:00:00.000Z');

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ght-${name}-`));
}

function replayPeer(overrides = {}) {
  return createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': { sessionId: 'sess-1' },
      'session/prompt': { stopReason: 'end_turn' },
      ...(overrides.responses ?? {}),
    },
    notifications: overrides.notifications ?? [],
  });
}

async function startedAdapter(peer) {
  const adapter = createAcpAdapter({ peer, now: () => NOW });
  await adapter.start();
  return adapter;
}

// --- the seam ---------------------------------------------------------------

test('TRANSPORT-1: an unsupported option is refused before anything starts and names the option', async () => {
  const peer = replayPeer();
  const adapter = createAcpAdapter({ peer, now: () => NOW });
  await assert.rejects(
    () => adapter.start({ 'terminal-stream': true }),
    (error) => error instanceof TransportError
      && error.code === 'unsupported-option'
      && error.message.includes('terminal-stream'),
  );
  // Nothing started: initialize was never sent.
  assert.equal(peer.calls.length, 0);
});

test('TRANSPORT-2: a supported option starts, and an option set to false needs no support', async () => {
  const peer = replayPeer();
  const adapter = createAcpAdapter({ peer, now: () => NOW });
  const started = await adapter.start({ 'multi-session': true, 'session-cancel': true, 'terminal-stream': false });
  assert.equal(started.protocolVersion, 1);
  assert.equal(adapter.diagnostics().status, 'ready');
  await adapter.stop();
  assert.equal(adapter.diagnostics().status, 'stopped');
});

test('TRANSPORT-3: assertOptionsSupported names the first offending option', () => {
  const capabilities = { options: { alpha: true }, methods: {} };
  assert.throws(
    () => assertOptionsSupported(capabilities, { beta: true }),
    (error) => error instanceof TransportError && error.message.includes('beta'),
  );
  assertTransportAdapter({
    capabilities,
    start() {}, stop() {}, request() {}, send() {}, onEvent() {}, onStatus() {}, diagnostics() {},
  });
  assert.throws(
    () => assertTransportAdapter({ capabilities }),
    (error) => error instanceof TransportError && error.message.includes('start'),
  );
});

test('TRANSPORT-4: a projected event labels its provenance and refuses an invented kind', () => {
  const event = projectTransportEvent({
    kind: 'authoritative', type: 'session/tool_call', sessionId: 's1', status: 'working', observedAt: NOW.toISOString(),
  });
  assert.deepEqual(event, {
    kind: 'authoritative', type: 'session/tool_call', session_id: 's1', status: 'working', observed_at: NOW.toISOString(),
  });
  assert.throws(
    () => projectTransportEvent({ kind: 'invented', type: 'x' }),
    (error) => error instanceof TransportError && error.code === 'invalid-event',
  );
});

// --- the ACP adapter over a replayed stream ---------------------------------

test('TRANSPORT-5: session state comes from protocol events only, each marked authoritative', async () => {
  const peer = replayPeer({
    notifications: [
      { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1' } } },
      { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } },
    ],
  });
  const adapter = await startedAdapter(peer);
  const events = [];
  const statuses = [];
  adapter.onEvent((event) => events.push(event));
  adapter.onStatus((status) => statuses.push(status));

  const session = await adapter.request('session/new', {});
  assert.deepEqual(session, { sessionId: 'sess-1' });
  // Notifications replayed during session/new arrive as microtasks; drain them.
  await Promise.resolve();
  await Promise.resolve();
  peer.deliverAll();

  assert.ok(events.length >= 2);
  assert.equal(events[0].kind, 'authoritative');
  assert.equal(events[0].type, 'session/tool_call');
  assert.equal(events[0].status, 'working');
  assert.equal(events[0].session_id, 'sess-1');
  // A bare activity update carries no status: it must not certify a state.
  assert.equal(events[1].status, undefined);
  assert.ok(statuses.includes('working'));

  // No prompt, transcript or tool content crosses the projection.
  const wire = JSON.stringify(events);
  assert.ok(!wire.includes('hello'));
  assert.ok(!wire.includes('t1'));
  await adapter.stop();
});

test('TRANSPORT-6: a turn end comes from the protocol completion stopReason', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const events = [];
  adapter.onEvent((event) => events.push(event));

  const result = await adapter.request('session/prompt', { sessionId: 'sess-1' });
  assert.deepEqual(result, { stopReason: 'end_turn' });
  const completion = events.find((event) => event.type === 'session/prompt-complete');
  assert.ok(completion);
  assert.equal(completion.kind, 'authoritative');
  assert.equal(completion.status, 'done');
  assert.equal(adapter.diagnostics().status, 'done');
  await adapter.stop();
});

test('TRANSPORT-7: a missing stopReason is an invalid response, not a guessed done', async () => {
  const peer = replayPeer({ responses: { 'session/prompt': {} } });
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  await assert.rejects(
    () => adapter.request('session/prompt', { sessionId: 'sess-1' }),
    (error) => error instanceof TransportError && error.code === 'invalid-response',
  );
  assert.notEqual(adapter.diagnostics().status, 'done');
  await adapter.stop();
});

test('TRANSPORT-8: send notifies through the seam and refuses before start', async () => {
  const peer = replayPeer();
  const adapter = createAcpAdapter({ peer, now: () => NOW });
  assert.throws(
    () => adapter.send('session/cancel', {}),
    (error) => error instanceof TransportError && error.code === 'invalid-state',
  );
  await adapter.start();
  adapter.send('session/cancel', { sessionId: 'sess-1' });
  assert.deepEqual(peer.calls.at(-1), { kind: 'notify', method: 'session/cancel', params: { sessionId: 'sess-1' } });
  await adapter.stop();
});

// --- the authenticated host -------------------------------------------------

async function hostWithAdapter({ enabledCommands = ['session-prompt', 'session-cancel'] } = {}) {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands,
    adapter,
    now: () => NOW,
  });
  return { host, peer, adapter };
}

function authorizedHeaders(overrides = {}) {
  return { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, ...overrides };
}

test('TRANSPORT-9: a client without authentication is refused and records nothing', async () => {
  const { host } = await hostWithAdapter();
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN }, host: HOST, commandId: 'cmd-1', type: 'session-prompt' }),
    (error) => error instanceof TransportHostError && error.status === 401,
  );
  await assert.rejects(
    () => host.execute({
      headers: authorizedHeaders({ authorization: 'Bearer wrong-token' }),
      host: HOST, commandId: 'cmd-1', type: 'session-prompt',
    }),
    (error) => error instanceof TransportHostError && error.status === 401,
  );
  assert.deepEqual(host.listReceipts(), { source: 'available', receipts: [] });
});

test('TRANSPORT-10: a wrong or missing origin is refused', async () => {
  const { host } = await hostWithAdapter();
  for (const headers of [
    authorizedHeaders({ origin: 'http://127.0.0.1:9999' }),
    authorizedHeaders({ origin: 'http://localhost:7000' }),
    authorizedHeaders({ origin: 'https://example.com' }),
    { authorization: `Bearer ${TOKEN}` },
  ]) {
    await assert.rejects(
      () => host.execute({ headers, host: HOST, commandId: 'cmd-1', type: 'session-prompt' }),
      (error) => error instanceof TransportHostError && error.status === 403,
    );
  }
  // The exact origin for this host is accepted.
  assert.doesNotThrow(() => checkExactOrigin({ origin: ORIGIN }, HOST));
});

test('TRANSPORT-11: a command type starts disabled and is refused until enabled', async () => {
  const { host } = await hostWithAdapter({ enabledCommands: [] });
  await assert.rejects(
    () => host.execute({ headers: authorizedHeaders(), host: HOST, commandId: 'cmd-1', type: 'session-prompt' }),
    (error) => error instanceof TransportHostError && error.status === 403 && error.message.includes('disabled'),
  );
  assert.deepEqual(host.enabledCommands, []);
});

test('TRANSPORT-12: the same command id twice has no second effect and returns the first receipt', async () => {
  const { host, peer } = await hostWithAdapter();
  const promptsBefore = peer.calls.filter((call) => call.method === 'session/prompt').length;
  const first = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'cmd-42', type: 'session-prompt',
    params: { sessionId: 'sess-1' },
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.command_id, 'cmd-42');
  assert.deepEqual(first.outcome, { stopReason: 'end_turn' });
  assert.equal(first.recorded_at, NOW.toISOString());

  const second = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'cmd-42', type: 'session-prompt',
    params: { sessionId: 'sess-1' },
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.id, first.id);
  assert.deepEqual(second.outcome, first.outcome);
  const promptsAfter = peer.calls.filter((call) => call.method === 'session/prompt').length;
  assert.equal(promptsAfter, promptsBefore + 1);

  // The receipt is readable afterwards and carries no token or prompt content.
  const stored = host.getReceipt('cmd-42');
  assert.equal(stored.id, first.id);
  assert.ok(!JSON.stringify(stored).includes(TOKEN));
});

test('TRANSPORT-13: a command id reused for a different type is a conflict', async () => {
  const { host } = await hostWithAdapter();
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'cmd-7', type: 'session-prompt', params: { sessionId: 'sess-1' },
  });
  await assert.rejects(
    () => host.execute({ headers: authorizedHeaders(), host: HOST, commandId: 'cmd-7', type: 'session-cancel', params: {} }),
    (error) => error instanceof TransportHostError && error.status === 409,
  );
});

test('TRANSPORT-14: without a configured token or state root every write is unavailable', async () => {
  const host = createTransportHost({ enabledCommands: ['session-prompt'], now: () => NOW });
  assert.equal(host.configured, false);
  await assert.rejects(
    () => host.execute({ headers: authorizedHeaders(), host: HOST, commandId: 'cmd-1', type: 'session-prompt' }),
    (error) => error instanceof TransportHostError && error.status === 503,
  );
  assert.deepEqual(host.listReceipts(), { source: 'unavailable', receipts: [] });
});

// --- the dashboard routes ---------------------------------------------------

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
          allow: res.headers.allow,
          body: text ? JSON.parse(text) : null,
        }));
      },
    );
    req.on('error', reject);
    // A route that matches but writes no response would otherwise hang the
    // test until the harness timeout; fail with the request named instead.
    req.setTimeout(3000, () => req.destroy(new Error(`no response to ${method} ${path}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('TRANSPORT-15: POST /api/transport/commands admits an enabled command and returns its receipt', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-prompt'],
    now: () => NOW,
  });
  try {
    const response = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-http-1', type: 'session-prompt', params: { sessionId: 'sess-1' } }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.source, 'available');
    assert.equal(response.body.receipt.command_id, 'cmd-http-1');
    assert.deepEqual(response.body.receipt.outcome, { stopReason: 'end_turn' });

    const replay = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-http-1', type: 'session-prompt', params: { sessionId: 'sess-1' } }),
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.receipt.duplicate, true);
    assert.equal(replay.body.receipt.id, response.body.receipt.id);

    // Receipts are evidence about commands, so listing them requires the
    // same token a write does.
    const listed = await http(running.socketPath, '/api/transport/commands', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.receipts.length, 1);
  } finally {
    await running.close();
    await adapter.stop();
  }
});

test('TRANSPORT-16: the routes refuse unauthenticated, wrong-origin and disabled commands', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: [],
    now: () => NOW,
  });
  try {
    const body = JSON.stringify({ commandId: 'cmd-http-2', type: 'session-prompt', params: { sessionId: 'sess-1' } });
    const unauthenticated = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST', headers: { origin: ORIGIN }, body,
    });
    assert.equal(unauthenticated.status, 401);

    const wrongOrigin = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:9999' },
      body,
    });
    assert.equal(wrongOrigin.status, 403);

    const disabled = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
      body,
    });
    assert.equal(disabled.status, 403);
    assert.ok(disabled.body.error.includes('disabled'));
  } finally {
    await running.close();
    await adapter.stop();
  }
});

// --- review findings: concurrency, method gating, read auth, multi-session ---

test('TRANSPORT-17: concurrent requests with one command id have one effect', async () => {
  const { host, peer } = await hostWithAdapter();
  const promptsBefore = peer.calls.filter((call) => call.method === 'session/prompt').length;
  const request = () => host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'cmd-race', type: 'session-prompt',
    params: { sessionId: 'sess-1' },
  });
  const [first, second] = await Promise.all([request(), request()]);
  const promptsAfter = peer.calls.filter((call) => call.method === 'session/prompt').length;
  assert.equal(promptsAfter, promptsBefore + 1, 'a concurrent retry must not execute a second time');
  assert.deepEqual(
    [first.duplicate, second.duplicate].sort(),
    [false, true],
    'exactly one request is the original and one is the duplicate',
  );
  assert.equal(first.id, second.id);
  assert.equal(host.listReceipts().receipts.length, 1);
});

test('TRANSPORT-18: concurrent requests with distinct command ids keep every receipt', async () => {
  const { host } = await hostWithAdapter();
  await Promise.all(['cmd-a', 'cmd-b', 'cmd-c'].map((commandId) => host.execute({
    headers: authorizedHeaders(), host: HOST, commandId, type: 'session-prompt', params: { sessionId: 'sess-1' },
  })));
  const receipts = host.listReceipts().receipts;
  assert.deepEqual(receipts.map((receipt) => receipt.command_id).sort(), ['cmd-a', 'cmd-b', 'cmd-c']);
});

test('TRANSPORT-19: a method the transport route does not serve is refused with 405, not left hanging', async () => {
  const { adapter } = await hostWithAdapter();
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-prompt'],
    now: () => NOW,
  });
  try {
    for (const [method, path, allow] of [
      ['PUT', '/api/transport/commands', 'GET, POST'],
      ['DELETE', '/api/transport/commands', 'GET, POST'],
      ['OPTIONS', '/api/transport/commands', 'GET, POST'],
      ['POST', '/api/transport/commands/rcpt-abc', 'GET'],
    ]) {
      const response = await http(running.socketPath, path, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(response.status, 405, `${method} ${path} must be 405`);
      assert.equal(response.allow, allow, `${method} ${path} must name what is allowed`);
    }
  } finally {
    await running.close();
  }
});

test('TRANSPORT-20: receipt reads require the token and refuse a foreign origin', async () => {
  const { adapter } = await hostWithAdapter();
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-prompt'],
    now: () => NOW,
  });
  try {
    for (const path of ['/api/transport/commands', '/api/transport/commands/rcpt-abc']) {
      const unauthenticated = await http(running.socketPath, path);
      assert.equal(unauthenticated.status, 401, `GET ${path} must require the token`);
      const wrongToken = await http(running.socketPath, path, { headers: { authorization: 'Bearer wrong' } });
      assert.equal(wrongToken.status, 401, `GET ${path} must refuse a wrong token`);
      const foreignOrigin = await http(running.socketPath, path, {
        headers: { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:9999' },
      });
      assert.equal(foreignOrigin.status, 403, `GET ${path} must refuse a foreign origin`);
    }
    const authorized = await http(running.socketPath, '/api/transport/commands', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(authorized.body.receipts, []);

    // A same-origin browser GET omits Origin, so an absent header is not a
    // refusal: the token authenticates the read and the route still answers.
    const noOrigin = await http(running.socketPath, '/api/transport/commands', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(noOrigin.status, 200, 'a same-origin GET without Origin must be served');
    assert.deepEqual(noOrigin.body.receipts, []);
    const noOriginReceipt = await http(running.socketPath, '/api/transport/commands/rcpt-abc', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(noOriginReceipt.status, 404, 'the route is reached, so an unknown receipt is 404');
  } finally {
    await running.close();
  }
});

test('TRANSPORT-21: prompting a second session labels provenance with that session', async () => {
  const peer = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': (params) => ({ sessionId: params.sessionId }),
      'session/prompt': { stopReason: 'end_turn' },
    },
  });
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', { sessionId: 'sess-a' });
  await adapter.request('session/new', { sessionId: 'sess-b' });
  const events = [];
  adapter.onEvent((event) => events.push(event));

  await adapter.request('session/prompt', { sessionId: 'sess-a' });
  const completion = events.find((event) => event.type === 'session/prompt-complete');
  assert.ok(completion);
  assert.equal(completion.session_id, 'sess-a', 'the completion belongs to the prompted session');
  assert.equal(adapter.diagnostics().sessionId, 'sess-b', 'the newest session is still reported as such');
  await adapter.stop();
});

test('TRANSPORT-22: session-start and session-resume run through the dashboard route', async () => {
  const peer = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': { sessionId: 'sess-started' },
      // The harness does not know this id, so it answers with nothing and the
      // route must report unknown rather than a resumed session.
      'session/load': {},
    },
  });
  const adapter = await startedAdapter(peer);
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-start', 'session-resume'],
    now: () => NOW,
  });
  const post = (body) => http(running.socketPath, '/api/transport/commands', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const started = await post({ commandId: 'cmd-start', type: 'session-start', params: { label: 'review changes' } });
    assert.equal(started.status, 200);
    assert.deepEqual(started.body.receipt.outcome, { sessionId: 'sess-started' });

    const resumed = await post({ commandId: 'cmd-resume', type: 'session-resume', params: { sessionId: 'sess-gone' } });
    assert.equal(resumed.status, 200);
    // Unknown is reported as unknown: never `{ sessionId }` for a session the
    // harness did not name.
    assert.equal(resumed.body.receipt.outcome.status, 'unknown');
    assert.equal(resumed.body.receipt.outcome.reason, 'not-found');

    const refused = await post({ commandId: 'cmd-start-bad', type: 'session-start', params: { label: 'rm -rf /' } });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /Refused by policy/);
  } finally {
    await running.close();
    await adapter.stop();
  }
});
