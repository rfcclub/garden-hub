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
import {
  MAX_PENDING_QUESTIONS, MAX_QUESTION_OPTION_NAME, MAX_QUESTION_OPTIONS,
  createAcpAdapter, createReplayPeer,
} from './ghub-transport-acp.mjs';
import {
  MAX_QUESTION_RESPONSE_BYTES, TransportHostError, createTransportHost,
} from './ghub-transport-host.mjs';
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

test('PERMISSION-1c: a question with no session provenance is never cancelled by a turn ending', async () => {
  let sessionCount = 0;
  const turn = deferred();
  const peer = replayPeer({
    responses: {
      'session/new': () => ({ sessionId: `sess-${++sessionCount}` }),
      'session/prompt': () => turn.promise,
    },
  });
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});

  // Two sessions are open, so an unnamed question has no provenance and no
  // turn can be attributed to it. sess-2's turn ending must therefore leave it
  // pending: cancelling it would be cancelling a question that may belong to
  // the other session's still-live turn.
  const { sessionId: _omitted, ...unnamedParams } = PERMISSION_PARAMS;
  const prompt = adapter.request('session/prompt', { sessionId: 'sess-2' });
  const response = askPermission(peer, unnamedParams);
  const [question] = adapter.pendingQuestions();
  assert.equal(question.sessionId, null, 'the question names no session');

  turn.resolve({ stopReason: 'end_turn' });
  await prompt;

  assert.equal(adapter.pendingQuestions().length, 1, 'an unattributed question outlives another session\'s turn end');
  adapter.answerQuestion(question.id, 'allow-once');
  assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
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
    dropped: 0,
    incomplete_reasons: [],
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
  assert.deepEqual(host.listQuestions(), {
    source: 'available', questions: [], dropped: 0, incomplete_reasons: [],
  });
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
    assert.deepEqual(missingOrigin.body, {
      source: 'available', questions: [questionProjection(question.id)], dropped: 0, incomplete_reasons: [],
    });

    const listed = await http(running.socketPath, '/api/transport/questions', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN },
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, {
      source: 'available', questions: [questionProjection(question.id)], dropped: 0, incomplete_reasons: [],
    });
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
    assert.deepEqual(empty.body, {
      source: 'available', questions: [], dropped: 0, incomplete_reasons: [],
    });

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
    assert.deepEqual(response.body, {
      source: 'unavailable', questions: [], dropped: 0, incomplete_reasons: [],
    });
  } finally {
    await running.close();
  }
});
// --- a question lives only as long as the turn that asked it (issue #83) -----
//
// The pending store was bound to `stop()`, not to the turn or the connection
// that asked the question. So a question stayed answerable after its turn
// ended, after the hub cancelled the turn, and after the harness dropped — and
// a dropped harness still reported `working`. These pin the lifecycle: the
// question resolves as cancelled when its turn ends, when the peer closes, and
// it leaves `pendingQuestions()` in the same breath. Only the protocol's own
// turn end counts: a `session/cancel` that the harness has not confirmed is a
// request, not an outcome.

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('PERMISSION-12: a question is cancelled when its turn ends normally', async () => {
  const turn = deferred();
  const peer = replayPeer({ responses: { 'session/prompt': () => turn.promise } });
  const adapter = await startedAdapter(peer);

  const prompt = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();
  assert.ok(question, 'a question asked during a turn is pending');

  turn.resolve({ stopReason: 'end_turn' });
  await prompt;

  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(adapter.pendingQuestions(), [], 'the question left the store with its turn');
  assert.throws(
    () => adapter.answerQuestion(question.id, 'allow-once'),
    (error) => error instanceof TransportError && error.code === 'unknown-question',
  );
  await adapter.stop();
});

