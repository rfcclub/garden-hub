import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkOrderStatus } from './ghub-work-order-status.mjs';

const unavailable = { available: false, rows: [], activeCounts: null };

test('repository matching is case insensitive but remains exact', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-status-validation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../tests/work-order-status-217/anima-schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO work_orders (order_id, unique_key, kind, repo, state, created_at, updated_at) VALUES ('ord_0000000001', 'key', 'review', 'Example/Project', 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  db.close();
  assert.equal(readWorkOrderStatus(path, { repositories: ['example/project'] }).rows.length, 1);
  assert.equal(readWorkOrderStatus(path, { repositories: ['example/projects'] }).rows.length, 0);
});

test('malformed projected fields fail closed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-status-validation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../tests/work-order-status-217/anima-schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO work_orders (order_id, unique_key, kind, repo, state, created_at, updated_at) VALUES ('ord_0000000001', 'key', 'review', 'example/project', 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  const options = { repositories: ['example/project'] };
  for (const [field, value, original] of [['updated_at', 'private message', '2026-01-01T00:00:00.000Z'], ['updated_at', '2026-02-30T00:00:00Z', '2026-01-01T00:00:00.000Z'], ['updated_at', '2025-02-29T00:00:00.000Z', '2026-01-01T00:00:00.000Z'], ['kind', 'private message', 'review'], ['issue', 'private message', null], ['pr_number', 'private message', null], ['review_round', 'private message', 0]]) {
    db.prepare(`UPDATE work_orders SET ${field} = ?`).run(value);
    assert.deepEqual(readWorkOrderStatus(path, options), unavailable, `${field}: ${value}`);
    db.prepare(`UPDATE work_orders SET ${field} = ?`).run(original);
  }
  for (const value of ['2024-02-29T00:00:00Z', '2024-02-29T23:59:59.123Z']) {
    db.prepare('UPDATE work_orders SET updated_at = ?').run(value);
    assert.equal(readWorkOrderStatus(path, options).rows[0].state_since, value);
  }
  db.close();
});

test('invalid lease expiry is redacted and yields unknown liveness without hiding other rows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-status-validation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../tests/work-order-status-217/anima-schema.sql', import.meta.url), 'utf8'));
  db.exec(`
    INSERT INTO work_orders (order_id, unique_key, kind, repo, state, created_at, updated_at) VALUES
      ('ord_0000000001', 'bad', 'review', 'example/project', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000002', 'good', 'review', 'example/project', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000003', 'missing', 'review', 'example/project', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000004', 'boundary', 'review', 'example/project', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000005', 'reserved', 'review', 'example/project', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, execution_started_at, lease_expires_at) VALUES
      ('ord_0000000001', 1, 'review', 'review', 'running', '2026-01-01T00:00:00Z', '2026-01-02'),
      ('ord_0000000002', 1, 'review', 'review', 'running', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'),
      ('ord_0000000003', 1, 'review', 'review', 'running', '2026-01-01T00:00:00Z', NULL),
      ('ord_0000000004', 1, 'review', 'review', 'running', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('ord_0000000005', 1, 'review', 'review', 'claimed', NULL, '2026-01-02T00:00:00Z');
  `);
  const update = db.prepare('UPDATE work_order_attempts SET lease_expires_at = ? WHERE order_id = ?');
  for (const value of ['2026-01-02', 'private message\nsecret', '2026-99-99T00:00:00Z', '2026-02-30T00:00:00Z', '2025-02-29T00:00:00.000Z']) {
    update.run(value, 'ord_0000000001');
    const result = readWorkOrderStatus(path, { repositories: ['example/project'], nowMs: Date.parse('2026-01-01T00:00:00Z') });
    assert.equal(result.available, true);
    assert.deepEqual(result.activeCounts, { work: 0, review: 1, total: 1 });
    assert.deepEqual(result.rows.map(row => [row.order_id, row.state, row.liveness, row.lease_expires_at]), [
      ['ord_0000000001', 'running', 'unknown', null],
      ['ord_0000000002', 'running', 'active', '2026-01-02T00:00:00Z'],
      ['ord_0000000003', 'running', 'unknown', null],
      ['ord_0000000004', 'running', 'stale', '2026-01-01T00:00:00Z'],
      ['ord_0000000005', 'claimed', 'active', '2026-01-02T00:00:00Z'],
    ]);
    assert.equal(JSON.stringify(result).includes(JSON.stringify(value)), false);
  }
  db.close();
});
