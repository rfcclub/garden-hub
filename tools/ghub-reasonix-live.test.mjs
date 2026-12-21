import test from 'node:test';
import assert from 'node:assert/strict';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';

const now = () => new Date('2026-12-17T12:00:00.000Z');
const make = (client, extra = {}) => createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', client, now, ...extra });
const response = (body) => ({ ok: true, status: 200, json: async () => body });
const status = (extra = {}) => ({ agentCompositionLocked: false, label: '', running: false, busy: false, plan: false, autoApproveTools: false, bypass: false, toolApprovalMode: '', approvalDefault: '', preset: '', goal: '', goalStatus: '', cwd: '', workspaceRoot: '/fixture', sessionPath: '', used: 0, window: 0, cacheHit: 0, cacheMiss: 0, sessionCostQuote: { original: { amount: '0', currency: '' }, estimated: false, costComplete: false, displayComplete: false, complete: false }, sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, workMs: 0, sources: [] }, ...extra });
const item = (extra = {}) => ({ id: 'i', intent: 'followup', state: 'queued', revision: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', preview: '', byteSize: 0, checksum: '', ...extra });
const inbox = (extra = {}) => ({ schemaVersion: 3, revision: 0, paused: false, recovered: false, capacity: { items: 0, maxItems: 64, bytes: 0, maxBytes: 1024, maxItemBytes: 512 }, items: [], ...extra });

test('reads status and inbox independently and preserves partial observations', async () => {
  const calls = [];
  const client = async (url, options) => {
    calls.push([url, options]);
    if (url.endsWith('/inbox')) throw new Error('unavailable');
    return response(status({ decisions: [] }));
  };
  const source = make(client);
  const result = await source.read();
  assert.equal(source.id, 'reasonix');
  assert.equal(result.read, false);
  assert.equal(result.sessions[0].workspace, '/fixture');
  assert.equal(result.sessions[0].queue_depth, null);
  assert.deepEqual(result.sessions[0].attention, { open: false });
  assert.deepEqual(calls.map(([url]) => url).sort(), ['https://fixture.invalid/rt/r1/inbox', 'https://fixture.invalid/rt/r1/status']);
  assert.ok(calls.every(([, options]) => options.method === 'GET' && options.redirect === 'error'));
});

test('returns only the configured runtime observation and never exposes inbox bodies', async () => {
  const source = make(async (url) => response(url.endsWith('/status') ? status({ decisions: [] }) : inbox({ items: [item({ body: 'fixture-private-content' })] })));
  const result = await source.read();
  assert.equal(result.read, true);
  assert.deepEqual(result.sessions.map((s) => [s.id, s.queue_depth]), [['r1', 1]]);
  assert.equal(JSON.stringify(result).includes('fixture-private-content'), false);
});

test('status failure retains inbox evidence; both failures yield a bare row', async () => {
  const partial = await make(async (url) => {
    if (url.endsWith('/status')) return { ok: false, status: 401 };
    return response(inbox());
  }).read();
  assert.equal(partial.read, false);
  assert.equal(partial.sessions[0].queue_depth, 0);
  assert.equal(partial.sessions[0].workspace, null);
  assert.equal(partial.sessions[0].attention, undefined);
  const failed = await make(async () => { throw new Error('fixture'); }).read();
  assert.equal(failed.read, false);
  assert.deepEqual(failed.sessions, [{ id: 'r1', harness: 'reasonix' }]);
});

test('invalid schema marks reads incomplete while retaining independent evidence', async () => {
  for (const bad of [{}, { workspaceRoot: null }, { workspaceRoot: 7 }]) {
    const result = await make(async (url) => response(url.endsWith('/status') ? bad : inbox())).read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].queue_depth, 0);
  }
  for (const bad of [{}, inbox({ schemaVersion: null }), inbox({ revision: 'bad' }), inbox({ paused: null }), inbox({ recovered: 1 }), inbox({ capacity: {} }), inbox({ items: null }), inbox({ items: {} }), inbox({ items: [{}] }), inbox({ items: [{ state: 1 }] }), inbox({ unrecovered: 'no' })]) {
    const result = await make(async (url) => response(url.endsWith('/status') ? status({ decisions: [] }) : bad)).read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].workspace, '/fixture');
    assert.equal(result.sessions[0].queue_depth, bad.schemaVersion === 3 && Array.isArray(bad.items) && bad.items.every((item) => item?.state === 'queued') && bad.unrecovered === undefined ? bad.items.length : null);
    assert.deepEqual(result.sessions[0].attention, { open: false });
  }
  const empty = await make(async () => response({})).read();
  assert.equal(empty.read, false);
});

test('optional decisions may be absent; malformed decisions preserve workspace and queue', async () => {
  const valid = await make(async (url) => response(url.endsWith('/status') ? status() : inbox())).read();
  assert.equal(valid.read, true);
  assert.equal(valid.sessions[0].attention, undefined);
  for (const decisions of [{}, [{}], [{ id: 'x', kind: 1 }]]) {
    const result = await make(async (url) => response(url.endsWith('/status') ? status({ decisions }) : inbox())).read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].workspace, '/fixture');
    assert.equal(result.sessions[0].queue_depth, 0);
  }
});

test('timeouts and redirects fail closed even with a noncooperative client', async () => {
  const result = await make(async (url) => url.endsWith('/status') ? new Promise(() => {}) : { ok: true, status: 200, redirected: true, json: async () => inbox() }, { timeoutMs: 20 }).read();
  assert.equal(result.read, false);
  assert.deepEqual(result.sessions, [{ id: 'r1', harness: 'reasonix' }]);
});

test('requires explicit safe configuration and a host client', () => {
  for (const extra of [
    { baseUrl: undefined }, { baseUrl: 'https://user:pass@fixture.invalid' }, { baseUrl: 'file:///fixture' },
    { runtimeId: undefined }, { runtimeId: '../x' }, { runtimeId: ['r1', 'r2'] },
    { client: undefined }, { timeoutMs: 0 }, { timeoutMs: 4001 },
  ]) assert.throws(() => make(async () => {}, extra), TypeError);
  assert.doesNotThrow(() => make(async () => {}, { timeoutMs: 4000 }));
});
