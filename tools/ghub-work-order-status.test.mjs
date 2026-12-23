import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkOrderStatus } from './ghub-work-order-status.mjs';

const nowMs = Date.parse('2026-01-01T00:00:00Z');
const options = { repositories: ['example/project'], nowMs };
const unavailable = { available: false, rows: [], activeCounts: null };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../tests/work-order-status-217/anima-schema.sql', import.meta.url), 'utf8'));
  return { dir, path, db };
}

test('rejects supplied connections and does not create a missing database', t => {
  const { dir, db } = fixture(t);
  t.after(() => db.close());
  assert.deepEqual(readWorkOrderStatus(db, options), unavailable);
  const path = join(dir, 'missing.db');
  assert.deepEqual(readWorkOrderStatus(path, options), unavailable);
  assert.equal(existsSync(path), false);
});

test('missing and failed query are unavailable, empty is zero', t => {
  const { path, db } = fixture(t);
  assert.deepEqual(readWorkOrderStatus(path, options), { available: true, rows: [], activeCounts: { work: 0, review: 0, total: 0 } });
  db.exec('DROP VIEW work_order_status_v1');
  assert.deepEqual(readWorkOrderStatus(path, options), unavailable);
  db.close();
});

test('current attempts require an execution start and a strictly unexpired lease', t => {
  const { path, db } = fixture(t);
  db.exec(`
    INSERT INTO work_orders (order_id, unique_key, kind, repo, review_round, state, created_at, updated_at) VALUES
      ('ord_0000000006', 'retry', 'review', 'example/project', 1, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000004', 'queue', 'implement', 'example/project', 0, 'open', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000001', 'boundary', 'review', 'example/project', 0, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000002', 'missing', 'review', 'example/project', 0, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000005', 'reserved', 'review', 'example/project', 0, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000003', 'no-start', 'review', 'example/project', 0, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000007', 'other', 'review', 'other/project', 0, 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, reason_code, execution_started_at, lease_expires_at) VALUES
      ('ord_0000000006', 1, 'review', 'review', 'failed', 'runner_failed', '2025-12-31T23:59:00Z', '2026-01-01T00:00:01Z'),
      ('ord_0000000006', 2, 'review', 'review', 'running', NULL, '2025-12-31T23:59:00Z', '2026-01-01T00:00:01Z'),
      ('ord_0000000001', 1, 'review', 'review', 'running', NULL, '2025-12-31T23:59:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000002', 1, 'review', 'review', 'running', NULL, '2025-12-31T23:59:00Z', NULL),
      ('ord_0000000005', 1, 'review', 'review', 'claimed', NULL, NULL, '2026-01-01T00:00:01Z'),
      ('ord_0000000003', 1, 'review', 'review', 'running', NULL, NULL, '2026-01-01T00:00:01Z'),
      ('ord_0000000007', 1, 'review', 'review', 'running', NULL, '2025-12-31T23:59:00Z', '2026-01-01T00:00:01Z');
  `);
  db.close();
  const result = readWorkOrderStatus(path, options);
  assert.deepEqual(result.activeCounts, { work: 0, review: 1, total: 1 });
  assert.deepEqual(result.rows.map(r => [r.order_id, r.attempt, r.is_current, r.state, r.liveness]), [
    ['ord_0000000001', 1, 1, 'running', 'stale'],
    ['ord_0000000002', 1, 1, 'running', 'unknown'],
    ['ord_0000000003', 1, 1, 'running', 'active'],
    ['ord_0000000004', null, 1, 'queued', 'queued'],
    ['ord_0000000005', 1, 1, 'claimed', 'active'],
    ['ord_0000000006', 2, 1, 'running', 'active'],
    ['ord_0000000006', 1, 0, 'failed', 'terminal'],
  ]);
});

test('allowlist is mandatory and fails closed', t => {
  const { path, db } = fixture(t);
  db.close();
  assert.deepEqual(readWorkOrderStatus(path, { nowMs }), unavailable);
});

test('identity fields retain producer-valid values and reject hostile strings', t => {
  const { path, db } = fixture(t);
  t.after(() => db.close());
  const insert = db.prepare("INSERT INTO work_orders (order_id, unique_key, kind, repo, assignee, pr_head, state, created_at, updated_at) VALUES (?, 'key', 'review', 'example/project', ?, ?, 'open', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')");
  const id = 'ord_abcdef0123';
  const agent = 'A'.repeat(80);
  const head = 'feature/' + 'b'.repeat(120);
  insert.run(id, agent, head);
  let result = readWorkOrderStatus(path, options);
  assert.deepEqual([result.rows[0].order_id, result.rows[0].assignee, result.rows[0].pr_head], [id, agent, head]);
  const update = db.prepare('UPDATE work_orders SET order_id = ?, assignee = ?, pr_head = ?');
  for (const [badId, badAgent, badHead] of [
    ['ord_abcdef0123\nprivate message', agent, head],
    [id, 'private message\nsecret', head],
    [id, agent, 'feature/secret\nprivate message'],
    [id, 'a'.repeat(81), head],
    [id, agent, 'b'.repeat(129)],
    [id, '/private/path', head],
  ]) {
    update.run(badId, badAgent, badHead);
    result = readWorkOrderStatus(path, options);
    assert.deepEqual(result, unavailable);
  }
});
