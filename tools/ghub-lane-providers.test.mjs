import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLaneProviderSource } from './ghub-lane-providers.mjs';

const line = (orderId, provider, extra = {}) => JSON.stringify({ level: 'info', msg: 'work order session', orderId, provider, model: 'auto', ...extra }) + '\n';
const fresh = () => join(mkdtempSync(join(tmpdir(), 'lane-')), 'server.log');

test('LANE-1: the newest session line names the provider and nothing else leaves the log', () => {
  const path = fresh();
  writeFileSync(path, 'noise\n' + line('ord_a1', 'kiro') + line('ord_a1', 'kourier', { agent: 'x', command: 'private' })
    + JSON.stringify({ event: 'tool_command', command: line('ord_b2', 'kiro') }) + '\n');
  const read = createLaneProviderSource(path);
  assert.deepEqual(read(['ord_a1', 'ord_b2']), { ord_a1: { provider: 'kourier', model: 'auto' } });
});

test('LANE-2: appended, split and rotated logs are followed', () => {
  const path = fresh();
  writeFileSync(path, line('ord_a1', 'kiro'));
  const read = createLaneProviderSource(path);
  read(['ord_a1']);
  const next = line('ord_c3', 'kourier');
  appendFileSync(path, next.slice(0, 20));
  assert.deepEqual(Object.keys(read(['ord_c3'])), []);
  appendFileSync(path, next.slice(20));
  assert.equal(read(['ord_c3']).ord_c3.provider, 'kourier');
  writeFileSync(path, line('ord_d4', 'kiro'));
  assert.equal(read(['ord_d4']).ord_d4.provider, 'kiro');
});

test('LANE-3: a missing log or a malformed value gives no label', () => {
  assert.deepEqual(createLaneProviderSource(fresh())(['ord_a1']), {});
  const path = fresh();
  writeFileSync(path, line('ord_a1', '<img src=x>') + '{"msg":"work order session"\n');
  assert.deepEqual(createLaneProviderSource(path)(['ord_a1']), {});
});
