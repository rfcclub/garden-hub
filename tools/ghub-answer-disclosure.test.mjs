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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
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

// The three host states are separate cases because each is its own scenario in
// the change spec: one combined case could not be cited as evidence for any one
// of them without the other two riding along.
test('DISCLOSURE-2: answer disclosure reports unsupported without a configured host, a token or an answer method', () => {
  const plainAdapter = { ...adapter, answerQuestion: undefined };
  // The reachable failure in issue #100: an adapter that can answer but cannot
  // be asked what to answer. It is legal under the seam's own validator, so
  // `available` here would promise a question id that can never be read.
  const cannotListAdapter = { ...adapter, pendingQuestions: undefined };
  // A declaration that is present but `false` is not a claim, and neither is an
  // absent one: duck-typing a function beside a silent adapter must not stand
  // in for the adapter stating that it can answer.
  const declaresFalseAdapter = {
    ...adapter,
    capabilities: { ...adapter.capabilities, methods: { ...adapter.capabilities.methods, 'session-answer': false } },
  };
  // The declaration is absent, not `false`: `validateCapabilities` requires a
  // boolean per declared method, so absence is the only way to say nothing.
  const declaresNothingMethods = { ...adapter.capabilities.methods };
  delete declaresNothingMethods['session-answer'];
  const declaresNothingAdapter = {
    ...adapter,
    capabilities: { ...adapter.capabilities, methods: declaresNothingMethods },
  };
  for (const options of [
    { ...base, stateRoot: undefined, enabledCommands: ['session-answer'] },
    { ...base, token: undefined, enabledCommands: ['session-answer'] },
    { ...base, adapter: null, enabledCommands: ['session-answer'] },
    { ...base, adapter: plainAdapter, enabledCommands: ['session-answer'] },
    { ...base, adapter: cannotListAdapter, enabledCommands: ['session-answer'] },
    { ...base, adapter: declaresFalseAdapter, enabledCommands: ['session-answer'] },
    { ...base, adapter: declaresNothingAdapter, enabledCommands: ['session-answer'] },
  ]) {
    assert.equal(createTransportHost(options).capabilities().answer, 'unsupported');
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

test('answer disclosure reports available-but-disabled while the answer command is disabled', () => {
  assert.equal(createTransportHost(base).capabilities().answer, 'available-but-disabled');
});

test('answer disclosure reports available when the answer command is enabled', () => {
  assert.equal(createTransportHost({ ...base, enabledCommands: ['session-answer'] }).capabilities().answer, 'available');
});

test('permission-request disclosure follows the peer inbound-request handler, not answer availability', async () => {
  const noRequestHost = createTransportHost({ ...base, adapter: answerOnlyAdapter, enabledCommands: ['session-answer'] });
  const noRequest = noRequestHost.capabilities();
  assert.equal(noRequest.answer, 'available');
  assert.equal(noRequest.permissionRequests, 'unsupported');

  const withRequests = createTransportHost({ ...base, enabledCommands: ['session-answer'] }).capabilities();
  assert.equal(withRequests.answer, 'available');
  assert.equal(withRequests.permissionRequests, 'available');

  // No peer is *unreachable* (#86): every command type is unsupported, and the
  // payload says so instead of leaving the operator to read a 503.
  const allUnsupported = {
    start: 'unsupported',
    resume: 'unsupported',
    interrupt: 'unsupported',
    policy: 'unsupported',
    answer: 'unsupported',
    permissionRequests: 'unsupported',
    commands: {
      'session-prompt': 'unsupported',
      'session-cancel': 'unsupported',
      'session-answer': 'unsupported',
      'session-start': 'unsupported',
      'session-resume': 'unsupported',
    },
  };
  const unconfigured = createTransportHost({ ...base, stateRoot: undefined, enabledCommands: ['session-answer'] }).capabilities();
  assert.deepEqual(unconfigured, allUnsupported);

  const noAdapter = createTransportHost({ ...base, adapter: null, enabledCommands: ['session-answer'] }).capabilities();
  // `noAdapter` still has a configured host (`stateRoot` + `token`), so the
  // host-owned policy layer remains available even without a peer.
  assert.deepEqual(noAdapter, { ...allUnsupported, policy: 'available' });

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

// One server, one route: the cases below drive it separately so a mapped
// scenario cites a case that is about that scenario alone.
async function withCapabilityRoute(options, action) {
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
    await action(get);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the capabilities route refuses a read without the correct bearer token', async () => {
  for (const options of [
    { transportAdapter: null, transportCommands: ['session-answer'] },
    { transportAdapter: adapter },
    { transportAdapter: adapter, transportCommands: ['session-answer'] },
  ]) {
    await withCapabilityRoute(options, async (get) => {
      assert.equal((await get()).status, 401, 'a read with no token is unauthorized');
      assert.equal((await get({ authorization: 'Bearer wrong' })).status, 401, 'a read with the wrong token is unauthorized');
    });
  }
});

test('an authenticated capabilities read reports host state and rejects a foreign origin', async () => {
  for (const [options, expected] of [
    [{ transportAdapter: null, transportCommands: ['session-answer'] }, 'unsupported'],
    [{ transportAdapter: adapter }, 'available-but-disabled'],
    [{ transportAdapter: adapter, transportCommands: ['session-answer'] }, 'available'],
  ]) {
    await withCapabilityRoute(options, async (get) => {
      assert.equal((await get({ authorization: `Bearer ${base.token}`, origin: 'http://127.0.0.1:1' })).status, 403);
      const response = await get({ authorization: `Bearer ${base.token}` });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, {
        start: expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
        resume: expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
        interrupt: expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
        policy: 'available',
        answer: expected,
        permissionRequests: expected === 'unsupported' ? 'unsupported' : 'available',
        commands: {
          'session-prompt': expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
          'session-cancel': expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
          'session-answer': expected,
          'session-start': expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
          'session-resume': expected === 'unsupported' ? 'unsupported' : 'available-but-disabled',
        },
      });
    });
  }
});

// --- the dashboard copy ------------------------------------------------------

test('DISCLOSURE-6: the dashboard footnote names the route owners, not a stale slice', () => {
  const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html);
  try {
    const text = dom.window.document.querySelector('.sessions-panel .panel-footnote').textContent;
    assert.match(text, /Terminal attach is unsupported/);
    assert.match(text, /\/api\/sessions\/changes/);
    assert.match(text, /transport host/);
    assert.match(text, /start, interrupt, resume, the policy layer and answer/);
    assert.doesNotMatch(text, /answer[^.]*unsupported/i);
  } finally { dom.window.close(); }
});

// --- two layers: function-level state vs HTTP-level refusal (issue #97) ------

function socketGet(socketPath, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, headers: { host: '127.0.0.1:7000', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error(`no response to GET ${path}`)));
    req.end();
  });
}

