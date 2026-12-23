import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDashboardServer } from './ghub-dashboard.mjs';

const allowed = 'fixture-org/fixture-project';
const outside = 'outside-org/private-project';

function fixture(rows) {
  const path = join(mkdtempSync(join(tmpdir(), 'ghub-workload-')), 'work.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE work_orders (order_id TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL,
    issue INTEGER, pr_number INTEGER, review_round INTEGER NOT NULL DEFAULT 0, assignee TEXT,
    state TEXT NOT NULL, claimed_at TEXT, updated_at TEXT NOT NULL)`);
  const insert = db.prepare('INSERT INTO work_orders VALUES (?,?,?,?,?,?,?,?,?,?)');
  rows.forEach((r, i) => insert.run(r.id ?? `ord_${i}`, r.kind ?? 'implement', r.repo ?? allowed, r.issue ?? i + 1,
    r.pr ?? null, r.round ?? 0, r.assignee ?? null, r.state, r.claimed ?? null, r.updated ?? '2026-12-06T12:00:00.000Z'));
  db.close();
  return path;
}

async function withServer(options, fn) {
  const server = createDashboardServer(options);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}
const get = async (base) => (await fetch(`${base}/api/work-orders`)).json();

test('WORKLOAD-1: open work first, claimed row names assignee and claim time, no PR is explicit', async () => {
  const dbPath = fixture([
    { state: 'done', updated: '2026-12-07T00:00:00.000Z' },
    { state: 'waiting' },
    { state: 'open' },
    { state: 'claimed', assignee: 'carin', claimed: '2026-12-06T11:00:00.000Z', pr: 9, round: 2 },
  ]);
  await withServer({ dbPath, config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.source, 'available');
    assert.deepEqual(body.orders.map(o => o.state), ['claimed', 'open', 'waiting', 'done']);
    const claimed = body.orders[0];
    assert.equal(claimed.assignee, 'carin');
    assert.equal(claimed.claimed_at, '2026-12-06T11:00:00.000Z');
    assert.equal(claimed.review_round, 2);
    assert.equal(claimed.pull_request_url, `https://github.com/${allowed}/pull/9`);
    assert.equal(body.orders[1].pull_request, null);
    assert.equal(body.orders[1].pull_request_url, null);
    assert.equal(body.truncated, false);
  });
});

test('WORKLOAD-2: a repository outside the allowlist is withheld', async () => {
  const dbPath = fixture([{ state: 'open', repo: outside, pr: 3 }]);
  await withServer({ dbPath, config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.orders.length, 1);
    assert.equal(body.orders[0].repository, null);
    assert.equal(body.orders[0].repository_withheld, true);
    assert.equal(body.orders[0].pull_request_url, null);
    assert.doesNotMatch(JSON.stringify(body), /outside-org/);
  });
});

test('WORKLOAD-3: truncation keeps open rows first', async () => {
  const rows = Array.from({ length: 200 }, () => ({ state: 'done' }));
  rows.push({ state: 'open', id: 'ord_open' });
  await withServer({ dbPath: fixture(rows), config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.orders.length, 200);
    assert.equal(body.truncated, true);
    assert.equal(body.orders[0].order_id, 'ord_open');
  });
});

test('WORKLOAD-3b: open rows beyond the limit are all returned', async () => {
  const rows = Array.from({ length: 205 }, () => ({ state: 'open' }));
  rows.push({ state: 'done' });
  await withServer({ dbPath: fixture(rows), config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.orders.length, 205);
    assert.ok(body.orders.every(o => o.open));
    assert.equal(body.truncated, true);
  });
});

test('WORKLOAD-3c: open rows beyond the limit with no done rows are not truncated', async () => {
  const rows = Array.from({ length: 205 }, () => ({ state: 'open' }));
  await withServer({ dbPath: fixture(rows), config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.orders.length, 205);
    assert.equal(body.truncated, false);
  });
});