test('PERMISSION-13: a question is cancelled when the hub cancels the turn, but not before the harness confirms', async () => {
  const turn = deferred();
  const peer = replayPeer({ responses: { 'session/prompt': () => turn.promise } });
  const adapter = await startedAdapter(peer);

  const prompt = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();

  // Asking the harness to cancel is a request. The turn is still alive until
  // the harness answers, so the question must still be answerable here.
  adapter.send('session/cancel', { sessionId: 'sess-1' });
  assert.equal(adapter.pendingQuestions().length, 1, 'an unconfirmed cancel does not end the turn');
  assert.deepEqual(adapter.answerQuestion(question.id, 'reject-once'), {
    outcome: { outcome: 'selected', optionId: 'reject-once' },
  });
  await response;

  // A second turn, this time cancelled by the harness.
  const cancelledTurn = deferred();
  const cancelledPeer = replayPeer({ responses: { 'session/prompt': () => cancelledTurn.promise } });
  const cancelledAdapter = await startedAdapter(cancelledPeer);
  const cancelledPrompt = cancelledAdapter.request('session/prompt', { sessionId: 'sess-1' });
  const cancelledResponse = askPermission(cancelledPeer);
  assert.equal(cancelledAdapter.pendingQuestions().length, 1);
  cancelledAdapter.send('session/cancel', { sessionId: 'sess-1' });
  cancelledTurn.resolve({ stopReason: 'cancelled' });
  await cancelledPrompt;
  assert.deepEqual(await cancelledResponse, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(cancelledAdapter.pendingQuestions(), []);

  turn.resolve({ stopReason: 'end_turn' });
  await prompt;
  await adapter.stop();
  await cancelledAdapter.stop();
});

test('PERMISSION-14: a dropped peer cancels every question and stops claiming it is working', async () => {
  const turn = deferred();
  const peer = replayPeer({ responses: { 'session/prompt': () => turn.promise } });
  const adapter = await startedAdapter(peer);

  const prompt = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const response = askPermission(peer);
  assert.equal(adapter.pendingQuestions().length, 1);
  assert.equal(adapter.diagnostics().status, 'working');

  peer.close();

  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(adapter.pendingQuestions(), [], 'a dropped harness leaves no answerable question');
  const after = adapter.diagnostics();
  assert.equal(after.status, 'failed', 'a dropped peer is not a working adapter');
  assert.notEqual(after.status, 'working');
  assert.equal(after.started, false);
  // The turn cannot still be in flight either: the prompt never resolves, so
  // the turn is over as far as this adapter can observe.
  turn.resolve({ stopReason: 'end_turn' });
  await prompt.catch(() => {});
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-15: one turn ending leaves another turn\'s question answerable', async () => {
  let turnCount = 0;
  const turns = new Map();
  const peer = replayPeer({
    responses: {
      'session/new': () => ({ sessionId: `sess-${++turnCount}` }),
      'session/prompt': (params) => turns.get(params.sessionId).promise,
    },
  });
  const adapter = await startedAdapter(peer);
  await adapter.request('session/new', {});

  for (const id of ['sess-1', 'sess-2']) turns.set(id, deferred());
  const first = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const second = adapter.request('session/prompt', { sessionId: 'sess-2' });

  const askFirst = askPermission(peer, { ...PERMISSION_PARAMS, sessionId: 'sess-1' });
  const askSecond = askPermission(peer, { ...PERMISSION_PARAMS, sessionId: 'sess-2' });
  assert.equal(adapter.pendingQuestions().length, 2);

  turns.get('sess-1').resolve({ stopReason: 'end_turn' });
  await first;

  const remaining = adapter.pendingQuestions();
  assert.equal(remaining.length, 1, 'only the finished turn\'s question is gone');
  assert.equal(remaining[0].sessionId, 'sess-2');
  assert.deepEqual(await askFirst, { outcome: { outcome: 'cancelled' } });

  adapter.answerQuestion(remaining[0].id, 'allow-once');
  assert.deepEqual(await askSecond, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  turns.get('sess-2').resolve({ stopReason: 'end_turn' });
  await second;
  await adapter.stop();
});

test('PERMISSION-16: a question asked outside any turn has no turn to end, and stop still cancels it', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  // No prompt is in flight, so there is no turn this question can be bound to.
  // It is kept (the adapter does not invent a turn) and it is ended only by
  // stop() or a dropped transport.
  const response = askPermission(peer);
  assert.equal(adapter.pendingQuestions().length, 1);
  assert.equal(adapter.diagnostics().started, true, 'an unattributed question does not end the adapter');

  await adapter.stop();
  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-17: a failed prompt ends its turn, so a stale question cannot outlive it', async () => {
  const peer = replayPeer({
    responses: {
      'session/prompt': async () => {
        throw new TransportError('replay-missing', 'harness died mid-turn');
      },
    },
  });
  const adapter = await startedAdapter(peer);

  // The question arrives while the prompt is in flight, then the prompt itself
  // fails: the turn is over either way.
  const prompt = adapter.request('session/prompt', { sessionId: 'sess-1' });
  prompt.catch(() => {});
  const response = askPermission(peer).catch(() => null);
  assert.equal(adapter.pendingQuestions().length, 1);

  await assert.rejects(() => prompt);
  assert.deepEqual(adapter.pendingQuestions(), [], 'a turn that failed is still a turn that ended');
  await adapter.stop();
  await response;
});

test('PERMISSION-18: an ordered stop reports stopped, not failed, and the close it causes is not a drop', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  const response = askPermission(peer);
  assert.equal(adapter.pendingQuestions().length, 1);

  // stop() closes the peer on purpose. The replay peer fires onClose from
  // close(), so this exercises the exact ordering a real peer would produce.
  await adapter.stop();

  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  const diagnostics = adapter.diagnostics();
  assert.equal(diagnostics.status, 'stopped', 'an ordered shutdown is not a dropped harness');
  assert.notEqual(diagnostics.status, 'failed');
  assert.equal(diagnostics.started, false);
  assert.deepEqual(adapter.pendingQuestions(), []);
});

test('PERMISSION-19: a peer that cannot signal a close still works, and stop still ends its questions', async () => {
  // An older transport: no onClose at all. The adapter must accept it and fall
  // back to stop() as the only ending, rather than refusing to start.
  const peer = replayPeer();
  delete peer.onClose;
  const adapter = await startedAdapter(peer);
  assert.equal(adapter.diagnostics().started, true, 'a peer without onClose is still a usable transport');

  const prompt = adapter.request('session/prompt', { sessionId: 'sess-1' });
  const response = askPermission(peer);
  assert.equal(adapter.pendingQuestions().length, 1);

  await adapter.stop();
  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  prompt.catch(() => {});
});

test('PERMISSION-20: a restarted adapter treats the next drop as a drop, not as already handled', async () => {
  // A restart over the same peer is a new connection: the first drop must not
  // latch a flag that makes the second drop silent. Without the reset, the
  // adapter reproduces #83 exactly — a pending question on a dead harness and a
  // status still reading `working`.
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  peer.close();
  assert.equal(adapter.diagnostics().status, 'failed');

  peer.reconnect();
  await adapter.start();
  await adapter.request('session/new', {});
  assert.equal(adapter.diagnostics().status, 'working');

  const response = askPermission(peer);
  const [question] = adapter.pendingQuestions();
  assert.ok(question, 'a question asked after the restart is pending');

  peer.close();

  assert.deepEqual(await response, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(adapter.pendingQuestions(), [], 'the second drop ends its questions too');
  const after = adapter.diagnostics();
  assert.equal(after.status, 'failed');
  assert.notEqual(after.status, 'working');
  assert.equal(after.started, false);
  assert.throws(
    () => adapter.answerQuestion(question.id, 'allow-once'),
    (error) => error instanceof TransportError && error.code === 'unknown-question',
  );
});


// --- bounds on the pending store and the read projection (issue #82) ---------
//
// Neither the store nor the read route had a bound: an agent asking more
// questions than the owner could answer accumulated them, and one question
// carrying many options amplified into a multi-megabyte response. These pin a
// bound at both ends, and pin that a projection which cannot return everything
// says what it withheld instead of growing silently — the discipline #72
// established for the event log.

function manyOptions(count) {
  return Array.from({ length: count }, (_, index) => ({
    optionId: `opt-${index}`,
    name: `Option ${index} `.padEnd(MAX_QUESTION_OPTION_NAME, 'x'),
    kind: 'allow_once',
  }));
}

test('PERMISSION-8: the pending store is bounded and refuses instead of accumulating', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  // The inbound handler registers a question synchronously, so the store's
  // length after an attempt says which of the two things happened.
  let held = 0;
  let refused = null;
  for (let i = 0; i < 200 && refused === null; i += 1) {
    const attempt = askPermission(peer);
    attempt.catch(() => {});
    const now = adapter.pendingQuestions().length;
    if (now === held + 1) held = now;
    else if (now === held) refused = attempt;
    else assert.fail(`the store changed by more than one: ${held} -> ${now}`);
  }

  assert.ok(held > 0, 'the store accepts questions until it is full');
  assert.ok(held <= MAX_PENDING_QUESTIONS, `the store must hold at most ${MAX_PENDING_QUESTIONS}, held ${held}`);
  assert.ok(refused !== null, 'the store must refuse once full rather than accumulate');
  await assert.rejects(
    () => refused,
    (error) => error instanceof TransportError && error.code === 'too-many-questions',
  );
  assert.equal(adapter.pendingQuestions().length, held, 'a refused question is not queued');
  await adapter.stop();
});

test('PERMISSION-9: one question cannot carry an unbounded number of options', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  const attempt = askPermission(peer, { ...PERMISSION_PARAMS, options: manyOptions(MAX_QUESTION_OPTIONS + 1) });
  attempt.catch(() => {});
  assert.deepEqual(adapter.pendingQuestions(), [], 'an over-wide question is refused before it is queued');
  await assert.rejects(
    () => attempt,
    (error) => error instanceof TransportError && error.code === 'invalid-request',
  );

  // A question within the bound is accepted and keeps every option it offered.
  const accepted = askPermission(peer, { ...PERMISSION_PARAMS, options: manyOptions(MAX_QUESTION_OPTIONS) });
  const [question] = adapter.pendingQuestions();
  assert.equal(question.options.length, MAX_QUESTION_OPTIONS);
  adapter.answerQuestion(question.id, 'opt-0');
  await accepted;
  await adapter.stop();
});