test('DISCLOSURE-97-1: an unconfigured host is refused over HTTP before any function-level vocabulary', async () => {
  // Two layers ask two different questions. `capabilities()` answers "can this
  // host act", so an unconfigured host reports `unsupported`; `listQuestions()`
  // answers "was this read available", so it reports `source: "unavailable"`
  // when there is no adapter to read. Neither vocabulary is observable over
  // HTTP for an unconfigured host: the read is refused with 503 first.
  const unconfigured = createTransportHost({ token: 'fixture-token', adapter, enabledCommands: ['session-answer'] });
  assert.equal(unconfigured.configured, false);
  assert.deepEqual(unconfigured.capabilities(), {
    start: 'unsupported',
    resume: 'unsupported',
    interrupt: 'unsupported',
    policy: 'unsupported',
    answer: 'unsupported',
    permissionRequests: 'unsupported',
    // #86 names every command type's state beside `answer`, so the function
    // level still reports one vocabulary: `unsupported`, because no peer exists.
    commands: {
      'session-prompt': 'unsupported',
      'session-cancel': 'unsupported',
      'session-answer': 'unsupported',
      'session-start': 'unsupported',
      'session-resume': 'unsupported',
    },
  });
  assert.deepEqual(unconfigured.listReceipts(), { source: 'unavailable', receipts: [] });
  assert.deepEqual(createTransportHost({}).listQuestions(), {
    source: 'unavailable', questions: [], dropped: 0, incomplete_reasons: [],
  });

  const dir = mkdtempSync(join(tmpdir(), 'answer-layers-'));
  const socketPath = join(dir, 's');
  const server = createDashboardServer({ transportAdapter: adapter, transportCommands: ['session-answer'] });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    for (const path of ['/api/transport/capabilities', '/api/transport/questions', '/api/transport/commands']) {
      const refusal = await socketGet(socketPath, path);
      assert.equal(refusal.status, 503, `${path} must refuse an unconfigured host`);
      assert.deepEqual(refusal.body, { error: 'Transport commands unavailable' });
    }
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DISCLOSURE-97-2: the docs name both layers and list every transport route', () => {
  const readme = ['../docs/workbench.md', '../docs/dashboard.md']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n');
  for (const route of [
    'GET /api/transport/capabilities',
    'GET /api/transport/questions',
    'GET /api/transport/commands',
    'GET /api/transport/commands/<id>',
    'POST /api/transport/commands',
  ]) {
    assert.ok(readme.includes(route), `README must list ${route} with the transport routes`);
  }
  // The 503 refusal, not the capability vocabulary, is what an unconfigured
  // host shows on the wire; both layers are named, and neither is described as
  // the other.
  assert.match(readme, /`503`[^\n]*\{"error":"Transport commands unavailable"\}/);
  assert.match(readme, /function level/i);
  assert.match(readme, /unconfigured host reports\s+`\{ "answer": "unsupported", "permissionRequests": "unsupported" \}`/);
  assert.match(readme, /source: "unavailable"/);
  // The decision is stated, not implied: the capability keeps its own word.
  assert.match(readme, /capabilities\(\)` keeps `unsupported`/);
  // Origin is not one rule for both directions: a write has no "when
  // present", so the README must say a missing Origin is refused there.
  assert.match(readme, /a read also accepts an exact origin when it sends one, and a write requires one/i);
  assert.match(readme, /Writes\*\* \(`POST \/api\/transport\/commands`\) have no "when present"/);
  assert.match(readme, /A missing `Origin` is refused with `403`/);
});

test('execute refuses session-answer whenever capabilities() reports unsupported (#139)', async () => {
  const headers = { authorization: `Bearer ${base.token}`, origin: 'http://127.0.0.1:47820' };
  const hostHeader = '127.0.0.1:47820';

  const makeStub = (over = {}) => {
    let answered = false;
    const stub = {
      ...adapter,
      pendingQuestions: () => [],
      answerQuestion: () => {
        answered = true;
        return { ok: true };
      },
      ...over,
    };
    return { stub, wasAnswered: () => answered };
  };

  const declaresNothingMethods = { ...adapter.capabilities.methods };
  delete declaresNothingMethods['session-answer'];

  const cases = [
    makeStub({ answerQuestion: undefined }),
    makeStub({ pendingQuestions: undefined }),
    makeStub({
      capabilities: { ...adapter.capabilities, methods: { ...adapter.capabilities.methods, 'session-answer': false } },
    }),
    makeStub({ capabilities: { ...adapter.capabilities, methods: declaresNothingMethods } }),
  ];

  const dir = mkdtempSync(join(tmpdir(), 'answer-exec-parity-'));
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const { stub, wasAnswered } = cases[i];
      const host = createTransportHost({
        stateRoot: join(dir, `case-${i}`),
        token: base.token,
        adapter: stub,
        enabledCommands: ['session-answer'],
      });
      assert.equal(host.capabilities().answer, 'unsupported');
      await assert.rejects(
        () => host.execute({
          headers,
          host: hostHeader,
          commandId: `cmd-${i}`,
          type: 'session-answer',
          params: { questionId: 'q-1', optionId: 'allow-once' },
        }),
        (err) => err?.status === 503 && /cannot answer questions/i.test(err.message),
      );
      assert.equal(wasAnswered(), false, `adapter ${i} must not receive answerQuestion when unsupported`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
