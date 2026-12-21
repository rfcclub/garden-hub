import test from 'node:test';
import assert from 'node:assert/strict';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';

const money = () => ({ amount: '0', currency: '' });
const quote = () => ({ original: money(), estimated: false, costComplete: false, displayComplete: false, complete: false });
const status = () => ({ agentCompositionLocked: false, label: '', running: false, busy: false, plan: false, autoApproveTools: false, bypass: false, toolApprovalMode: '', approvalDefault: '', preset: '', goal: '', goalStatus: '', cwd: '', workspaceRoot: '/fixture', sessionPath: '', used: 0, window: 0, cacheHit: 0, cacheMiss: 0, sessionCostQuote: quote(), sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, workMs: 0, sources: [] } });
const item = () => ({ id: 'i', intent: 'followup', state: 'queued', revision: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', preview: '', byteSize: 0, checksum: '' });
const inbox = () => ({ schemaVersion: 3, revision: 0, paused: false, recovered: false, capacity: { items: 1, maxItems: 64, bytes: 0, maxBytes: 1024, maxItemBytes: 512 }, items: [item()] });
const read = (s, i) => createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now: () => new Date('2026-01-01T00:00:00Z'), client: async (url) => ({ ok: true, status: 200, json: async () => url.endsWith('/status') ? s : i }) }).read();

test('validates required producer fields without discarding independent projections', async () => {
  assert.equal((await read(status(), inbox())).read, true);
  for (const key of Object.keys(status())) {
    const s = status(); delete s[key];
    const result = await read(s, inbox());
    assert.equal(result.read, false, `missing status.${key}`);
    assert.equal(result.sessions[0].queue_depth, 1);
  }
  for (const key of Object.keys(item())) {
    const i = inbox(); delete i.items[0][key];
    const result = await read(status(), i);
    assert.equal(result.read, false, `missing item.${key}`);
    assert.equal(result.sessions[0].workspace, '/fixture');
  }
  for (const key of Object.keys(quote())) {
    const s = status(); delete s.sessionCostQuote[key];
    assert.equal((await read(s, inbox())).read, false, `missing quote.${key}`);
  }
  for (const key of Object.keys(status().sessionUsage)) {
    const s = status(); delete s.sessionUsage[key];
    assert.equal((await read(s, inbox())).read, false, `missing usage.${key}`);
  }
  const s = status(); s.sessionUsage.sources = [{ source: '', requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, cost: quote() }];
  for (const key of Object.keys(s.sessionUsage.sources[0])) {
    const copy = structuredClone(s); delete copy.sessionUsage.sources[0][key];
    assert.equal((await read(copy, inbox())).read, false, `missing source.${key}`);
  }
});

test('optional producer fields do not invalidate a read', async () => {
  const s = status(); s.decisions = [{ id: 'd', kind: 'ask', questions: [{ id: 'q', prompt: '', options: [{ label: '' }] }] }];
  const i = inbox(); i.items[0].refs = [{ kind: 'frozen' }];
  assert.equal((await read(s, i)).read, true);
  s.decisions[0].questions[0].options[0] = {};
  assert.equal((await read(s, i)).read, false);
});

test('validates required children of optional usage and quote objects when present', async () => {
  const s = status();
  s.sessionUsage.coldStart = { promptTokens: 0, cacheHit: 0, cacheMiss: 0 };
  s.sessionCostQuote.selected = money();
  s.sessionCostQuote.originalTotals = [money()];
  s.sessionCostQuote.valuations = { USD: { money: money(), basis: '', source: '', asOf: '', rateSnapshot: { base: '', quote: '', rate: 1, source: '', asOf: '' } } };
  assert.equal((await read(s, inbox())).read, true);
  for (const [path, keys] of [
    [['sessionUsage', 'coldStart'], ['promptTokens', 'cacheHit', 'cacheMiss']],
    [['sessionCostQuote', 'selected'], ['amount', 'currency']],
    [['sessionCostQuote', 'originalTotals', 0], ['amount', 'currency']],
    [['sessionCostQuote', 'valuations', 'USD'], ['money', 'basis', 'source', 'asOf']],
    [['sessionCostQuote', 'valuations', 'USD', 'money'], ['amount', 'currency']],
    [['sessionCostQuote', 'valuations', 'USD', 'rateSnapshot'], ['base', 'quote', 'rate', 'source', 'asOf']],
  ]) {
    for (const key of keys) {
      const copy = structuredClone(s);
      delete path.reduce((value, part) => value[part], copy)[key];
      const result = await read(copy, inbox());
      assert.equal(result.read, false, `missing ${path.join('.')}.${key}`);
      assert.equal(result.sessions[0].workspace, '/fixture');
      assert.equal(result.sessions[0].queue_depth, 1);
    }
  }
});

test('unrecoverable and unsupported inbox snapshots are incomplete', async () => {
  const zero = { schemaVersion: 0, revision: 0, paused: false, recovered: false, capacity: { items: 0, maxItems: 0, bytes: 0, maxBytes: 0, maxItemBytes: 0 }, items: [] };
  for (const i of [zero, { ...inbox(), schemaVersion: 4 }, { ...inbox(), unrecovered: true }]) {
    const result = await read(status(), i);
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].workspace, '/fixture');
  }
  assert.equal((await read(status(), { ...inbox(), unrecovered: true })).sessions[0].queue_depth, null);
  assert.equal((await read(status(), { ...inbox(), unrecovered: false })).read, true);
});

test('accepts structured approval posture and rejects incomplete fields', async () => {
  const posture = { defaulted: false, writesConfined: true, trust: 'unknown', trustable: false };
  const check = approvalDefault => read({ ...status(), approvalDefault }, inbox());
  assert.equal((await check(posture)).read, true);
  for (const key of Object.keys(posture)) {
    const partial = { ...posture };
    delete partial[key];
    assert.equal((await check(partial)).read, false);
    const invalid = await check({ ...posture, [key]: 1 });
    assert.equal(invalid.read, false);
    assert.equal(invalid.sessions[0].queue_depth, 1);
  }
});
