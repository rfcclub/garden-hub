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
import { chmodSync, mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  TransportError, TRANSPORT_METHODS, assertOptionsSupported, assertTransportAdapter,
  projectTransportEvent, validateCapabilities,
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

test('TRANSPORT-3b: the validator enforces exactly the exported method list, and the optional half stays optional', () => {
  // The export and the validator were two lists: `TRANSPORT_METHODS` named a
  // method the loop never checked, so the export claimed a requirement nothing
  // enforced. One list is the requirement.
  const complete = {
    capabilities: { options: {}, methods: {} },
    start() {}, stop() {}, request() {}, send() {}, onEvent() {}, onStatus() {}, diagnostics() {},
  };
  assert.deepEqual(validateCapabilities(complete.capabilities), { options: {}, methods: {} });
  for (const method of TRANSPORT_METHODS) {
    const missing = { ...complete };
    delete missing[method];
    assert.throws(
      () => assertTransportAdapter(missing),
      (error) => error instanceof TransportError && error.message.includes(method),
      `an adapter without ${method}() must be refused`,
    );
  }
  // `pendingQuestions` is the optional half of answering: an adapter without it
  // is still seam-legal, and the host reports its answer as `unsupported`
  // (issue #100) instead of refusing the adapter outright.
  assert.equal(TRANSPORT_METHODS.includes('pendingQuestions'), false);
  assert.doesNotThrow(() => assertTransportAdapter(complete));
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

// --- session-cancel confirmation lifecycle (issue #85) ----------------------

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('TRANSPORT-22: session-cancel stays pending until turn ends and does not claim cancelled after end_turn', async () => {
  const prompt = deferred();
  const base = replayPeer();
  const peer = {
    ...base,
    request(method, params) {
      if (method === 'session/prompt') {
        base.calls.push({ kind: 'request', method, params });
        return prompt.promise;
      }
      return base.request(method, params);
    },
  };
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const promptExec = host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'p-1', type: 'session-prompt',
    params: { sessionId: 'sess-1' },
  });
  await Promise.resolve();

  const cancelReceipt = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-1', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.deepEqual(cancelReceipt.outcome, { requested: true, pending: true, cancelled: false });
  assert.deepEqual(host.getReceipt('c-1').outcome, { requested: true, pending: true, cancelled: false });
  assert.equal(adapter.diagnostics().status, 'working');

  // Replaying c-1 while still in flight returns the pending receipt without a second notify.
  const cancelsBefore = peer.calls.filter((call) => call.method === 'session/cancel').length;
  const replayPending = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-1', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.equal(replayPending.duplicate, true);
  assert.deepEqual(replayPending.outcome, { requested: true, pending: true, cancelled: false });
  assert.equal(peer.calls.filter((call) => call.method === 'session/cancel').length, cancelsBefore);

  // When the turn finishes normally, the cancel receipt must not claim cancelled: true.
  prompt.resolve({ stopReason: 'end_turn' });
  const promptReceipt = await promptExec;
  assert.deepEqual(promptReceipt.outcome, { stopReason: 'end_turn' });
  assert.equal(adapter.diagnostics().status, 'done');
  assert.deepEqual(host.getReceipt('c-1').outcome, { requested: true, pending: false, cancelled: false });

  await adapter.stop();
});

test('TRANSPORT-23: session-cancel records cancelled: true only after the harness confirms stopReason cancelled', async () => {
  const prompt = deferred();
  const base = replayPeer();
  const peer = {
    ...base,
    request(method, params) {
      if (method === 'session/prompt') {
        base.calls.push({ kind: 'request', method, params });
        return prompt.promise;
      }
      return base.request(method, params);
    },
  };
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const promptPromise = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const initial = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-2', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.deepEqual(initial.outcome, { requested: true, pending: true, cancelled: false });

  prompt.resolve({ stopReason: 'cancelled' });
  await promptPromise;
  assert.equal(adapter.diagnostics().status, 'stopped');
  assert.deepEqual(host.getReceipt('c-2').outcome, { requested: true, pending: false, cancelled: true });

  const replay = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-2', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.outcome, { requested: true, pending: false, cancelled: true });

  await adapter.stop();
});

test('TRANSPORT-24: session-cancel resolution stays isolated by session and handles idle, failed, or dropped turns', async () => {
  const promptA = deferred();
  const promptB = deferred();
  const base = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': (params) => ({ sessionId: params.sessionId }),
      'session/prompt': (params) => (params.sessionId === 'sess-a' ? promptA.promise : promptB.promise),
    },
  });
  const adapter = await startedAdapter(base);
  await adapter.request('session/new', { sessionId: 'sess-a' });
  await adapter.request('session/new', { sessionId: 'sess-b' });
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  // Cancel on an idle session resolves immediately as not cancelled and is not
  // retroactively flipped by a later turn.
  const idleCancel = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-idle', type: 'session-cancel',
    params: { sessionId: 'sess-a' },
  });
  assert.deepEqual(idleCancel.outcome, { requested: true, pending: false, cancelled: false });

  const runA = adapter.request('session/prompt', { sessionId: 'sess-a' });
  const runB = adapter.request('session/prompt', { sessionId: 'sess-b' });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-a', type: 'session-cancel',
    params: { sessionId: 'sess-a' },
  });

  // Finishing sess-b must not resolve sess-a's pending cancel.
  promptB.resolve({ stopReason: 'end_turn' });
  await runB;
  assert.deepEqual(host.getReceipt('c-a').outcome, { requested: true, pending: true, cancelled: false });

  // Confirming sess-a resolves c-a without affecting c-idle.
  promptA.resolve({ stopReason: 'cancelled' });
  await runA;
  assert.deepEqual(host.getReceipt('c-a').outcome, { requested: true, pending: false, cancelled: true });
  assert.deepEqual(host.getReceipt('c-idle').outcome, { requested: true, pending: false, cancelled: false });

  // A dropped transport clears any pending cancel as unconfirmed (cancelled: false).
  const stuckPrompt = deferred();
  const dropPeer = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': { sessionId: 'sess-drop' },
      'session/prompt': () => stuckPrompt.promise,
    },
  });
  const dropAdapter = await startedAdapter(dropPeer);
  await dropAdapter.request('session/new', {});
  const dropHost = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter: dropAdapter,
    now: () => NOW,
  });
  const dropRun = dropAdapter.request('session/prompt', { sessionId: 'sess-drop' });
  await dropHost.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-drop', type: 'session-cancel',
    params: { sessionId: 'sess-drop' },
  });
  assert.deepEqual(dropHost.getReceipt('c-drop').outcome, { requested: true, pending: true, cancelled: false });
  dropPeer.close();
  assert.deepEqual(dropHost.getReceipt('c-drop').outcome, { requested: true, pending: false, cancelled: false });
  stuckPrompt.resolve({ stopReason: 'end_turn' });
  await dropRun;

  await adapter.stop();
});

