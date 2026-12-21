import test from 'node:test';
import assert from 'node:assert/strict';
import * as live from './ghub-reasonix-live.mjs';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';
import { createCompositeSessionSource, readSessions } from './ghub-sessions.mjs';

const now = () => new Date('2026-01-01T00:00:00Z');
test('single runtime source rejects unsafe deadlines and retains partial evidence in the composite', async () => {
  const options = { baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now, client: async (url) => url.endsWith('/status') ? { ok: true, status: 200, json: async () => ({ workspaceRoot: '/fixture' }) } : new Promise(() => {}) };
  for (const timeoutMs of [4001, 4999, 5000]) assert.throws(() => createReasonixLiveSessionSource({ ...options, timeoutMs }), TypeError);
  assert.throws(() => createReasonixLiveSessionSource({ ...options, runtimeId: undefined }), TypeError);
  const page = await readSessions({ sessionSource: createCompositeSessionSource([createReasonixLiveSessionSource({ ...options, timeoutMs: 20 })]), now });
  assert.equal(page.source_status.find((s) => s.id === 'reasonix').read, false);
  assert.equal(page.sessions[0].workspace, '/fixture');
  assert.equal(page.sessions[0].queue_depth, null);
});

test('only the single-runtime live factory is exported', () => {
  assert.deepEqual(Object.keys(live), ['createReasonixLiveSessionSource']);
});

test('unsupported or absent inbox versions never establish queue depth', async () => {
  for (const schemaVersion of [4, undefined, null]) {
    const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', now, client: async (url) => ({ ok: true, status: 200, json: async () => url.endsWith('/status') ? { workspaceRoot: '/fixture', decisions: [] } : { schemaVersion, items: [{ state: 'queued' }] } }) });
    const result = await source.read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].workspace, '/fixture');
    assert.deepEqual(result.sessions[0].attention, { open: false });
    assert.equal(result.sessions[0].queue_depth, null);
  }
});
