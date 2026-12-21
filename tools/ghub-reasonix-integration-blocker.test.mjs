import test from 'node:test';
import assert from 'node:assert/strict';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';
import { createCompositeSessionSource, readSessions } from './ghub-sessions.mjs';

const status = { agentCompositionLocked: false, label: '', running: false, busy: false, plan: false, autoApproveTools: false, bypass: false, toolApprovalMode: '', approvalDefault: '', preset: '', goal: '', goalStatus: '', cwd: '', workspaceRoot: '/fixture', sessionPath: '', used: 0, window: 0, cacheHit: 0, cacheMiss: 0, sessionCostQuote: { original: { amount: '0', currency: '' }, estimated: false, costComplete: false, displayComplete: false, complete: false }, sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0, cacheHit: 0, cacheMiss: 0, workMs: 0, sources: [] }, decisions: [] };
const now = () => new Date('2026-01-01T00:00:00Z');

test('partial adapter read retains the row and reports failure', async () => {
  const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now, client: async (url) => ({ ok: true, status: 200, json: async () => url.endsWith('/status') ? status : {} }) });
  const page = await readSessions({ sessionSource: source, now });
  assert.equal(page.source_status.find((s) => s.id === 'reasonix').read, false);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].workspace, '/fixture');
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('source-read-failed'));
});

test('default timeout retains status through the composite when inbox hangs', async () => {
  const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now, client: async (url) => url.endsWith('/status') ? { ok: true, status: 200, json: async () => status } : new Promise(() => {}) });
  const page = await readSessions({ sessionSource: createCompositeSessionSource([source]), now });
  assert.equal(page.source_status.find((s) => s.id === 'reasonix').read, false);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].workspace, '/fixture');
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('source-read-failed'));
});