test('TRANSPORT-25: a rejected prompt or ordered adapter stop resolves pending cancel as unconfirmed', async () => {
  const failingPrompt = deferred();
  const base = replayPeer();
  const peer = {
    ...base,
    request(method, params) {
      if (method === 'session/prompt') return failingPrompt.promise;
      return base.request(method, params);
    },
  };
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const promptRun = adapter.request('session/prompt', { sessionId: 'sess-1' });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-fail', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.deepEqual(host.getReceipt('c-fail').outcome, { requested: true, pending: true, cancelled: false });
  failingPrompt.reject(new TransportError('harness-error', 'boom'));
  await assert.rejects(() => promptRun, /boom/);
  assert.deepEqual(host.getReceipt('c-fail').outcome, { requested: true, pending: false, cancelled: false });

  // Ordered stop while a turn is still in flight must not claim cancellation.
  const hangingPrompt = deferred();
  peer.request = (method, params) => (method === 'session/prompt' ? hangingPrompt.promise : base.request(method, params));
  const hangingRun = adapter.request('session/prompt', { sessionId: 'sess-1' });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-stop', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.deepEqual(host.getReceipt('c-stop').outcome, { requested: true, pending: true, cancelled: false });
  await adapter.stop();
  assert.deepEqual(host.getReceipt('c-stop').outcome, { requested: true, pending: false, cancelled: false });
  hangingPrompt.resolve({ stopReason: 'end_turn' });
  await hangingRun;
});

