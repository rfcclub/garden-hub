// Permission-question workflow over the transport seam (issue #47).
// Run: node --test tools/ghub-transport-questions.test.mjs
//
// The harness's own `session/request_permission` is an agent-initiated
// JSON-RPC request, not a session/update notification. These tests pin the
// bounded first slice: a peer inbound-request handler, the adapter's pending
// question state, an authorized `session-answer` command, and one
// authenticated read route for pending questions. The transport is replayed;
// no harness process is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TransportError } from './ghub-transport.mjs';
import { createAcpAdapter, createReplayPeer } from './ghub-transport-acp.mjs';
import { TransportHostError, createTransportHost } from './ghub-transport-host.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';

const TOKEN = 'fixture-transport-token';
const HOST = '127.0.0.1:7000';
const ORIGIN = `http://${HOST}`;
const NOW = new Date('2026-12-15T10:00:00.000Z');

const PERMISSION_PARAMS = {
  sessionId: 'sess-1',
  toolCall: { toolCallId: 'call-1', title: 'Run a command', content: 'secret command text' },
  options: [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ],
};

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ght-q-${name}-`));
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
  await adapter.request('session/new', {});
  return adapter;
}

function authorizedHeaders(overrides = {}) {
  return { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, ...overrides };
}

function askPermission(peer, params = PERMISSION_PARAMS) {
  // The promise resolves only when the question is answered (or cancelled).
  return peer.requestFromAgent('session/request_permission', params);
}

function questionProjection(questionId) {
  return {
    id: questionId,
    kind: 'permission',
    session_id: 'sess-1',
    tool_call_id: 'call-1',
    observed_at: NOW.toISOString(),
    options: [
      { option_id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { option_id: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  };
}

// --- the adapter's pending-question lifecycle -------------------------------

test('PERMISSION-1: an agent permission request stays pending until it is answered', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  let settled = false;
  const response = askPermission(peer).then((value) => { settled = true; return value; });

  const pending = adapter.pendingQuestions();
  assert.equal(pending.length, 1);
  assert.match(pending[0].id, /^q-[A-Za-z0-9._-]+$/);
  assert.equal(pending[0].sessionId, 'sess-1');
  assert.equal(pending[0].toolCallId, 'call-1');
  assert.equal(pending[0].kind, 'permission');
  assert.deepEqual(pending[0].options, PERMISSION_PARAMS.options);
  assert.equal(settled, false, 'the agent request must remain unanswered');

  const result = adapter.answerQuestion(pending[0].id, 'allow-once');
  assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(adapter.pendingQuestions(), [], 'an answered question is no longer pending');
  await adapter.stop();
});

test('PERMISSION-1b: a question that names no session falls back to the only session, and to none when ambiguous', async () => {
  let sessionCount = 0;
  const peer = replayPeer({
    responses: { 'session/new': () => ({ sessionId: `sess-${++sessionCount}` }) },
  });
  const adapter = await startedAdapter(peer);
  const { sessionId: _omitted, ...unnamedParams } = PERMISSION_PARAMS;

  // Exactly one session is open, so an unnamed question is attributable to it
  // without throwing.
  const single = askPermission(peer, unnamedParams);
  const [question] = adapter.pendingQuestions();
  assert.equal(question.sessionId, 'sess-1');
  adapter.answerQuestion(question.id, 'reject-once');
  await single;

  // With a second session open the provenance is ambiguous, so the id is
  // omitted rather than mislabelled to the newest session.
  await adapter.request('session/new', {});
  const ambiguous = askPermission(peer, unnamedParams);
  const [second] = adapter.pendingQuestions();
  assert.equal(second.sessionId, null);
  adapter.answerQuestion(second.id, 'reject-once');
  await ambiguous;

  assert.deepEqual(adapter.pendingQuestions(), []);
  await adapter.stop();
});

test('PERMISSION-2: an invalid option does not consume the question; an unknown id is refused', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();

  assert.throws(
    () => adapter.answerQuestion(question.id, 'not-offered'),
    (error) => error instanceof TransportError && error.code === 'invalid-option',
  );
  assert.equal(adapter.pendingQuestions().length, 1, 'a rejected answer leaves the question pending');

  adapter.answerQuestion(question.id, 'reject-once');
  await response;
  assert.throws(
    () => adapter.answerQuestion(question.id, 'reject-once'),
    (error) => error instanceof TransportError && error.code === 'unknown-question',
  );
  await adapter.stop();
});

test('PERMISSION-3: an unsupported agent request is refused and stop cancels pending questions', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  await assert.rejects(
    () => peer.requestFromAgent('session/unknown', { sessionId: 'sess-1' }),
    (error) => error instanceof TransportError && error.code === 'unsupported-request',
  );
  assert.deepEqual(adapter.pendingQuestions(), []);

  let cancelResponse;
  const response = askPermission(peer).then((value) => { cancelResponse = value; return value; });
  assert.equal(adapter.pendingQuestions().length, 1);
  await adapter.stop();
  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  assert.equal(cancelResponse.outcome.outcome, 'cancelled');
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-3b: malformed permission requests are refused without leaving a pending question', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  const malformed = [
    undefined,
    {},
    { ...PERMISSION_PARAMS, options: [] },
    { ...PERMISSION_PARAMS, options: [{ optionId: '', kind: 'allow_once' }] },
    { ...PERMISSION_PARAMS, options: [{ optionId: 'a', kind: 'invalid-kind' }] },
    {
      ...PERMISSION_PARAMS,
      options: [
        { optionId: 'duplicate', kind: 'allow_once' },
        { optionId: 'duplicate', kind: 'reject_once' },
      ],
    },
  ];
  for (const params of malformed) {
    await assert.rejects(
      () => peer.requestFromAgent('session/request_permission', params),
      (error) => error instanceof TransportError && error.code === 'invalid-request',
    );
  }
  assert.deepEqual(adapter.pendingQuestions(), []);

  const waiting = askPermission(peer);
  assert.equal(adapter.pendingQuestions().length, 1);
  await adapter.stop();
  await waiting;

  // A stopped adapter cannot be asked; the request is refused, not queued.
  await assert.rejects(
    () => peer.requestFromAgent('session/request_permission', PERMISSION_PARAMS),
    (error) => error instanceof TransportError && error.code === 'invalid-state',
  );
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-3c: permission requests before start and after stop are refused', async () => {
  const peer = replayPeer();
  const adapter = createAcpAdapter({ peer, now: () => NOW });

  await assert.rejects(
    () => askPermission(peer),
    (error) => error instanceof TransportError && error.code === 'invalid-state',
  );

  await adapter.start();
  await adapter.request('session/new', {});
  await adapter.stop();

  await assert.rejects(
    () => askPermission(peer),
    (error) => error instanceof TransportError && error.code === 'invalid-state',
  );
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-3d: a question after stop is refused and stop is idempotent', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  await adapter.stop();
  await adapter.stop();
  assert.equal(peer.closed, true);
  await assert.rejects(
    () => askPermission(peer),
    (error) => error instanceof TransportError && error.code === 'invalid-state',
  );
  assert.deepEqual(adapter.pendingQuestions(), []);
});

// --- the authenticated host -------------------------------------------------

async function hostWithAdapter(enabledCommands = ['session-answer']) {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands,
    adapter,
    now: () => NOW,
  });
  return { host, peer, adapter };
}

test('PERMISSION-4: an enabled session-answer command answers once and replays the receipt', async () => {
  const { host, peer, adapter } = await hostWithAdapter();
  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();

  assert.deepEqual(host.listQuestions(), {
    source: 'available',
    questions: [questionProjection(question.id)],
  });

  const first = await host.execute({
    headers: authorizedHeaders(),
    host: HOST,
    commandId: 'answer-1',
    type: 'session-answer',
    params: { questionId: question.id, optionId: 'allow-once' },
  });
  assert.equal(first.type, 'session-answer');
  assert.deepEqual(first.outcome, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  const replay = await host.execute({
    headers: authorizedHeaders(),
    host: HOST,
    commandId: 'answer-1',
    type: 'session-answer',
    params: { questionId: question.id, optionId: 'allow-once' },
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.id, first.id);
  assert.deepEqual(replay.outcome, first.outcome);
  assert.deepEqual(host.listQuestions(), { source: 'available', questions: [] });
  assert.equal(host.listReceipts().receipts.length, 1);
});

test('PERMISSION-5: the answer command is disabled by default and refuses an unknown question', async () => {
  const { host, peer, adapter } = await hostWithAdapter([]);
  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();

  await assert.rejects(
    () => host.execute({
      headers: authorizedHeaders(),
      host: HOST,
      commandId: 'answer-disabled',
      type: 'session-answer',
      params: { questionId: question.id, optionId: 'allow-once' },
    }),
    (error) => error instanceof TransportHostError && error.status === 403,
  );
  assert.equal(adapter.pendingQuestions().length, 1, 'a disabled command has no effect');

  const enabled = await hostWithAdapter(['session-answer']);
  try {
    await assert.rejects(
      () => enabled.host.execute({
        headers: authorizedHeaders(),
        host: HOST,
        commandId: 'answer-missing',
        type: 'session-answer',
        params: { questionId: 'q-missing', optionId: 'allow-once' },
      }),
      (error) => error instanceof TransportHostError && error.status === 404,
    );
    assert.deepEqual(enabled.host.listReceipts(), { source: 'available', receipts: [] });
  } finally {
    await enabled.adapter.stop();
  }
  adapter.answerQuestion(question.id, 'reject-once');
  await response;
  await adapter.stop();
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
    req.setTimeout(3000, () => req.destroy(new Error(`no response to ${method} ${path}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('PERMISSION-6: the question route is authenticated and the answer command is its write path', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-answer'],
    now: () => NOW,
  });
  try {
    const response = askPermission(peer);
    const [question] = adapter.pendingQuestions();

    const unauthenticated = await http(running.socketPath, '/api/transport/questions');
    assert.equal(unauthenticated.status, 401);
    const foreign = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(foreign.status, 403);
    // A same-origin browser GET omits Origin; the bearer token authenticates
    // the read, so an absent header is served rather than refused.
    const missingOrigin = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(missingOrigin.status, 200);
    assert.deepEqual(missingOrigin.body, { source: 'available', questions: [questionProjection(question.id)] });

    const listed = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, { source: 'available', questions: [questionProjection(question.id)] });
    // Only allowlisted question fields cross; no tool title or content.
    const wire = JSON.stringify(listed.body);
    assert.ok(!wire.includes('secret command text'));
    assert.ok(!wire.includes('Run a command'));

    const answered = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        commandId: 'answer-http-1',
        type: 'session-answer',
        params: { questionId: question.id, optionId: 'reject-once' },
      }),
    });
    assert.equal(answered.status, 200);
    assert.deepEqual(answered.body.receipt.outcome, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
    assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'reject-once' } });

    const empty = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.deepEqual(empty.body, { source: 'available', questions: [] });

    // The question path is read-only: it has no POST route.
    const write = await http(running.socketPath, '/api/transport/questions', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
      body: '{}',
    });
    assert.equal(write.status, 405);
    assert.equal(write.allow, 'GET');
  } finally {
    await running.close();
    await adapter.stop();
  }
});

test('PERMISSION-7: without an adapter the read surface reports unavailable, not success', async () => {
  const running = await startServer({
    sessionToken: TOKEN,
    transportStateDir: tmpdirFor('state'),
    transportCommands: [],
    now: () => NOW,
  });
  try {
    const response = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { source: 'unavailable', questions: [] });
  } finally {
    await running.close();
  }
});