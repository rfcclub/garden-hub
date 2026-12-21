import test from 'node:test';
import assert from 'node:assert/strict';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';

const status = { agentCompositionLocked: false, label: '', running: false, busy: false, plan: false, autoApproveTools: false, bypass: false, toolApprovalMode: '', approvalDefault: '', preset: '', goal: '', goalStatus: '', cwd: '', workspaceRoot: '/fixture', sessionPath: '', used: 0, window: 0, cacheHit: 0, cacheMiss: 0, sessionCostQuote: { original: { amount: '0', currency: '' }, estimated: false, costComplete: false, displayComplete: false, complete: false }, sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, workMs: 0, sources: [] }, decisions: [] };
const zero = { schemaVersion: 0, revision: 0, paused: false, recovered: false, capacity: { items: 0, maxItems: 0, bytes: 0, maxBytes: 0, maxItemBytes: 0 }, items: [] };

test('zero and unrecovered snapshots do not prove an empty queue', async () => {
  for (const inbox of [zero, { ...zero, schemaVersion: 3, unrecovered: true }]) {
    const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', client: async (url) => ({ ok: true, status: 200, json: async () => url.endsWith('/status') ? status : inbox }) });
    const result = await source.read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].workspace, '/fixture');
    assert.deepEqual(result.sessions[0].attention, { open: false });
    assert.equal(result.sessions[0].queue_depth, null);
  }
});
