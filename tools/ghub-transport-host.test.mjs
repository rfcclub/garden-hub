// Transport host: command types, start, interrupt and honest refusal
// (issue #94). Run: node --test tools/ghub-transport-host.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TransportError } from './ghub-transport.mjs';
import { TransportHostError, createTransportHost, checkExactOrigin } from './ghub-transport-host.mjs';

const TOKEN = 'fixture-transport-token';
const HOST = '127.0.0.1:7000';
const ORIGIN = `http://${HOST}`;
const NOW = new Date('2026-12-13T10:00:00.000Z');

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ght-${name}-`));
}

function configuredStateRoot(name) {
  const stateRoot = tmpdirFor(name);
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateRoot, 'transport-commands.json'), JSON.stringify({ version: 1, receipts: {} }), 'utf8');
  return stateRoot;
}

const FAKE_CAPABILITIES = {
  options: { 'multi-session': true, 'session-cancel': true },
  methods: { initialize: true, 'session-new': true, 'session-prompt': true, 'session-cancel': true, 'session-update': true, 'session-request-permission': true, 'session-load': true },
};

function fakeAdapter(overrides = {}) {
  return {
    capabilities: FAKE_CAPABILITIES,
    async start() {},
    async stop() {},
    async request(method, params) {
      if (method === 'session/new') return { sessionId: 'sess-1' };
      if (method === 'session/load') throw new Error('unknown session');
      return {};
    },
    async send() {},
    onEvent() {},
    onStatus() {},
    async answerQuestion() { return {}; },
    diagnostics() { return {}; },
    ...overrides,
  };
}

// --- command types and honest refusal ---------------------------------------

test('HOST-1: session-start is unsupported when no adapter is wired', () => {
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('types'), enabledCommands: ['session-start'], adapter: null, now: () => NOW });
  assert.ok(host.capabilities().start === 'unsupported');
  assert.deepEqual(host.enabledCommands, ['session-start']);
});

test('HOST-2: session-resume is unsupported when no adapter is wired', () => {
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('types'), enabledCommands: ['session-resume'], adapter: null, now: () => NOW });
  assert.ok(host.capabilities().resume === 'unsupported');
  assert.deepEqual(host.enabledCommands, ['session-resume']);
});

test('HOST-3: disabled command type is refused', async () => {
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('types'), enabledCommands: [], adapter: null, now: () => NOW });
  await assert.rejects(() => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-1', type: 'session-start' }), (error) => error instanceof TransportHostError && error.status === 403 && error.message === 'Command type is disabled');
});

test('HOST-4: start without adapter fails closed with 503 naming missing peer', async () => {
  const stateRoot = configuredStateRoot('start-refused');
  const host = createTransportHost({ token: TOKEN, stateRoot, enabledCommands: ['session-start'], adapter: null, now: () => NOW });
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-start-1', type: 'session-start', params: {} }),
    (error) => error instanceof TransportHostError && error.status === 503 && error.message === 'No transport peer configured',
  );
});

test('HOST-5: interrupt without adapter fails closed with 503 naming missing peer', async () => {
  const stateRoot = configuredStateRoot('cancel-refused');
  const host = createTransportHost({ token: TOKEN, stateRoot, enabledCommands: ['session-cancel'], adapter: null, now: () => NOW });
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-cancel-1', type: 'session-cancel', params: { sessionId: 'sess-1' } }),
    (error) => error instanceof TransportHostError && error.status === 503 && error.message === 'No transport peer configured',
  );
});

// --- start command with a live adapter --------------------------------------

test('HOST-6: start delegates to adapter.request with session/new', async () => {
  const adapter = fakeAdapter({
    async request(method, params) {
      assert.equal(method, 'session/new');
      assert.deepEqual(params, { label: 'example' });
      return { sessionId: 'sess-new-1' };
    },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('start-live'), enabledCommands: ['session-start'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-start-live', type: 'session-start', params: { label: 'example' } });
  assert.deepEqual(receipt.outcome, { sessionId: 'sess-new-1' });
});

test('HOST-7: start with empty params still delegates', async () => {
  const adapter = fakeAdapter({
    async request(method) { return { sessionId: 'sess-empty' }; },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('start-empty'), enabledCommands: ['session-start'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-start-empty', type: 'session-start' });
  assert.deepEqual(receipt.outcome, { sessionId: 'sess-empty' });
});

// --- resume command with unknown session ------------------------------------

test('HOST-8: resume reports unknown when the adapter cannot resume', async () => {
  const adapter = fakeAdapter({
    async request(method, params) {
      assert.equal(method, 'session/load');
      throw new Error('unknown session');
    },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('resume-unknown'), enabledCommands: ['session-resume'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-resume-1', type: 'session-resume', params: { sessionId: 'missing' } });
  assert.equal(receipt.outcome.status, 'unknown');
  assert.equal(receipt.outcome.reason, 'not-found');
  assert.equal(receipt.outcome.message, 'unknown session');
  assert.equal(receipt.recorded_at, NOW.toISOString());
});

test('HOST-8b: resume reports the harness session when it can honour it', async () => {
  const adapter = fakeAdapter({
    async request(method, params) {
      assert.equal(method, 'session/load');
      assert.deepEqual(params, { sessionId: 'sess-known' });
      return { sessionId: 'sess-known' };
    },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('resume-live'), enabledCommands: ['session-resume'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-resume-ok', type: 'session-resume', params: { sessionId: 'sess-known' } });
  assert.deepEqual(receipt.outcome, { sessionId: 'sess-known' });
});

test('HOST-8c: resume reports rpc-error rejections as unknown while preserving local transport failures', async () => {
  const rpcAdapter = fakeAdapter({
    async request(method) {
      assert.equal(method, 'session/load');
      throw new TransportError('rpc-error', 'unknown session');
    },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('resume-rpc'), enabledCommands: ['session-resume'], adapter: rpcAdapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-resume-rpc', type: 'session-resume', params: { sessionId: 'missing' } });
  assert.equal(receipt.outcome.status, 'unknown');
  assert.equal(receipt.outcome.reason, 'not-found');
  assert.equal(receipt.outcome.message, 'unknown session');

  const brokenAdapter = fakeAdapter({
    async request() {
      throw new TransportError('invalid-state', 'ACP adapter is not started');
    },
  });
  const brokenHost = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('resume-broken'), enabledCommands: ['session-resume'], adapter: brokenAdapter, now: () => NOW });
  await assert.rejects(
    () => brokenHost.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-resume-broken', type: 'session-resume', params: { sessionId: 'missing' } }),
    (error) => error instanceof TransportHostError && error.status === 502 && error.message === 'Transport command failed',
  );
});

test('HOST-9: resume with missing sessionId is refused before the adapter', async () => {
  const saw = [];
  const adapter = fakeAdapter({
    async request(method) { saw.push(method); return { sessionId: 'sess-1' }; },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('resume-missing'), enabledCommands: ['session-resume'], adapter, now: () => NOW });
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-resume-bad', type: 'session-resume', params: {} }),
    (error) => error instanceof TransportHostError && error.status === 400 && error.message === 'Invalid session id',
  );
  assert.equal(saw.length, 0);
});

test('HOST-5b: interrupt records that it was requested, never that it happened', async () => {
  const sent = [];
  const adapter = fakeAdapter({ async send(method, params) { sent.push({ method, params }); } });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('cancel-live'), enabledCommands: ['session-cancel'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-cancel-live', type: 'session-cancel', params: { sessionId: 'sess-1' } });
  // No turn is in flight for this session, so there is nothing for the
  // harness to confirm: the receipt records the request and states it is
  // neither pending nor cancelled (#85).
  assert.deepEqual(receipt.outcome, { requested: true, pending: false, cancelled: false });
  assert.deepEqual(sent, [{ method: 'session/cancel', params: { sessionId: 'sess-1' } }]);
});

test('HOST-9b: session-answer on an adapter without answerQuestion is a clean 503, not a TypeError', async () => {
  const { answerQuestion, ...plainAdapter } = fakeAdapter();
  const host = createTransportHost({
    token: TOKEN, stateRoot: configuredStateRoot('answer-unsupported'),
    enabledCommands: ['session-answer'], adapter: plainAdapter, now: () => NOW,
  });
  await assert.rejects(
    () => host.execute({
      headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST,
      commandId: 'cmd-answer-nope', type: 'session-answer', params: { questionId: 'q-1', optionId: 'allow-once' },
    }),
    (error) => error instanceof TransportHostError && error.status === 503
      && error.message === 'Transport adapter cannot answer questions',
  );
});

// --- deterministic policy: refuse destructive commands ----------------------

test('HOST-10: session-start accepts a non-destructive label', async () => {
  const adapter = fakeAdapter({
    async request(method, params) { return { sessionId: 'sess-ok' }; },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('policy-start'), enabledCommands: ['session-start'], adapter, now: () => NOW });
  const receipt = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-policy-start', type: 'session-start', params: { label: 'review auth changes' } });
  assert.deepEqual(receipt.outcome, { sessionId: 'sess-ok' });
});

test('HOST-10b: destructive start label is refused with 422', async () => {
  const adapter = fakeAdapter({
    async request(method, params) { return { sessionId: 'sess-ok' }; },
  });
  const host = createTransportHost({ token: TOKEN, stateRoot: configuredStateRoot('policy-destructive'), enabledCommands: ['session-start'], adapter, now: () => NOW });
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-destructive', type: 'session-start', params: { label: 'rm -rf /tmp' } }),
    (error) => error instanceof TransportHostError && error.status === 422 && /Refused by policy recursive-delete/.test(error.message),
  );
});

test('HOST-10c: policy refuses destructive commands with 422 even when no peer is configured (#150)', async () => {
  const host = createTransportHost({
    token: TOKEN,
    stateRoot: configuredStateRoot('policy-no-peer'),
    enabledCommands: ['session-start', 'session-prompt', 'session-resume'],
    adapter: null,
    now: () => NOW,
  });
  assert.equal(host.capabilities().policy, 'available');
  for (const [commandId, type, params, rule] of [
    ['cmd-np-start', 'session-start', { label: 'rm -rf /tmp' }, 'recursive-delete'],
    ['cmd-np-prompt', 'session-prompt', { command: 'git push --force origin main' }, 'force-push'],
    ['cmd-np-resume', 'session-resume', { sessionId: 's-1', label: 'rmdir build' }, 'delete-directory'],
  ]) {
    await assert.rejects(
      () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId, type, params }),
      (error) => error instanceof TransportHostError && error.status === 422 && error.message.includes(`Refused by policy ${rule}`),
    );
  }
  await assert.rejects(
    () => host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-np-safe', type: 'session-start', params: { label: 'safe task' } }),
    (error) => error instanceof TransportHostError && error.status === 503 && error.message === 'No transport peer configured',
  );
});

// --- capabilities report includes the new surfaces -------------------------

test('HOST-11: capabilities report names start and resume availability', () => {
  const adapter = fakeAdapter();
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('caps'), enabledCommands: ['session-start', 'session-resume'], adapter, now: () => NOW });
  const caps = host.capabilities();
  assert.equal(caps.start, 'available');
  assert.equal(caps.resume, 'available');
  assert.equal(caps.interrupt, 'available-but-disabled');
});

test('HOST-12: capabilities report unsupported when no adapter', () => {
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('caps'), enabledCommands: ['session-start', 'session-resume'], adapter: null, now: () => NOW });
  const caps = host.capabilities();
  assert.equal(caps.start, 'unsupported');
  assert.equal(caps.resume, 'unsupported');
  assert.equal(caps.interrupt, 'unsupported');
});

test('HOST-13: capabilities report disabled when not enabled', () => {
  const adapter = fakeAdapter();
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('caps'), enabledCommands: ['session-prompt'], adapter, now: () => NOW });
  const caps = host.capabilities();
  assert.equal(caps.start, 'available-but-disabled');
  assert.equal(caps.resume, 'available-but-disabled');
  assert.equal(caps.interrupt, 'available-but-disabled');
});

test('HOST-14: the report names only what this host can answer', () => {
  // `changes` is an authenticated dashboard read and `terminal` has no
  // implementation anywhere; neither is a host command, so this object must
  // not speak for them (#94, and #84's rule against claiming another route's
  // surface).
  const host = createTransportHost({ token: TOKEN, stateRoot: tmpdirFor('caps'), enabledCommands: ['session-start'], adapter: fakeAdapter(), now: () => NOW });
  const caps = host.capabilities();
  assert.deepEqual(Object.keys(caps).sort(), ['answer', 'commands', 'interrupt', 'permissionRequests', 'policy', 'resume', 'start']);
});

// --- idempotency: replaying a start command returns the first receipt ------

test('HOST-15: replaying a start command returns the first receipt', async () => {
  const adapter = fakeAdapter({
    async request(method, params) { return { sessionId: 'sess-replay' }; },
  });
  const stateRoot = configuredStateRoot('replay');
  const host = createTransportHost({ token: TOKEN, stateRoot, enabledCommands: ['session-start'], adapter, now: () => NOW });
  const first = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-replay-1', type: 'session-start', params: {} });
  assert.deepEqual(first.outcome, { sessionId: 'sess-replay' });
  const second = await host.execute({ headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, host: HOST, commandId: 'cmd-replay-1', type: 'session-start', params: {} });
  assert.deepEqual(second.outcome, { sessionId: 'sess-replay' });
  assert.equal(second.duplicate, true);
});

// --- origin checks ---------------------------------------------------------

test('HOST-16: checkExactOrigin accepts the exact loopback origin', () => {
  checkExactOrigin({ origin: ORIGIN }, HOST);
});

test('HOST-17: checkExactOrigin refuses a wrong origin', () => {
  assert.throws(() => checkExactOrigin({ origin: 'http://example.com' }, HOST), (error) => error instanceof TransportHostError && error.status === 403);
});
