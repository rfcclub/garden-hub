import test from 'node:test';
import assert from 'node:assert/strict';
import { format } from 'node:util';
import { createReasonixLiveSessionSource } from './ghub-reasonix-live.mjs';

test('fixture content and client errors are not logged or returned', async () => {
  const messages = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = methods.map((method) => console[method]);
  for (const method of methods) console[method] = (...args) => messages.push(format(...args));
  try {
    const source = createReasonixLiveSessionSource({ baseUrl: 'https://fixture.invalid', runtimeId: 'r1', client: async (url) => {
      if (url.endsWith('/status')) throw new Error('fixture-sensitive-error');
      return { ok: true, status: 200, json: async () => ({ items: [{ state: 'queued', preview: 'fixture-sensitive-preview' }] }) };
    } });
    const result = await source.read();
    assert.equal(result.read, false);
    assert.equal(result.sessions[0].queue_depth, null);
    const output = JSON.stringify({ result, messages });
    assert.equal(output.includes('fixture-sensitive-error'), false);
    assert.equal(output.includes('fixture-sensitive-preview'), false);
  } finally {
    methods.forEach((method, index) => { console[method] = originals[index]; });
  }
});
