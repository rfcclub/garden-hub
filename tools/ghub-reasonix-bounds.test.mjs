import test from 'node:test';
import assert from 'node:assert/strict';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';
import { createCompositeSessionSource, readSessions } from './ghub-sessions.mjs';

const now = () => new Date('2026-01-01T00:00:00Z');
const status = (decisions) => ({ agentCompositionLocked: false, label: '', running: false, busy: false, plan: false, autoApproveTools: false, bypass: false, toolApprovalMode: '', approvalDefault: '', preset: '', goal: '', goalStatus: '', cwd: '', workspaceRoot: '/fixture', sessionPath: '', used: 0, window: 0, cacheHit: 0, cacheMiss: 0, sessionCostQuote: { original: { amount: '0', currency: '' }, estimated: false, costComplete: false, displayComplete: false, complete: false }, sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, workMs: 0, sources: [] }, decisions });
const item = { id: 'i', intent: 'followup', state: 'queued', revision: 0, createdAt: '', updatedAt: '', preview: '', byteSize: 0, checksum: '' };
const inbox = (count) => ({ schemaVersion: 3, revision: 0, paused: false, recovered: false, capacity: { items: count, maxItems: 1001, bytes: 0, maxBytes: 1024, maxItemBytes: 512 }, items: Array(count).fill(item) });

for (const [items, decisions] of [[1000, 100], [1001, 100], [1000, 101], [1001, 101]]) {
  test(`bounds ${items} inbox items and ${decisions} decisions`, async () => {
    const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now, client: async (url) => ({ ok: true, status: 200, json: async () => url.endsWith('/status') ? status(Array(decisions).fill({ id: 'd', kind: 'ask' })) : inbox(items) }) });
    const result = await source.read();
    const unreadable = Number(items > 1000) + Number(decisions > 100);
    assert.equal(result.unreadable, unreadable);
    assert.equal(result.read, unreadable === 0);
    assert.equal(result.sessions[0].workspace, '/fixture');
    assert.equal(result.sessions[0].queue_depth, items > 1000 ? null : items);
    assert.deepEqual(result.sessions[0].attention, decisions > 100 ? undefined : { open: true, kind: 'question', since: null });
    const page = await readSessions({ sessionSource: createCompositeSessionSource([source]), now });
    assert.equal(page.sessions.length, 1);
    if (unreadable) assert.equal(page.complete, false);
  });
}
