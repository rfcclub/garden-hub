// Standalone endpoint fixtures for the rowid pagination contract.  This file
// intentionally uses Node's test runner and an isolated SQLite database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createDashboardServer } from '../../../tools/ghub-dashboard.mjs';

const REPO = 'example-org/example-repo';
const STAMP = '2026-10-13T12:00:00.000Z';
const PR = (id) => `https://github.com/${REPO}/pull/${id}`;
const CONFIG = {
  agents: [], projects: [], repositories: [REPO], eventTypes: [], blockedReasons: [],
};
const SAFE_MAX = 9007199254740991n;
const SAFE_MIN = -SAFE_MAX;
const UNSAFE_POSITIVE = 9007199254740992n;
const UNSAFE_NEGATIVE = -9007199254740992n;

function makeDb(path, rows) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE works (repo TEXT NOT NULL, issue INTEGER NOT NULL, state TEXT NOT NULL, blocked_reason TEXT, pr_url TEXT, updated_at TEXT)');
    const insert = db.prepare('INSERT INTO works (rowid, repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, ?, 8, ?, NULL, ?, ?)');
    for (const { rowid, id, state = 'blocked', stamp = STAMP } of rows) insert.run(rowid, REPO, state, PR(id), stamp);
    // Check the setup itself; BigInt input must arrive as exact SQLite rowids.
    const found = db.prepare('SELECT CAST(rowid AS TEXT) AS rowid FROM works').all().map((row) => row.rowid);
    assert.deepEqual(new Set(found), new Set(rows.map(({ rowid }) => String(rowid))));
  } finally {
    db.close();
  }
}

async function withServer(buildDb, action) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-rowid20-'));
  const dbPath = join(dir, 'works.db');
  let server;
  try {
    buildDb(dbPath);
    server = createDashboardServer({ config: CONFIG, dbPath });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    await action(server.address().port);
  } finally {
    if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function page(port, query = '') {
  const response = await get(port, `/api/works${query}`);
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.source, 'available');
  return body;
}

async function walk(port, limit) {
  const works = [];
  let cursor = null;
  for (let count = 0; count < 20; count += 1) {
    const query = `?limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
    const current = await page(port, query);
    works.push(...current.works);
    if (current.next === null) return works;
    assert.equal(typeof current.next, 'string');
    cursor = current.next;
  }
  assert.fail('pagination did not terminate');
}

test('ROWID20 mixed safe and unsafe rowids are filtered before the page limit', async () => {
  const rows = [
    { rowid: UNSAFE_POSITIVE, id: 1 }, { rowid: SAFE_MAX, id: 2 },
    { rowid: 9n, id: 5, state: 'done' }, { rowid: 8n, id: 3 },
    { rowid: UNSAFE_NEGATIVE, id: 4 },
  ];
  await withServer((path) => makeDb(path, rows), async (port) => {
    const all = await walk(port, 1);
    const urls = all.map((work) => work.pr_url);
    assert.deepEqual(urls.filter((url) => url === PR(5)), [], 'safe done row must not be returned');
    assert.deepEqual(urls, [PR(2), PR(3)]);
    assert.equal(new Set(urls).size, 2);
  });
});

test('ROWID20 an all-unsafe database is available with an empty page', async () => {
  const rows = [{ rowid: UNSAFE_POSITIVE, id: 1 }, { rowid: UNSAFE_NEGATIVE, id: 2 }];
  await withServer((path) => makeDb(path, rows), async (port) => {
    assert.deepEqual(await page(port, '?limit=1'), { source: 'available', works: [], next: null });
  });
});

test('ROWID20 safe boundary rows with equal keys are reached once in order', async () => {
  const rows = [
    { rowid: UNSAFE_POSITIVE, id: 1 }, { rowid: SAFE_MAX, id: 2 },
    { rowid: 0n, id: 3 }, { rowid: SAFE_MIN, id: 4 }, { rowid: UNSAFE_NEGATIVE, id: 5 },
  ];
  await withServer((path) => makeDb(path, rows), async (port) => {
    for (const limit of [1, 2, 60]) {
      const urls = (await walk(port, limit)).map((work) => work.pr_url);
      assert.deepEqual(urls, [PR(2), PR(3), PR(4)], `page size ${limit}`);
      assert.equal(new Set(urls).size, 3);
    }
  });
});

test('ROWID20 safe null timestamp rows follow dated rows without duplication', async () => {
  const rows = [
    { rowid: 10n, id: 1 }, { rowid: 0n, id: 2, stamp: null },
    { rowid: -1n, id: 3, stamp: null }, { rowid: UNSAFE_POSITIVE, id: 4, stamp: null },
    { rowid: UNSAFE_NEGATIVE, id: 5, stamp: null },
  ];
  await withServer((path) => makeDb(path, rows), async (port) => {
    for (const limit of [1, 2]) {
      const works = await walk(port, limit);
      assert.deepEqual(works.map((work) => work.pr_url), [PR(1), PR(2), PR(3)]);
      assert.deepEqual(works.map((work) => work.updated_at), [STAMP, null, null]);
      assert.equal(new Set(works.map((work) => work.pr_url)).size, 3);
    }
  });
});

test('ROWID20 the previous numeric cursor format reaches the next safe rows', async () => {
  const rows = [
    { rowid: UNSAFE_POSITIVE, id: 1 }, { rowid: SAFE_MAX, id: 2 },
    { rowid: 8n, id: 3 }, { rowid: SAFE_MIN, id: 4 }, { rowid: UNSAFE_NEGATIVE, id: 5 },
  ];
  const sqlite = new DatabaseSync(':memory:');
  let instant;
  try { instant = sqlite.prepare('SELECT julianday(?) AS value').get(STAMP).value; } finally { sqlite.close(); }
  const cursor = Buffer.from(JSON.stringify({ instant, issue: 8, rowid: 8 })).toString('base64url');
  await withServer((path) => makeDb(path, rows), async (port) => {
    const result = await page(port, `?limit=60&cursor=${encodeURIComponent(cursor)}`);
    assert.deepEqual(result.works.map((work) => work.pr_url), [PR(4)]);
    assert.equal(result.next, null);
  });
});

test('ROWID20 an unreadable SQLite source remains unavailable', async () => {
  await withServer((path) => writeFileSync(path, 'not a SQLite database'), async (port) => {
    const result = await get(port, '/api/works');
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { source: 'unavailable', works: [] });
  });
});

test('ROWID20 the dashboard documentation discloses the inclusive rowid exclusion', () => {
  const readme = readFileSync(new URL('../../../docs/dashboard.md', import.meta.url), 'utf8');
  const dashboard = readme.split(/^## Dashboard\s*$/m)[1]?.split(/^## /m)[0];
  assert.ok(dashboard, 'docs/dashboard.md has a dashboard section');
  assert.match(dashboard, /\/api\/works/);
  assert.match(dashboard, /\browid\b/i);
  assert.match(dashboard, /-9007199254740991/);
  assert.match(dashboard, /(?:^|[^-\d])9007199254740991\b/);
  assert.match(dashboard, /\binclusive\b/i);
  assert.match(dashboard, /rows outside (?:that|the) range are omitted/i);
});
