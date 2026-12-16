import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { createTransportHost } from './ghub-transport-host.mjs';
import { createAcpAdapter, createReplayPeer } from './ghub-transport-acp.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { unsupportedCapabilities } from './ghub-sessions.mjs';

const adapter = createAcpAdapter({ peer: createReplayPeer({}) });
const peerWithoutRequests = createReplayPeer({
  responses: { initialize: { protocolVersion: 1, agentCapabilities: {} } },
});
delete peerWithoutRequests.onRequest;
const answerOnlyAdapter = createAcpAdapter({ peer: peerWithoutRequests });
const base = { stateRoot: '/fixture', token: 'fixture-token', adapter };

test('answer disclosure follows configured host, adapter method and enabled command', () => {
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

test('permission-request disclosure follows the peer inbound-request handler, not answer availability', async () => {
  const noRequestHost = createTransportHost({ ...base, adapter: answerOnlyAdapter, enabledCommands: ['session-answer'] });
  const noRequest = noRequestHost.capabilities();
  assert.equal(noRequest.answer, 'available');
  assert.equal(noRequest.permissionRequests, 'unsupported');

  const withRequests = createTransportHost({ ...base, enabledCommands: ['session-answer'] }).capabilities();
  assert.equal(withRequests.answer, 'available');
  assert.equal(withRequests.permissionRequests, 'available');

  const unconfigured = createTransportHost({ ...base, stateRoot: undefined, enabledCommands: ['session-answer'] }).capabilities();
  assert.deepEqual(unconfigured, { answer: 'unsupported', permissionRequests: 'unsupported' });

  const noAdapter = createTransportHost({ ...base, adapter: null, enabledCommands: ['session-answer'] }).capabilities();
  assert.deepEqual(noAdapter, { answer: 'unsupported', permissionRequests: 'unsupported' });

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

test('static unsupported capabilities do not assert answer', () => {
  assert.deepEqual(unsupportedCapabilities().map(({ id }) => id).sort(), ['changes', 'interrupt', 'terminal']);
});

test('authenticated transport capability route reports host state and refuses unauthorized reads', async () => {
  for (const [options, expected] of [
    [{ transportAdapter: null, transportCommands: ['session-answer'] }, 'unsupported'],
    [{ transportAdapter: adapter }, 'available-but-disabled'],
    [{ transportAdapter: adapter, transportCommands: ['session-answer'] }, 'available'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'answer-disclosure-'));
    const server = createDashboardServer({ sessionToken: base.token, transportStateDir: dir, ...options });
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const port = server.address().port;
      const get = (headers = {}) => new Promise((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path: '/api/transport/capabilities', headers }, (res) => {
          let text = ''; res.on('data', (chunk) => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject); req.end();
      });
      assert.equal((await get()).status, 401);
      assert.equal((await get({ authorization: 'Bearer wrong' })).status, 401);
      assert.equal((await get({ authorization: `Bearer ${base.token}`, origin: 'http://127.0.0.1:1' })).status, 403);
      const response = await get({ authorization: `Bearer ${base.token}` });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, {
        answer: expected,
        permissionRequests: expected === 'unsupported' ? 'unsupported' : 'available',
      });
    } finally {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('dashboard renders an honest answer disclosure', () => {
  const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html);
  try {
    const text = dom.window.document.querySelector('.sessions-panel .panel-footnote').textContent;
    assert.match(text, /answer.*not reported.*dashboard/i);
    assert.doesNotMatch(text, /answer.*unsupported/i);
  } finally { dom.window.close(); }
});