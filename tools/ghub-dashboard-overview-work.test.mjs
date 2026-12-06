import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDashboardServer } from './ghub-dashboard.mjs';

const allowedRepo = 'fixture-org/fixture-project';
const otherRepo = 'outside-org/private-project';

function fixture(rows) {
  const path = join(mkdtempSync(join(tmpdir(), 'ghub-overview-')), 'work.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE works (repo TEXT, issue INTEGER, state TEXT, updated_at TEXT, blocked_reason TEXT, pr_url TEXT)');
  const insert = db.prepare('INSERT INTO works VALUES (?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const row of rows) {
    insert.run(row.repo ?? allowedRepo, row.issue, row.state ?? 'running',
      row.updated_at ?? '2026-12-06 12:30:00', 'private reason', 'https://invalid.example/private');
  }
  db.exec('COMMIT');
  db.close();
  return path;
}

async function withServer(options, fn) {
  const server = createDashboardServer(options);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('OVERVIEW-WORK-1: only allowlisted non-terminal recorded states cross the HTTP boundary', async () => {
  const dbPath = fixture([
    { repo: allowedRepo.toUpperCase(), issue: 4, state: 'running' },
    { issue: 5, state: 'in-review' },
    { issue: 6, state: 'revising' },
    { issue: 7, state: 'accepted' },
    { repo: otherRepo, issue: 8, state: 'running' },
  ]);
  await withServer({ dbPath, config: { repositories: [allowedRepo] } }, async base => {
    const response = await fetch(`${base}/api/work-overview`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.source, 'available');
    assert.equal(body.truncated, false);
    assert.ok(Number.isFinite(Date.parse(body.observed_at)));
    assert.deepEqual(body.works.map(row => row.issue).sort((a, b) => a - b), [4, 5, 6]);
    assert.equal(body.works.find(row => row.issue === 4).repository, allowedRepo);
    assert.equal(body.works.find(row => row.issue === 4).updated_at, '2026-12-06T12:30:00.000Z');
    assert.doesNotMatch(JSON.stringify(body), /outside-org|private reason|invalid\.example/);
  });
});

test('OVERVIEW-WORK-2: the cap follows scope filtering and exposes omitted matching work', async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({ repo: otherRepo, issue: i + 1 }));
  rows.push(...Array.from({ length: 1001 }, (_, i) => ({ repo: allowedRepo.toUpperCase(), issue: i + 1 })));
  const dbPath = fixture(rows);
  await withServer({ dbPath, config: { repositories: [allowedRepo] } }, async base => {
    const response = await fetch(`${base}/api/work-overview`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.source, 'available');
    assert.equal(body.works.length, 1000);
    assert.equal(body.truncated, true);
    assert.ok(body.works.every(row => row.repository === allowedRepo));
  });
});

test('OVERVIEW-WORK-3: a readable empty database differs from an unavailable source', async () => {
  await withServer({ dbPath: fixture([]), config: { repositories: [allowedRepo] } }, async base => {
    const response = await fetch(`${base}/api/work-overview`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.source, 'available');
    assert.deepEqual(body.works, []);
    assert.equal(body.truncated, false);
  });
  await withServer({ config: { repositories: [allowedRepo] } }, async base => {
    const response = await fetch(`${base}/api/work-overview`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.source, 'unavailable');
    assert.deepEqual(body.works, []);
  });
});

test('OVERVIEW-WORK-4: the overview remains GET-only and rejects an untrusted origin', async () => {
  await withServer({ dbPath: fixture([]), config: { repositories: [allowedRepo] } }, async base => {
    assert.equal((await fetch(`${base}/api/work-overview`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/api/work-overview`, { headers: { origin: 'https://outside.example' } })).status, 403);
  });
});