test('WORKLOAD-4: unconfigured, unreadable or table-less source is unavailable, never empty', async () => {
  await withServer({ config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.source, 'unavailable');
    assert.deepEqual(body.orders, []);
  });
  const path = join(mkdtempSync(join(tmpdir(), 'ghub-workload-')), 'x.sqlite');
  new DatabaseSync(path).close();
  await withServer({ dbPath: path, config: { repositories: [allowed] } }, async base => {
    assert.equal((await get(base)).source, 'unavailable');
  });
});

test('WORKLOAD-5: GET-only and the database is not modified', async () => {
  const dbPath = fixture([{ state: 'open' }]);
  await withServer({ dbPath, config: { repositories: [allowed] } }, async base => {
    assert.equal((await fetch(`${base}/api/work-orders`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/api/work-orders`, { headers: { origin: 'https://outside.example' } })).status, 403);
  });
});


test('WORKLOAD-6: current attempts expose separate work and review execution counts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-attempts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'work.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(new URL('../tests/work-order-status-217/anima-schema.sql', import.meta.url), 'utf8'));
  const insert = db.prepare('INSERT INTO work_orders (order_id, unique_key, kind, repo, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const attempt = db.prepare('INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, execution_started_at, lease_expires_at) VALUES (?, 1, ?, ?, ?, ?, ?)');
  for (const [i, kind, repo, state, lease] of [
    [1, 'implement', allowed, 'claimed', '2099-01-01T00:00:00Z'],
    [2, 'review', allowed, 'claimed', '2099-01-01T00:00:00Z'],
    [3, 'review', allowed, 'open', '2099-01-01T00:00:00Z'],
    [4, 'review', allowed, 'claimed', '2000-01-01T00:00:00Z'],
    [5, 'review', outside, 'claimed', '2099-01-01T00:00:00Z'],
  ]) {
    const id = 'ord_' + String(i).padStart(10, '0');
    insert.run(id, id, kind, repo, state, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    attempt.run(id, kind === 'review' ? 'review' : 'work', kind, 'running', '2026-01-01T00:00:00Z', lease);
  }
  db.close();
  await withServer({ dbPath, config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.attempt_evidence.available, true);
    assert.deepEqual(body.attempt_evidence.activeCounts, { work: 1, review: 1, total: 2 });
    assert.deepEqual(body.attempt_evidence.rows.map(r => [r.order_id, r.attempt, r.state, r.liveness]), [
      ['ord_0000000001', 1, 'running', 'active'],
      ['ord_0000000002', 1, 'running', 'active'],
      ['ord_0000000003', null, 'queued', 'queued'],
      ['ord_0000000004', 1, 'running', 'stale'],
    ]);
    assert.doesNotMatch(JSON.stringify(body.attempt_evidence), /outside-org/);
  });
  await withServer({ dbPath }, async base => {
    const body = await get(base);
    assert.equal(body.source, 'available');
    assert.deepEqual(body.attempt_evidence, { available: false, rows: [], activeCounts: null });
  });
});

test('WORKLOAD-7: absent attempt view retains legacy orders without execution counts', async () => {
  await withServer({ dbPath: fixture([{ state: 'claimed' }]), config: { repositories: [allowed] } }, async base => {
    const body = await get(base);
    assert.equal(body.source, 'available');
    assert.equal(body.orders.length, 1);
    assert.deepEqual(body.attempt_evidence, { available: false, rows: [], activeCounts: null });
  });
});

test('WORKLOAD-ROSTER: explicit reviewer roster is separate from order assignments', async () => {
  const dbPath = fixture([{ state: 'claimed', assignee: 'other' }]);
  await withServer({ dbPath, config: { repositories: [allowed], reviewers: ['one', 'two', 'one'], reviewersObservedAt: '2026-12-06T12:00:00.000Z', workers: ['worker', 'worker'], workersObservedAt: '2026-12-06T12:00:00.000Z' } }, async base => {
    const body = await get(base);
    assert.deepEqual(body.reviewer_roster, { agents: ['one', 'two'], observed_at: '2026-12-06T12:00:00.000Z' });
    assert.deepEqual(body.worker_roster, { agents: ['worker'], observed_at: '2026-12-06T12:00:00.000Z' });
  });
});