test('PERMISSION-10: the read projection is bounded and reports what it withheld', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  // Fill the store with questions wide enough that a whole projection cannot
  // fit the response bound.
  const asked = [];
  while (adapter.pendingQuestions().length < MAX_PENDING_QUESTIONS) {
    const attempt = askPermission(peer, { ...PERMISSION_PARAMS, options: manyOptions(MAX_QUESTION_OPTIONS) });
    attempt.catch(() => {});
    asked.push(attempt);
    if (adapter.pendingQuestions().length !== asked.length) break;
  }
  assert.ok(adapter.pendingQuestions().length >= 2, 'enough pending questions to exceed the bound');

  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-answer'],
    adapter,
    now: () => NOW,
  });

  const page = host.listQuestions();
  assert.equal(page.source, 'available');
  assert.ok(page.questions.length > 0, 'a bounded page still returns questions');
  // The bound is on the body that leaves the host, so it is the whole envelope
  // that has to fit -- not the sum of its parts. Measuring the array alone is
  // what let the first version of this bound overshoot by the envelope's own
  // bytes once `dropped` was counted.
  const wire = Buffer.byteLength(JSON.stringify(page));
  assert.ok(wire <= MAX_QUESTION_RESPONSE_BYTES, `the page must fit its budget, got ${wire} bytes`);
  assert.equal(
    page.questions.length + page.dropped,
    adapter.pendingQuestions().length,
    'every pending question is either returned or counted as dropped',
  );
  assert.ok(page.dropped > 0, 'the questions that do not fit are counted, not hidden');
  assert.deepEqual(page.incomplete_reasons, ['response-byte-limit']);
  await adapter.stop();
});

