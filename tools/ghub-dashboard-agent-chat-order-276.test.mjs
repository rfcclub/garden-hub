import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');

test('CHAT-ORDER-276: card chat sorts by time, then message id, whatever thread was read first', () => {
  const match = source.match(/messages\.sort\((\(left, right\) => [\s\S]*?)\);\n\s*agentChat\.threadId/);
  assert.ok(match, 'loadAgentChat sort not found');
  const compare = new Function(`return ${match[1]};`)();
  const a = { id: 'm1', created_at: '2026-12-10T10:00:00.000Z' };
  const b = { id: 'm2', created_at: '2026-12-10T10:00:00.000Z' };
  const c = { id: 'm0', created_at: '2026-12-10T10:05:00.000Z' };
  const threadOneFirst = [b, c, a].sort(compare).map((m) => m.id);
  const threadTwoFirst = [a, c, b].sort(compare).map((m) => m.id);
  assert.deepEqual(threadOneFirst, ['m1', 'm2', 'm0']);
  assert.deepEqual(threadTwoFirst, threadOneFirst);
});