test('TRANSPORT-26: concurrent prompt failure in another session or un-sessioned event does not resolve a session-scoped cancel', async () => {
  const promptA = deferred();
  const promptB = deferred();
  const promptNoSession = deferred();
  const base = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': (params) => ({ sessionId: params.sessionId }),
      'session/prompt': (params) => {
        if (params.sessionId === 'sess-a') return promptA.promise;
        if (params.sessionId === 'sess-b') return promptB.promise;
        return promptNoSession.promise;
      },
    },
  });
  const adapter = await startedAdapter(base);
  await adapter.request('session/new', { sessionId: 'sess-a' });
  await adapter.request('session/new', { sessionId: 'sess-b' });
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const runA = adapter.request('session/prompt', { sessionId: 'sess-a' });
  const runB = adapter.request('session/prompt', { sessionId: 'sess-b' });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-sess-a', type: 'session-cancel',
    params: { sessionId: 'sess-a' },
  });

  // Failing session B must not resolve session A's pending cancel.
  promptB.reject(new TransportError('harness-error', 'sess-b failed'));
  await assert.rejects(() => runB, /sess-b failed/);
  assert.deepEqual(host.getReceipt('c-sess-a').outcome, { requested: true, pending: true, cancelled: false });

  // An ambiguous prompt (omitting sessionId with 2 sessions open) emits no
  // session_id and must not act as a wildcard against session A's cancel.
  const runNoSession = adapter.request('session/prompt', {});
  promptNoSession.resolve({ stopReason: 'end_turn' });
  await runNoSession;
  assert.deepEqual(host.getReceipt('c-sess-a').outcome, { requested: true, pending: true, cancelled: false });

  // Settling session A itself resolves c-sess-a.
  promptA.resolve({ stopReason: 'cancelled' });
  await runA;
  assert.deepEqual(host.getReceipt('c-sess-a').outcome, { requested: true, pending: false, cancelled: true });
  await adapter.stop();
});

test('TRANSPORT-27: settled cancel outcome is retained in memory if saving the receipt file fails', async () => {
  const prompt = deferred();
  const base = replayPeer();
  const peer = {
    ...base,
    request(method, params) {
      if (method === 'session/prompt') return prompt.promise;
      return base.request(method, params);
    },
  };
  const stateRoot = tmpdirFor('state');
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});
  const host = createTransportHost({
    stateRoot,
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const promptRun = adapter.request('session/prompt', { sessionId: 'sess-1' });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-disk-err', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });

  // Make the state directory read-only so saveState throws during resolution.
  chmodSync(stateRoot, 0o500);
  try {
    prompt.resolve({ stopReason: 'cancelled' });
    await promptRun;
    assert.deepEqual(host.getReceipt('c-disk-err').outcome, { requested: true, pending: false, cancelled: true });
    assert.deepEqual(host.listReceipts().receipts[0].outcome, { requested: true, pending: false, cancelled: true });
  } finally {
    chmodSync(stateRoot, 0o700);
    await adapter.stop();
  }
});

