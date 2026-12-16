// Capability disclosure for the five workbench surfaces (issue #94).
// Run: node --test tools/ghub-answer-disclosure.test.mjs
//
// Two disclosure surfaces answer different questions and must agree with
// reality when read together:
//
//   - the session projection names only the surfaces with no home anywhere;
//     every surface that moved to an owning route must move out of it (#84's
//     rule, applied to all five surfaces #47 named);
//   - the authenticated transport host reports the host-derived surfaces —
//     start, resume, interrupt, the policy layer and answer — as
//     unsupported / available-but-disabled / available from its configuration.
//
// The HTTP route is driven over a Unix socket, since a loopback bind is
// refused in this sandbox, matching the other transport suites.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransportHost } from './ghub-transport-host.mjs';
import { createAcpAdapter, createReplayPeer } from './ghub-transport-acp.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { unsupportedCapabilities } from './ghub-sessions.mjs';

const TOKEN = 'fixture-token';
const HOST = '127.0.0.1:7000';
const ORIGIN = `http://${HOST}`;
const adapter = createAcpAdapter({ peer: createReplayPeer({}) });
const peerWithoutRequests = createReplayPeer({
  responses: { initialize: { protocolVersion: 1, agentCapabilities: {} } },
});
delete peerWithoutRequests.onRequest;
const answerOnlyAdapter = createAcpAdapter({ peer: peerWithoutRequests });
const base = { stateRoot: '/fixture', token: TOKEN, adapter };

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `disclosure-${name}-`));
}

// --- static session projection ----------------------------------------------

test('DISCLOSURE-1: only a surface with no home anywhere is listed unsupported', () => {
  const unsupported = unsupportedCapabilities();
  // terminal attach is the single surface re-scoped rather than delivered.
  // start, interrupt/resume, the policy layer and answer are host-derived;
  // changes has its own authenticated read (#94).
  assert.deepEqual(unsupported.map(({ id }) => id), ['terminal']);
  for (const entry of unsupported) {
    assert.equal(entry.status, 'unsupported');
    assert.equal(typeof entry.label, 'string');
    assert.ok(entry.label.length > 0);
    // A re-scope states a reason; an unsupported surface without one would be
    // the unexplained silence this array exists to prevent.
    assert.ok(typeof entry.detail === 'string' && entry.detail.length > 0);
  }
});

// --- host-derived surfaces ---------------------------------------------------

test('DISCLOSURE-2: answer follows configured host, adapter method and enabled command', () => {
  const plainAdapter = { ...adapter, answerQuestion: undefined };
  for (const [options, status] of [
    [{ ...base, stateRoot: undefined, enabledCommands: ['session-answer'] }, 'unsupported'],
    [{ ...base, token: undefined, enabledCommands: ['session-answer'] }, 'unsupported'],
    [{ ...base, adapter: null, enabledCommands: ['session-answer'] }, 'unsupported'],
    [{ ...base, adapter: plainAdapter, enabledCommands: ['session-answer'] }, 'unsupported'],
    [base, 'available-but-disabled'],
    [{ ...base, enabledCommands: ['session-answer'] }, 'available'],
  ]) {
    assert.equal(createTransportHost(options).capabilities().answer, status);
  }
});

test('DISCLOSURE-3: start and resume follow the adapter method and the enabled command', () => {
  const caps = createTransportHost(base).capabilities();
  assert.equal(caps.start, 'available-but-disabled');
  assert.equal(caps.resume, 'available-but-disabled');
  const enabled = createTransportHost({ ...base, enabledCommands: ['session-start', 'session-resume'] }).capabilities();
  assert.equal(enabled.start, 'available');
  assert.equal(enabled.resume, 'available');
  // Without an adapter neither can be honoured, so neither is claimed.
  const none = createTransportHost({ ...base, adapter: null }).capabilities();
  assert.equal(none.start, 'unsupported');
  assert.equal(none.resume, 'unsupported');
});

test('DISCLOSURE-4: the policy layer exists whenever the host is configured', () => {
  assert.equal(createTransportHost(base).capabilities().policy, 'available');
  assert.equal(createTransportHost({ ...base, stateRoot: undefined }).capabilities().policy, 'unsupported');
});