test('PERMISSION-10b: a single question wider than the budget is still returned whole and counted', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  // One question carrying the widest option set the seam admits.
  const response = askPermission(peer, { ...PERMISSION_PARAMS, options: manyOptions(MAX_QUESTION_OPTIONS) });
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-answer'],
    adapter,
    now: () => NOW,
  });

  const belowBudget = host.listQuestions({ maxBytes: 1 });
  assert.equal(belowBudget.questions.length, 1, 'a page never hides the only question it has');
  assert.equal(belowBudget.dropped, 0);
  assert.deepEqual(belowBudget.incomplete_reasons, []);
  assert.ok(
    Buffer.byteLength(JSON.stringify(belowBudget)) > 1,
    'that question genuinely exceeds the budget it was measured against',
  );

  // With a budget smaller than the store but big enough for one question, the
  // page still reports what it left behind.
  const second = askPermission(peer, { ...PERMISSION_PARAMS, options: manyOptions(MAX_QUESTION_OPTIONS) });
  second.catch(() => {});
  const oneFits = host.listQuestions({ maxBytes: Buffer.byteLength(JSON.stringify(belowBudget)) });
  assert.equal(oneFits.questions.length, 1);
  assert.ok(oneFits.dropped >= 1, 'the question that did not fit is counted');
  assert.deepEqual(oneFits.incomplete_reasons, ['response-byte-limit']);

  adapter.answerQuestion(belowBudget.questions[0].id, 'opt-0');
  await response;
  await adapter.stop();
});