test('TRANSPORT-28: session-cancel awaits async adapter.send, cleans up on failure, and returns settled outcome if resolved mid-send', async () => {
  const eventHandlers = new Set();
  const statusHandlers = new Set();
  let sendImpl = () => {};
  const adapter = {
    capabilities: { options: {}, methods: {} },
    start() {},
    stop() {},
    request() { return Promise.resolve({ stopReason: 'end_turn' }); },
    send(method, params) { return sendImpl(method, params); },
    onEvent(handler) { eventHandlers.add(handler); return () => eventHandlers.delete(handler); },
    onStatus(handler) { statusHandlers.add(handler); return () => statusHandlers.delete(handler); },
    diagnostics() { return { status: 'working', sessions: ['sess-1'] }; },
    isTurnInFlight() { return true; },
  };
  const emitEvent = (event) => { for (const handler of eventHandlers) handler(event); };

  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel'],
    adapter,
    now: () => NOW,
  });

  // 1. Failing async send rejects with 502, records no receipt, and cleans up
  // pendingCancels/settledCancels even if the turn settles while send is in flight.
  const failSendStarted = deferred();
  const failingSend = deferred();
  sendImpl = () => {
    failSendStarted.resolve();
    return failingSend.promise;
  };
  const failedExec = host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-async-fail', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  await failSendStarted.promise;
  emitEvent({
    kind: 'authoritative', type: 'session/prompt-complete', session_id: 'sess-1',
    status: 'stopped', observed_at: NOW.toISOString(),
  });
  failingSend.reject(new Error('transport write failed'));
  await assert.rejects(
    () => failedExec,
    (error) => error instanceof TransportHostError && error.status === 502,
  );
  assert.equal(host.getReceipt('c-async-fail'), null);

  // Retrying the same command id after send failure must not inherit stale settled state.
  sendImpl = () => Promise.resolve();
  const retried = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-async-fail', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  assert.equal(retried.duplicate, false);
  assert.deepEqual(retried.outcome, { requested: true, pending: true, cancelled: false });

  // 2. If the turn settles while async send is awaiting, execute returns and
  // persists the settled outcome rather than a stale pending outcome.
  const slowSendStarted = deferred();
  const slowSend = deferred();
  sendImpl = () => {
    slowSendStarted.resolve();
    return slowSend.promise;
  };
  const settledExec = host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-mid-send', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });
  await slowSendStarted.promise;
  emitEvent({
    kind: 'authoritative', type: 'session/prompt-complete', session_id: 'sess-1',
    status: 'stopped', observed_at: NOW.toISOString(),
  });
  slowSend.resolve();
  const receipt = await settledExec;
  assert.deepEqual(receipt.outcome, { requested: true, pending: false, cancelled: true });
  assert.deepEqual(host.getReceipt('c-mid-send').outcome, { requested: true, pending: false, cancelled: true });
});

test('TRANSPORT-29: un-sessioned cancel is not resolved by a session-scoped completion and resolves on un-sessioned or wildcard events', async () => {
  const promptA = deferred();
  const promptB = deferred();
  const promptNoSession = deferred();
  const base = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': (params) => ({ sessionId: params.sessionId }),
      'session/prompt': (params) => {
        if (params.sessionId === 'sess-a') return promptA.promise;
        if (params.sessionId === 'sess-b') return promptB.promise;
        return promptNoSession.promise;
      },
    },
  });
  const adapter = await startedAdapter(base);
  await adapter.request('session/new', { sessionId: 'sess-a' });
  await adapter.request('session/new', { sessionId: 'sess-b' });
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const runA = adapter.request('session/prompt', { sessionId: 'sess-a' });
  const runB = adapter.request('session/prompt', { sessionId: 'sess-b' });
  const runNoSession = adapter.request('session/prompt', {});

  // With two sessions open and no sessionId in params, the cancel is un-sessioned (sessionId: null).
  const cancelReceipt = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-unsessioned', type: 'session-cancel',
    params: {},
  });
  assert.deepEqual(cancelReceipt.outcome, { requested: true, pending: true, cancelled: false });

  // A session-scoped completion on sess-b must NOT resolve the un-sessioned cancel.
  promptB.resolve({ stopReason: 'end_turn' });
  await runB;
  assert.deepEqual(host.getReceipt('c-unsessioned').outcome, { requested: true, pending: true, cancelled: false });

  // An un-sessioned completion event DOES resolve the un-sessioned cancel.
  promptNoSession.resolve({ stopReason: 'cancelled' });
  await runNoSession;
  assert.deepEqual(host.getReceipt('c-unsessioned').outcome, { requested: true, pending: false, cancelled: true });

  // A second un-sessioned cancel stays pending across sess-a completion and
  // resolves via wildcard when the adapter stops.
  const cancelWild = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-unsessioned-wild', type: 'session-cancel',
    params: {},
  });
  assert.deepEqual(cancelWild.outcome, { requested: true, pending: true, cancelled: false });
  promptA.resolve({ stopReason: 'end_turn' });
  await runA;
  assert.deepEqual(host.getReceipt('c-unsessioned-wild').outcome, { requested: true, pending: true, cancelled: false });

  await adapter.stop();
  assert.deepEqual(host.getReceipt('c-unsessioned-wild').outcome, { requested: true, pending: false, cancelled: false });
});