test('permission-request disclosure follows the peer inbound-request handler, not answer availability', async () => {
  const noRequestHost = createTransportHost({ ...base, adapter: answerOnlyAdapter, enabledCommands: ['session-answer'] });
  const noRequest = noRequestHost.capabilities();
  assert.equal(noRequest.answer, 'available');
  assert.equal(noRequest.permissionRequests, 'unsupported');

  const withRequests = createTransportHost({ ...base, enabledCommands: ['session-answer'] }).capabilities();
  assert.equal(withRequests.answer, 'available');
  assert.equal(withRequests.permissionRequests, 'available');

  const unconfigured = createTransportHost({ ...base, stateRoot: undefined, enabledCommands: ['session-answer'] }).capabilities();
  assert.equal(unconfigured.answer, 'unsupported');
  assert.equal(unconfigured.permissionRequests, 'unsupported');

  const noAdapter = createTransportHost({ ...base, adapter: null, enabledCommands: ['session-answer'] }).capabilities();
  assert.equal(noAdapter.answer, 'unsupported');
  assert.equal(noAdapter.permissionRequests, 'unsupported');

  // The defect in issue #110: a peer without onRequest cannot create a
  // question, and the disclosure must say so even though answer is available.
  const peer = peerWithoutRequests;
  const adapter = answerOnlyAdapter;
  await adapter.start();
  await assert.rejects(
    () => peer.requestFromAgent('session/request_permission', {
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-1', title: 'Run a command' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    }),
    (error) => error.code === 'unsupported-request',
  );
  assert.deepEqual(adapter.pendingQuestions(), []);
  assert.equal(noRequestHost.capabilities().answer, 'available');
  await adapter.stop();
});

// --- authenticated route -----------------------------------------------------

async function startServer(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function http(socketPath, path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method: 'GET', headers: { host: HOST, ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error(`no response to GET ${path}`)));
    req.end();
  });
}

test('DISCLOSURE-5: the capabilities route reports host state and refuses unauthorized reads', async () => {
  const running = await startServer({
    sessionToken: TOKEN, transportAdapter: adapter, transportStateDir: tmpdirFor('state'),
  });
  try {
    assert.equal((await http(running.socketPath, '/api/transport/capabilities')).status, 401);
    assert.equal((await http(running.socketPath, '/api/transport/capabilities', {
      headers: { authorization: 'Bearer wrong' },
    })).status, 401);
    assert.equal((await http(running.socketPath, '/api/transport/capabilities', {
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:1' },
    })).status, 403);
    const response = await http(running.socketPath, '/api/transport/capabilities', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    // Only the surfaces this host owns: start, resume, interrupt, the
    // policy layer and answer. `changes` is an owned dashboard read and
    // `terminal` is disclosed by the session projection, so neither is
    // claimed or denied here (#84's rule, applied to all five).
    assert.deepEqual(response.body, {
      start: 'available-but-disabled',
      resume: 'available-but-disabled',
      interrupt: 'available-but-disabled',
      policy: 'available',
      answer: 'available-but-disabled',
      // Receiving permission requests is a separate fact from answering them
      // (#110): the replay peer carries an inbound-request handler, so this
      // transport can deliver an agent-initiated question.
      permissionRequests: 'available',
    });
  } finally {
    await running.close();
  }
});

// --- the dashboard copy ------------------------------------------------------

test('DISCLOSURE-6: the dashboard footnote names the route owners, not a stale slice', () => {
  const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
  const match = /<p class="panel-footnote">(Session states[^<]*)<code>\/api\/sessions\/changes<\/code>([^<]*)<\/p>/.exec(html);
  assert.ok(match, 'the sessions footnote must name the changes route');
  const text = `${match[1]} ${match[2]}`;
  // Terminal is the one surface the panel still calls unsupported.
  assert.match(text, /Terminal attach is unsupported/);
  // The host-derived surfaces are attributed to the transport host, not the
  // panel, so the copy does not claim a capability it cannot see.
  assert.match(text, /transport host/);
  assert.match(text, /start, interrupt, resume, the policy layer and answer/);
  // Answer capability is the transport host's to report; the panel must not
  // describe it as unsupported anywhere in the footnote (#84).
  assert.doesNotMatch(text, /answer[^.]*unsupported/i);
});