test('PERMISSION-10c: a page that exactly fills its budget is not shrunk by a byte', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);

  // Three narrow questions: a page of all three fits the default bound, so the
  // byte total of the whole page is a real budget rather than a truncated one.
  const asked = [];
  for (let index = 0; index < 3; index += 1) {
    const attempt = askPermission(peer, {
      ...PERMISSION_PARAMS,
      toolCall: { toolCallId: `call-${index}`, title: 'Run a command', content: 'x' },
    });
    attempt.catch(() => {});
    asked.push(attempt);
  }
  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-answer'],
    adapter,
    now: () => NOW,
  });

  const whole = host.listQuestions();
  assert.equal(whole.questions.length, 3, 'all three fit the default bound');
  assert.equal(whole.dropped, 0);
  // The budget is the body that leaves the host, so the exact byte total of
  // this page is the smallest bound that must still return all of it. A fit
  // test that reserves one byte too many -- `>= maxBytes` for `> maxBytes` --
  // silently shrinks every page at its own boundary, and no test that only
  // asserts `<= budget` notices.
  const exact = Buffer.byteLength(JSON.stringify(whole));

  const atExact = host.listQuestions({ maxBytes: exact });
  assert.equal(atExact.questions.length, 3, `a page exactly at its budget must be returned whole`);
  assert.equal(atExact.dropped, 0);
  assert.equal(Buffer.byteLength(JSON.stringify(atExact)), exact);

  const oneShort = host.listQuestions({ maxBytes: exact - 1 });
  assert.equal(oneShort.questions.length, 2, 'one byte short of the budget admits one question fewer');
  assert.equal(oneShort.dropped, 1);
  assert.deepEqual(oneShort.incomplete_reasons, ['response-byte-limit']);
  assert.equal(oneShort.questions.length + oneShort.dropped, 3);

  for (const question of whole.questions) adapter.answerQuestion(question.id, 'allow-once');
  await Promise.allSettled(asked);
  await adapter.stop();
});

test('PERMISSION-11: a projection that fits reports nothing dropped', async () => {
  const peer = replayPeer();
  const adapter = await startedAdapter(peer);
  const response = askPermission(peer);

  const host = createTransportHost({
    stateRoot: tmpdirFor('state'),
    token: TOKEN,
    enabledCommands: ['session-answer'],
    adapter,
    now: () => NOW,
  });
  const page = host.listQuestions();
  assert.equal(page.dropped, 0);
  assert.deepEqual(page.incomplete_reasons, []);
  assert.equal(page.questions.length, 1);

  adapter.answerQuestion(page.questions[0].id, 'allow-once');
  await response;
  await adapter.stop();
});
