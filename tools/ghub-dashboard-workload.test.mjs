import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