test('TRANSPORT-30: resolveCancels serialises state writes with concurrent execute calls', async () => {
  const prompt = deferred();
  const base = createReplayPeer({
    responses: {
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      'session/new': { sessionId: 'sess-1' },
      'session/prompt': (params) => (params.deferred ? prompt.promise : { stopReason: 'end_turn' }),
    },
  });
  const adapter = await startedAdapter(base);
  await adapter.request('session/new', {});
  const stateRoot = tmpdirFor('state');
  const host = createTransportHost({
    stateRoot,
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  const turn = adapter.request('session/prompt', { sessionId: 'sess-1', deferred: true });
  await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-lock', type: 'session-cancel',
    params: { sessionId: 'sess-1' },
  });

  // Resolve the cancel concurrently with multiple distinct command writes.
  prompt.resolve({ stopReason: 'cancelled' });
  await Promise.all([
    turn,
    ...['p-1', 'p-2', 'p-3', 'p-4'].map((commandId) => host.execute({
      headers: authorizedHeaders(), host: HOST, commandId, type: 'session-prompt',
      params: { sessionId: 'sess-1' },
    })),
  ]);

  // Verify directly from a fresh host reading disk state (no in-memory settledCancels).
  const freshHost = createTransportHost({
    stateRoot,
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });
  assert.deepEqual(freshHost.getReceipt('c-lock').outcome, { requested: true, pending: false, cancelled: true });
  assert.deepEqual(
    freshHost.listReceipts().receipts.map((receipt) => receipt.command_id).sort(),
    ['c-lock', 'p-1', 'p-2', 'p-3', 'p-4'],
  );

  await adapter.stop();
});

test('TRANSPORT-31: adapters without isTurnInFlight detect direct adapter prompts via events and diagnostics status', async () => {
  const eventHandlers = new Set();
  const statusHandlers = new Set();
  let adapterStatus = 'ready';
  const adapter = {
    capabilities: { options: {}, methods: {} },
    start() {},
    stop() {},
    request() { return Promise.resolve({ stopReason: 'end_turn' }); },
    send() {},
    onEvent(handler) { eventHandlers.add(handler); return () => eventHandlers.delete(handler); },
    onStatus(handler) { statusHandlers.add(handler); return () => statusHandlers.delete(handler); },
    diagnostics() { return { status: adapterStatus, sessions: ['sess-a', 'sess-b'] }; },
  };
  const emitEvent = (event) => { for (const handler of eventHandlers) handler(event); };

  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-cancel', 'session-prompt'],
    adapter,
    now: () => NOW,
  });

  // 1. Per-session activity event marks sess-a active while keeping sess-b idle.
  adapterStatus = 'working';
  emitEvent({
    kind: 'authoritative', type: 'session/tool_call', session_id: 'sess-a',
    status: 'working', observed_at: NOW.toISOString(),
  });
  const cancelA = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-direct-a', type: 'session-cancel',
    params: { sessionId: 'sess-a' },
  });
  assert.deepEqual(cancelA.outcome, { requested: true, pending: true, cancelled: false });

  const cancelB = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-direct-b', type: 'session-cancel',
    params: { sessionId: 'sess-b' },
  });
  assert.deepEqual(cancelB.outcome, { requested: true, pending: false, cancelled: false });

  emitEvent({
    kind: 'authoritative', type: 'session/prompt-complete', session_id: 'sess-a',
    status: 'stopped', observed_at: NOW.toISOString(),
  });
  assert.deepEqual(host.getReceipt('c-direct-a').outcome, { requested: true, pending: false, cancelled: true });

  // 2. When no host turns or per-session events have been observed yet,
  // diagnostics().status ('working'|'waiting') still detects an active direct prompt
  // even when sessionKey is non-null.
  adapterStatus = 'waiting';
  const cancelFallback = await host.execute({
    headers: authorizedHeaders(), host: HOST, commandId: 'c-direct-fallback', type: 'session-cancel',
    params: { sessionId: 'sess-a' },
  });
  assert.deepEqual(cancelFallback.outcome, { requested: true, pending: true, cancelled: false });

  emitEvent({
    kind: 'authoritative', type: 'session/prompt-complete', session_id: 'sess-a',
    status: 'stopped', observed_at: NOW.toISOString(),
  });
  assert.deepEqual(host.getReceipt('c-direct-fallback').outcome, { requested: true, pending: false, cancelled: true });
});
test('TRANSPORT-32: session-start and session-resume run through the dashboard route', async () => {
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
