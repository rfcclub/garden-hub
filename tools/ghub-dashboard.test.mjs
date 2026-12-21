// ghub-dashboard tests - read-only dashboard, configuration and neutral labels.
// Run: node --test tools/ghub-dashboard.test.mjs
//
// The server binds IPv4 loopback in production. The tests speak HTTP over a
// Unix socket in a temporary directory so they never need a TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, utimesSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createDashboardServer, loadConfigFile } from './ghub-dashboard.mjs';

const DASHBOARD_DIR = fileURLToPath(new URL('../dashboard/', import.meta.url));

const SECRET_AGENT = 'agent-seven';
const SECRET_PROJECT = 'project-orchid';
const SECRET_REPO = 'example-org/example-repo';
const OTHER_REPO = 'other-org/other-repo';
const SECRET_PAYLOAD = 'payload-text-must-not-cross-the-boundary';
const SECRET_REASON = 'needs-owner: alpha';

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghd-${name}-`));
}

// --- fixtures -------------------------------------------------------------

function eventsDir(events) {
  const dir = tmpdirFor('events');
  const lines = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  writeFileSync(join(dir, 'events-2026-10.jsonl'), lines);
  return dir;
}

function event({ type = 'TASK_CLAIMED', agent = SECRET_AGENT, project = SECRET_PROJECT, payload = { note: SECRET_PAYLOAD } } = {}) {
  return {
    event_id: randomUUID(),
    ts: '2026-10-13T12:00:00.000Z',
    type,
    agent_id: agent,
    payload,
    ...(project ? { project } : {}),
  };
}

function worksDb(rows) {
  const path = join(tmpdirFor('works'), 'works.db');
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE works (repo TEXT NOT NULL, issue INTEGER NOT NULL, state TEXT NOT NULL,' +
      ' blocked_reason TEXT, pr_url TEXT, updated_at TEXT)',
  );
  const insert = db.prepare(
    'INSERT INTO works (repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.repo, row.issue, row.state, row.blocked_reason ?? null, row.pr_url ?? null, row.updated_at);
  }
  db.close();
  return path;
}

function workRow({
  repo = SECRET_REPO,
  issue = 8,
  state = 'blocked',
  blocked_reason = SECRET_REASON,
  pr_url = null,
  updated_at = '2026-10-13T12:00:00.000Z',
} = {}) {
  return { repo, issue, state, blocked_reason, pr_url, updated_at };
}

function changeWorksDb(path, statement, ...params) {
  const db = new DatabaseSync(path);
  try {
    db.prepare(statement).run(...params);
  } finally {
    db.close();
  }
}

const CONFIG = {
  agents: [SECRET_AGENT],
  projects: [SECRET_PROJECT],
  repositories: [SECRET_REPO],
  eventTypes: ['TASK_CLAIMED'],
  blockedReasons: [{ pattern: '^needs-owner', label: 'Needs an owner' }],
};

// --- harness --------------------------------------------------------------

async function start(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function get(socketPath, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: '127.0.0.1:7000', ...headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(options, fn) {
  const running = await start(options);
  try {
    return await fn(running);
  } finally {
    await running.close();
  }
}

// --- tests ----------------------------------------------------------------

test('DASH-001: without configuration every event label is neutral', async () => {
  const dir = eventsDir([event()]);
  await withServer({ eventsDir: dir }, async ({ socketPath }) => {
    const res = await get(socketPath, '/api/events');
    assert.equal(res.status, 200);
    for (const secret of [SECRET_AGENT, SECRET_PROJECT, SECRET_PAYLOAD, 'TASK_CLAIMED']) {
      assert.equal(res.body.includes(secret), false, `leaked ${secret}`);
    }
    const page = JSON.parse(res.body);
    assert.equal(page.source, 'available');
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].agent, 'Other agent');
    assert.equal(page.events[0].project, 'Other project');
    assert.equal(page.events[0].type, 'Other event');
    assert.deepEqual(Object.keys(page.events[0]).sort(), ['agent', 'project', 'ts', 'type']);
  });
});

test('DASH-002: without configuration every works value is neutral', async () => {
  const dbPath = worksDb([workRow({ pr_url: `https://github.com/${SECRET_REPO}/pull/8` })]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const res = await get(socketPath, '/api/works');
    assert.equal(res.status, 200);
    for (const secret of [SECRET_REPO, SECRET_REASON, 'alpha', 'github.com']) {
      assert.equal(res.body.includes(secret), false, `leaked ${secret}`);
    }
    const page = JSON.parse(res.body);
    assert.equal(page.source, 'available');
    assert.equal(page.works.length, 1);
    assert.equal(page.works[0].repository, 'Other repository');
    assert.equal(page.works[0].reason, 'Other reason');
    assert.equal(page.works[0].pr_url, null);
  });
});

test('DASH-003: without a database path the works endpoint reports unavailable', async () => {
  await withServer({}, async ({ socketPath }) => {
    const res = await get(socketPath, '/api/works');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { source: 'unavailable', works: [] });
    for (const text of ['error', 'ENOENT', 'sqlite', '.db']) {
      assert.equal(res.body.includes(text), false, `unexpected text ${text}`);
    }
  });
});

test('DASH-003: an unreadable database reports unavailable without error text', async () => {
  const dbPath = join(tmpdirFor('broken'), 'not-a-database.db');
  writeFileSync(dbPath, 'this is not a SQLite file');
  await withServer({ dbPath }, async ({ socketPath }) => {
    const res = await get(socketPath, '/api/works');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { source: 'unavailable', works: [] });
    assert.equal(res.body.includes(dbPath), false);
  });
});

test('DASH-004: configured names appear and unknown names stay neutral', async () => {
  const dir = eventsDir([
    event(),
    event({ agent: 'agent-unknown', project: 'project-unknown', type: 'BLOCKER_REPORTED' }),
  ]);
  const dbPath = worksDb([workRow(), workRow({ repo: OTHER_REPO, issue: 9 })]);
  await withServer({ config: CONFIG, dbPath, eventsDir: dir }, async ({ socketPath }) => {
    const events = JSON.parse((await get(socketPath, '/api/events')).body);
    const labels = events.events.map((ev) => `${ev.type}|${ev.agent}|${ev.project}`);
    assert.deepEqual(labels.sort(), ['Other event|Other agent|Other project', 'TASK_CLAIMED|agent-seven|project-orchid']);

    const works = JSON.parse((await get(socketPath, '/api/works')).body);
    const repositories = works.works.map((work) => work.repository);
    assert.deepEqual(repositories.sort(), ['Other repository', SECRET_REPO].sort());
    assert.equal((await get(socketPath, '/api/events')).body.includes(SECRET_PAYLOAD), false);
  });
});

test('DASH-005: only a pull-request URL of a configured repository is returned', async () => {
  const dbPath = worksDb([
    workRow({ issue: 8, pr_url: `https://github.com/${SECRET_REPO}/pull/8` }),
    { ...workRow({ issue: 9, repo: OTHER_REPO }), pr_url: `https://github.com/${OTHER_REPO}/pull/9` },
    workRow({ issue: 10, pr_url: `https://github.com/${SECRET_REPO}/issues/10` }),
    workRow({ issue: 11, pr_url: `https://gitlab.example/${SECRET_REPO}/pull/11` }),
  ]);
  await withServer({ config: CONFIG, dbPath }, async ({ socketPath }) => {
    const body = (await get(socketPath, '/api/works')).body;
    assert.equal(body.includes(OTHER_REPO), false);
    assert.equal(body.includes('/issues/10'), false);
    assert.equal(body.includes('gitlab.example'), false);
    const page = JSON.parse(body);
    assert.equal(page.works.length, 4);
    assert.deepEqual(
      page.works.map((work) => work.pr_url).sort(),
      [null, null, null, `https://github.com/${SECRET_REPO}/pull/8`].sort(),
    );
    const kept = page.works.find((work) => work.pr_url);
    assert.equal(kept.reason, 'Needs an owner');
  });
});

test('DASH-006: the page and its assets are served with a restrictive policy', async () => {
  await withServer({}, async ({ socketPath }) => {
    const page = await get(socketPath, '/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(page.body, /<title>/);

    const script = await get(socketPath, '/app.js');
    assert.equal(script.status, 200);
    assert.match(script.headers['content-type'], /^text\/javascript/);
    const style = await get(socketPath, '/styles.css');
    assert.equal(style.status, 200);
    assert.match(style.headers['content-type'], /^text\/css/);

    const favicon = await get(socketPath, '/favicon.svg');
    assert.equal(favicon.status, 200);
    assert.match(favicon.headers['content-type'], /^image\/svg\+xml/);
    assert.match(favicon.body, /<svg[^>]*viewBox/);
    assert.match(page.body, /<link rel="icon"[^>]*href="\/favicon\.svg"/);

    for (const name of ['index.html', 'app.js', 'styles.css']) {
      const text = readFileSync(join(DASHBOARD_DIR, name), 'utf8');
      for (const secret of [SECRET_AGENT, SECRET_PROJECT, SECRET_REPO, 'sqlite']) {
        assert.equal(text.includes(secret), false, `${name} contains ${secret}`);
      }
    }
    for (const asset of [page.body, script.body, style.body]) {
      for (const secret of [SECRET_AGENT, SECRET_PROJECT, SECRET_REPO]) {
        assert.equal(asset.includes(secret), false, `asset leaked ${secret}`);
      }
    }

    const missing = await get(socketPath, '/../package.json');
    assert.equal(missing.status, 404);
    const packageName = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
    assert.equal(missing.body.includes(packageName), false);
  });
});

test('DASH-007: only GET from a loopback host and origin is accepted', async () => {
  await withServer({}, async ({ socketPath }) => {
    const post = await get(socketPath, '/api/works', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET');

    const foreignHost = await get(socketPath, '/api/works', { headers: { host: 'example.com' } });
    assert.equal(foreignHost.status, 403);

    const foreignOrigin = await get(socketPath, '/api/works', {
      headers: { origin: 'http://example.com' },
    });
    assert.equal(foreignOrigin.status, 403);

    const localOrigin = await get(socketPath, '/api/works', {
      headers: { origin: 'http://127.0.0.1:7000' },
    });
    assert.equal(localOrigin.status, 200);

    const localhostHost = await get(socketPath, '/api/works', { headers: { host: 'localhost:7000' } });
    assert.equal(localhostHost.status, 200);
  });
});

test('DASH-008: pagination is bounded and a malformed cursor is rejected', async () => {
  const dir = eventsDir([event(), event({ agent: 'agent-unknown' })]);
  await withServer({ eventsDir: dir }, async ({ socketPath }) => {
    assert.equal((await get(socketPath, '/api/events?limit=1')).status, 200);
    assert.equal((await get(socketPath, '/api/events?limit=0')).status, 400);
    assert.equal((await get(socketPath, '/api/events?limit=1000')).status, 400);
    assert.equal((await get(socketPath, '/api/events?limit=abc')).status, 400);
    assert.equal((await get(socketPath, '/api/events?cursor=not-a-cursor')).status, 400);
    assert.equal((await get(socketPath, '/api/works?cursor=not-a-cursor')).status, 400);
    const limited = JSON.parse((await get(socketPath, '/api/events?limit=1')).body);
    assert.equal(limited.events.length, 1);
    assert.equal(typeof limited.next, 'string');
  });
});

test('DASH-009: a configuration file is loaded and validated', () => {
  const dir = tmpdirFor('config');
  const good = join(dir, 'dashboard.json');
  writeFileSync(good, JSON.stringify(CONFIG));
  const config = loadConfigFile(good);
  assert.deepEqual(config.agents, [SECRET_AGENT]);
  assert.deepEqual(config.repositories, [SECRET_REPO]);
  assert.deepEqual(config.eventTypes, ['TASK_CLAIMED']);
  assert.equal(config.blockedReasons.length, 1);

  assert.throws(() => loadConfigFile(join(dir, 'missing.json')), /configuration/i);

  const badType = join(dir, 'bad-type.json');
  writeFileSync(badType, JSON.stringify({ agents: 'agent-seven' }));
  assert.throws(() => loadConfigFile(badType), /agents/);

  const badPattern = join(dir, 'bad-pattern.json');
  writeFileSync(badPattern, JSON.stringify({ blockedReasons: ['[unclosed'] }));
  assert.throws(() => loadConfigFile(badPattern), /blockedReasons/);

  const badRepo = join(dir, 'bad-repo.json');
  writeFileSync(badRepo, JSON.stringify({ repositories: ['not-a-repository'] }));
  assert.throws(() => loadConfigFile(badRepo), /repositories/);
});

test('DASH-010: the works cursor survives rows leaving the blocked queue', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T10:00:00.000Z' }),
    workRow({ issue: 2, updated_at: '2026-10-13T11:00:00.000Z' }),
    workRow({ issue: 3, updated_at: '2026-10-13T12:00:00.000Z' }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const first = JSON.parse((await get(socketPath, '/api/works?limit=2')).body);
    assert.deepEqual(first.works.map((work) => work.issue), [3, 2]);
    assert.equal(typeof first.next, 'string');

    // The newest blocked row stops being blocked between the two pages.
    changeWorksDb(dbPath, "UPDATE works SET state = 'done' WHERE issue = 3");

    const second = JSON.parse(
      (await get(socketPath, `/api/works?limit=2&cursor=${first.next}`)).body,
    );
    assert.equal(second.source, 'available');
    assert.deepEqual(second.works.map((work) => work.issue), [1]);
    assert.equal(second.next, null);
  });
});

// Walks every page of /api/works and returns the pages in order.
async function worksPages(socketPath, limit) {
  const pages = [];
  let cursor = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const query = cursor === null ? `?limit=${limit}` : `?limit=${limit}&cursor=${cursor}`;
    const page = JSON.parse((await get(socketPath, `/api/works${query}`)).body);
    assert.equal(page.source, 'available');
    pages.push(page);
    if (page.next === null) return pages;
    cursor = page.next;
  }
  throw new Error('works pagination did not terminate');
}

test('DASH-012: rows sharing a timestamp and issue across repositories are never skipped', async () => {
  const rows = [];
  for (let index = 1; index <= 7; index += 1) {
    for (let issue = 1; issue <= 13; issue += 1) {
      rows.push(
        workRow({ repo: `org-${index}/repo-${index}`, issue, updated_at: '2026-10-13T12:00:00.000Z' }),
      );
    }
  }
  const dbPath = worksDb(rows);
  // The repositories are configured so the neutral label does not collapse
  // seven repositories into one and hide a skipped row.
  const config = { repositories: Array.from({ length: 7 }, (_, index) => `org-${index + 1}/repo-${index + 1}`) };
  await withServer({ config, dbPath }, async ({ socketPath }) => {
    const shown = (await worksPages(socketPath, 10)).flatMap((page) => page.works);
    assert.equal(shown.length, rows.length);
    assert.equal(shown.filter((work) => work.issue === 12).length, 7);
    const unique = new Set(shown.map((work) => `${work.repository}|${work.issue}`));
    assert.equal(unique.size, rows.length);
  });
});

test('DASH-013: mixed timestamp offsets are ordered by instant, not by text', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T12:00:00.000Z' }),
    workRow({ issue: 2, updated_at: '2026-10-13T13:00:00+02:00' }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const page = JSON.parse((await get(socketPath, '/api/works')).body);
    assert.deepEqual(page.works.map((work) => work.issue), [1, 2]);
    assert.deepEqual(page.works.map((work) => work.updated_at), [
      '2026-10-13T12:00:00.000Z',
      '2026-10-13T11:00:00.000Z',
    ]);
    const walked = (await worksPages(socketPath, 1)).flatMap((each) => each.works);
    assert.deepEqual(walked.map((work) => work.issue), [1, 2]);
  });
});

test('DASH-021: offsetless works timestamps display the instant used for ordering', async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/Toronto';
  try {
    const dbPath = worksDb([
      workRow({ issue: 1, updated_at: '2026-10-13T13:00:00' }),
      workRow({ issue: 2, updated_at: '2026-10-13T14:00:00.000Z' }),
    ]);
    await withServer({ dbPath }, async ({ socketPath }) => {
      const response = await get(socketPath, '/api/works');
      assert.equal(response.status, 200);
      const page = JSON.parse(response.body);
      assert.equal(page.source, 'available');
      assert.deepEqual(page.works.map(({ issue, updated_at }) => ({ issue, updated_at })), [
        { issue: 2, updated_at: '2026-10-13T14:00:00.000Z' },
        { issue: 1, updated_at: '2026-10-13T13:00:00.000Z' },
      ]);
      const walked = (await worksPages(socketPath, 1)).flatMap((each) => each.works);
      assert.deepEqual(walked.map(({ issue, updated_at }) => ({ issue, updated_at })), [
        { issue: 2, updated_at: '2026-10-13T14:00:00.000Z' },
        { issue: 1, updated_at: '2026-10-13T13:00:00.000Z' },
      ]);
    });
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('DASH-022: works timestamps reflect the SQLite instant at precision and year boundaries', async () => {
  // Ask this runtime's SQLite to format its sort instant. SQLite versions can
  // differ at sub-millisecond boundaries, so do not assume a rounding rule.
  const oracle = new DatabaseSync(':memory:');
  let expectedByIssue;
  try {
    const asUtc = oracle.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', julianday(?)) AS value");
    expectedByIssue = Object.fromEntries([
      [5, '2026-10-13T13:00:59.9996Z'],
      [1, '2026-10-13T13:00:00.1235+02:00'],
      [2, '1970-01-01T00:00:00.0005Z'],
      [3, '1969-12-31T23:59:59.9995Z'],
    ].map(([issue, value]) => {
      const result = asUtc.get(value).value;
      assert.equal(typeof result, 'string', `SQLite cannot format ${value}`);
      return [issue, result];
    }));
  } finally {
    oracle.close();
  }
  const dbPath = worksDb([
    workRow({ issue: 5, updated_at: '2026-10-13T13:00:59.9996Z' }),
    workRow({ issue: 1, updated_at: '2026-10-13T13:00:00.1235+02:00' }),
    workRow({ issue: 2, updated_at: '1970-01-01T00:00:00.0005Z' }),
    workRow({ issue: 3, updated_at: '1969-12-31T23:59:59.9995Z' }),
    workRow({ issue: 4, updated_at: '0000-01-01T00:00:00+14:00' }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const page = JSON.parse((await get(socketPath, '/api/works')).body);
    assert.equal(page.source, 'available');
    assert.deepEqual(page.works.map(({ issue, updated_at }) => ({ issue, updated_at })), [
      { issue: 5, updated_at: expectedByIssue[5] },
      { issue: 1, updated_at: expectedByIssue[1] },
      { issue: 2, updated_at: expectedByIssue[2] },
      { issue: 3, updated_at: expectedByIssue[3] },
      { issue: 4, updated_at: '-000001-12-31T10:00:00.000Z' },
    ]);
  });
});

test('DASH-023: SQLite-unparseable works timestamps retain their previous fallback', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T12:00:00.000Z' }),
    workRow({ issue: 2, updated_at: 'October 13, 2026 13:00 UTC' }),
    workRow({ issue: 3, updated_at: 'not-a-date' }),
    workRow({ issue: 4, updated_at: null }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const walked = (await worksPages(socketPath, 1)).flatMap((each) => each.works);
    assert.deepEqual(walked.map(({ issue, updated_at }) => ({ issue, updated_at })), [
      { issue: 1, updated_at: '2026-10-13T12:00:00.000Z' },
      { issue: 4, updated_at: null },
      { issue: 3, updated_at: null },
      { issue: 2, updated_at: '2026-10-13T13:00:00.000Z' },
    ]);
  });
});

test('DASH-024: SQLite-recognized time-only and Julian day strings show their sort instants', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '13:00' }),
    workRow({ issue: 2, updated_at: '2451545' }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const page = JSON.parse((await get(socketPath, '/api/works')).body);
    assert.equal(page.source, 'available');
    assert.deepEqual(page.works.map(({ issue, updated_at }) => ({ issue, updated_at })), [
      { issue: 1, updated_at: '2000-01-01T13:00:00.000Z' },
      { issue: 2, updated_at: '2000-01-01T12:00:00.000Z' },
    ]);
  });
});

test('DASH-025: SQLite-parseable BLOB keeps null output and SQLite sort order', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T14:00:00.000Z' }),
    workRow({ issue: 2, updated_at: Buffer.from('2026-10-13T13:00:00') }),
    workRow({ issue: 3, updated_at: '2026-10-13T12:00:00.000Z' }),
  ]);
  const oracle = new DatabaseSync(dbPath);
  try {
    const row = oracle.prepare(
      "SELECT typeof(updated_at) AS storage, julianday(updated_at) AS actual, " +
        "julianday('2026-10-13T13:00:00') AS expected FROM works WHERE issue = 2",
    ).get();
    assert.equal(row.storage, 'blob');
    assert.equal(typeof row.actual, 'number');
    assert.equal(row.actual, row.expected);
  } finally {
    oracle.close();
  }
  const expected = [
    { issue: 1, updated_at: '2026-10-13T14:00:00.000Z' },
    { issue: 2, updated_at: null },
    { issue: 3, updated_at: '2026-10-13T12:00:00.000Z' },
  ];
  await withServer({ dbPath }, async ({ socketPath }) => {
    const response = await get(socketPath, '/api/works');
    assert.equal(response.status, 200);
    const page = JSON.parse(response.body);
    assert.equal(page.source, 'available');
    assert.deepEqual(page.works.map(({ issue, updated_at }) => ({ issue, updated_at })), expected);
    const walked = (await worksPages(socketPath, 1)).flatMap((each) => each.works);
    assert.deepEqual(walked.map(({ issue, updated_at }) => ({ issue, updated_at })), expected);
  });
});

test('DASH-014: a row without an updated_at timestamp is still reachable after page one', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T12:00:00.000Z' }),
    workRow({ issue: 2, updated_at: null }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const shown = (await worksPages(socketPath, 1)).flatMap((page) => page.works);
    assert.deepEqual(shown.map((work) => work.issue), [1, 2]);
    assert.equal(shown[1].updated_at, null);
  });
});

test('DASH-015: one-row pages reach a tie across repositories and an undated row', async () => {
  const dbPath = worksDb([
    workRow({ repo: 'org1/repo1', issue: 12, updated_at: '2026-10-13T12:00:00.000Z' }),
    workRow({ repo: 'org2/repo2', issue: 12, updated_at: '2026-10-13T12:00:00.000Z' }),
    workRow({ repo: 'org3/repo3', issue: 12, updated_at: null }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const pages = await worksPages(socketPath, 1);
    assert.equal(pages.length, 3);
    const shown = pages.flatMap((page) => page.works);
    assert.equal(shown.length, 3);
    assert.deepEqual(shown.map((work) => work.issue), [12, 12, 12]);
    assert.equal(shown[2].updated_at, null);
    for (const page of pages) {
      assert.doesNotMatch(JSON.stringify(page.next), /repo1|repo2|repo3/);
    }
  });
});

test('DASH-011: the works cursor never duplicates a row that arrives at the top', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-10-13T10:00:00.000Z' }),
    workRow({ issue: 2, updated_at: '2026-10-13T11:00:00.000Z' }),
    workRow({ issue: 3, updated_at: '2026-10-13T12:00:00.000Z' }),
  ]);
  await withServer({ dbPath }, async ({ socketPath }) => {
    const first = JSON.parse((await get(socketPath, '/api/works?limit=2')).body);
    assert.deepEqual(first.works.map((work) => work.issue), [3, 2]);

    changeWorksDb(
      dbPath,
      "INSERT INTO works (repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, 4, 'blocked', ?, NULL, '2026-10-13T13:00:00.000Z')",
      SECRET_REPO,
      SECRET_REASON,
    );

    const second = JSON.parse(
      (await get(socketPath, `/api/works?limit=2&cursor=${first.next}`)).body,
    );
    assert.deepEqual(second.works.map((work) => work.issue), [1]);
    assert.equal(second.next, null);
  });
});

test('DASH-017: updates crossing a works cursor can skip or repeat rows', async (t) => {
  const scenarios = [
    {
      name: 'an unseen row moved ahead of the cursor is skipped',
      issue: 1,
      updatedAt: '2026-10-13T13:00:00.000Z',
      expected: [],
    },
    {
      name: 'a shown row moved behind the cursor is repeated',
      issue: 2,
      updatedAt: '2026-10-13T09:00:00.000Z',
      expected: [1, 2],
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const dbPath = worksDb([
        workRow({ issue: 1, updated_at: '2026-10-13T10:00:00.000Z' }),
        workRow({ issue: 2, updated_at: '2026-10-13T11:00:00.000Z' }),
        workRow({ issue: 3, updated_at: '2026-10-13T12:00:00.000Z' }),
      ]);
      await withServer({ dbPath }, async ({ socketPath }) => {
        const firstResponse = await get(socketPath, '/api/works?limit=2');
        assert.equal(firstResponse.status, 200);
        const first = JSON.parse(firstResponse.body);
        assert.equal(first.source, 'available');
        assert.deepEqual(first.works.map((work) => work.issue), [3, 2]);
        assert.equal(typeof first.next, 'string');

        changeWorksDb(dbPath, 'UPDATE works SET updated_at = ? WHERE issue = ?', scenario.updatedAt, scenario.issue);

        const nextResponse = await get(socketPath, `/api/works?limit=2&cursor=${first.next}`);
        assert.equal(nextResponse.status, 200);
        const next = JSON.parse(nextResponse.body);
        assert.equal(next.source, 'available');
        assert.deepEqual(next.works.map((work) => work.issue), scenario.expected);
        assert.equal(next.next, null);
      });
    });
  }
});

test('DASH-016: a row whose issue is not a positive integer never ends the paging', async () => {
  const stamp = '2026-10-13T12:00:00.000Z';
  const path = worksDb([
    workRow({ issue: 9, updated_at: stamp }),
    workRow({ issue: 8.5, updated_at: stamp }),
    workRow({ issue: 7, updated_at: stamp }),
    workRow({ issue: 6, updated_at: stamp }),
    workRow({ issue: '5x', updated_at: stamp }),
    workRow({ issue: 2 ** 60, updated_at: stamp }),
    workRow({ issue: 4, updated_at: stamp }),
  ]);
  for (const limit of [1, 2, 3, 60]) {
    await withServer({ dbPath: path }, async ({ socketPath }) => {
      const pages = await worksPages(socketPath, limit);
      const issues = pages.flatMap((page) => page.works.map((work) => work.issue));
      assert.equal(issues.length, 7, `limit ${limit} reached every blocked row`);
      assert.deepEqual(
        issues.filter((issue) => issue !== null).sort((a, b) => b - a),
        [9, 7, 6, 4],
      );
      assert.equal(issues.filter((issue) => issue === null).length, 3);
    });
  }
});

// Needs-the-owner queue, based solely on explicitly configured blocked work.
const QUEUE_CONFIG = {
  ...CONFIG,
  ownerActionable: ['^needs-owner'],
  queueStaleAfterSeconds: 3600,
};

async function getQueue(socketPath) {
  const response = await get(socketPath, '/api/queue');
  assert.equal(response.status, 200);
  const queue = JSON.parse(response.body);
  const category = queue.categories.find((entry) => entry.id === 'blocked-work');
  assert.ok(category);
  return { queue, category, body: response.body };
}

test('QUEUE-REFRESH-01: missing refresh configuration defaults to 60 seconds', async () => {
  for (const config of [undefined, {}, QUEUE_CONFIG]) {
    await withServer({ config }, async ({ socketPath }) => {
      const { queue } = await getQueue(socketPath);
      assert.equal(queue.refresh_seconds, 60);
    });
  }
});

test('QUEUE-REFRESH-02: configured interval is returned for direct and file configuration', async () => {
  for (const interval of [1, 5, 2147483]) {
    await withServer({ config: { ...QUEUE_CONFIG, queueRefreshSeconds: interval } }, async ({ socketPath }) => {
      const { queue } = await getQueue(socketPath);
      assert.equal(queue.refresh_seconds, interval);
    });
  }
  const configPath = join(tmpdirFor('queue-config'), 'config.json');
  writeFileSync(configPath, JSON.stringify({ ...QUEUE_CONFIG, queueRefreshSeconds: 17 }));
  await withServer({ configPath }, async ({ socketPath }) => {
    const { queue } = await getQueue(socketPath);
    assert.equal(queue.refresh_seconds, 17);
  });
});

test('QUEUE-REFRESH-03: invalid intervals fail configuration before serving', () => {
  for (const value of [0, -1, 1.5, '5', null, true, 2147484, Infinity, NaN]) {
    assert.throws(() => createDashboardServer({ config: { queueRefreshSeconds: value } }), /queueRefreshSeconds/);
  }
});

test('QUEUE-2-01: an absent rule and an unreadable source never claim an empty complete queue', async () => {
  const dbPath = worksDb([workRow({ updated_at: new Date().toISOString() })]);
  await withServer({ dbPath, config: CONFIG }, async ({ socketPath }) => {
    const { category, queue } = await getQueue(socketPath);
    assert.equal(category.status, 'rule-missing');
    assert.equal(queue.source, 'unknown');
    assert.equal(category.complete, false);
    assert.deepEqual(category.items, []);
  });
  await withServer({ config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.status, 'unavailable');
    assert.equal(category.complete, false);
    assert.deepEqual(category.items, []);
  });
});

test('QUEUE-2-02: stale and unknown sources are not authoritative empty queues', async () => {
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  const stalePath = worksDb([workRow({ state: 'done', updated_at: old.toISOString() })]);
  utimesSync(stalePath, old, old);
  await withServer({ dbPath: stalePath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.status, 'stale');
    assert.equal(category.complete, false);
    assert.deepEqual(category.items, []);
  });
  const emptyPath = worksDb([]);
  await withServer({ dbPath: emptyPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.status, 'unknown');
    assert.equal(category.complete, false);
    assert.deepEqual(category.items, []);
  });
  const undatedPath = worksDb([workRow({ state: 'done', updated_at: 'not-a-time' })]);
  await withServer({ dbPath: undatedPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.status, 'unknown');
    assert.equal(category.complete, false);
  });
  // A recently touched WAL is activity, not proof of an upstream sync.
  const walPath = worksDb([workRow({ state: 'done', updated_at: old.toISOString() })]);
  const writer = new DatabaseSync(walPath);
  try {
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec("UPDATE works SET blocked_reason='recent-activity'");
    utimesSync(walPath, old, old);
    assert.equal(existsSync(`${walPath}-wal`), true);
    await withServer({ dbPath: walPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
      const { category } = await getQueue(socketPath);
      assert.equal(category.status, 'unknown');
      assert.equal(category.complete, false);
    });
  } finally {
    writer.close();
  }
});

test('QUEUE-2-03: repository matching ignores case, while text and links stay allowlisted', async () => {
  const dbPath = worksDb([
    workRow({ repo: SECRET_REPO.toUpperCase(), issue: 18, updated_at: new Date().toISOString(), pr_url: 'https://example.invalid/unsafe' }),
    workRow({ repo: OTHER_REPO, issue: 19, updated_at: new Date().toISOString() }),
  ]);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { queue, category, body } = await getQueue(socketPath);
    assert.equal(category.items.length, 1);
    assert.equal(category.status, 'unknown');
    assert.equal(category.complete, false);
    assert.equal(category.items[0].repository, SECRET_REPO);
    assert.equal(category.items[0].issue, 18);
    assert.equal(category.items[0].description, 'Needs an owner');
    assert.equal(category.items[0].link.href, `https://github.com/${SECRET_REPO}/issues/18`);
    assert.equal(body.includes(SECRET_REASON), false);
    assert.equal(body.includes('example.invalid'), false);
    assert.equal(body.includes(OTHER_REPO), false);
    assert.ok(Number.isFinite(queue.refresh_seconds) && queue.refresh_seconds > 0);
  });
});

test('QUEUE-LINK-01: only canonical positive PR numbers override the issue link', async (t) => {
  for (const [number, kind] of [['0', 'issue'], ['0001', 'issue'], ['1', 'pull-request'], ['10', 'pull-request']]) {
    await t.test(`PR number ${number}`, async () => {
      const prUrl = `https://github.com/${SECRET_REPO}/pull/${number}`;
      const dbPath = worksDb([workRow({ issue: 8, pr_url: prUrl, updated_at: new Date().toISOString() })]);
      await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
        const { category } = await getQueue(socketPath);
        assert.equal(category.items.length, 1);
        assert.deepEqual(category.items[0].link, kind === 'issue'
          ? { href: `https://github.com/${SECRET_REPO}/issues/8`, label: 'Issue', kind: 'issue' }
          : { href: prUrl, label: 'Pull request', kind: 'pull-request' });
      });
    });
  }
});

test('QUEUE-2-04: filter before limiting and sort the full match set for triage', async () => {
  const fresh = new Date().toISOString();
  const rows = Array.from({ length: 110 }, (_, i) => workRow({ issue: i + 1, blocked_reason: 'waiting-for-build', updated_at: fresh }));
  rows.push(workRow({ issue: 1200, updated_at: new Date(Date.now() - 20 * 60_000).toISOString() }));
  rows.push(workRow({ issue: 1300, updated_at: null }));
  rows.push(workRow({ repo: OTHER_REPO, issue: 1400, updated_at: fresh }));
  const dbPath = worksDb(rows);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.deepEqual(category.items.map((item) => item.issue), [1300, 1200]);
    assert.equal(category.status, 'unknown');
    assert.equal(category.complete, false);
    assert.equal(category.truncated, false);
  });
});

test('QUEUE-2-07: distinct source rows sharing a repo and issue keep distinct identities', async () => {
  const stamp = new Date().toISOString();
  const dbPath = worksDb([
    workRow({ repo: SECRET_REPO, issue: 18, updated_at: stamp }),
    workRow({ repo: SECRET_REPO.toUpperCase(), issue: 18, updated_at: stamp }),
  ]);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.items.length, 2);
    assert.equal(new Set(category.items.map((item) => item.id)).size, 2);
    assert.deepEqual(category.items.map((item) => item.repository), [SECRET_REPO, SECRET_REPO]);
  });
});

test('QUEUE-2-08: timestamps use UTC instants, unknown ages sort first, and ties are deterministic', async () => {
  const dbPath = worksDb([
    workRow({ issue: 1, updated_at: '2026-01-01 12:00:00' }),
    workRow({ issue: 2, updated_at: '2026-01-01T15:00:00+02:00' }),
    workRow({ issue: 3, updated_at: null }),
    workRow({ issue: 4, updated_at: '2026-01-01T12:00:00Z' }),
    workRow({ issue: 5, updated_at: new Date(Date.now() + 86400_000).toISOString() }),
  ]);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.deepEqual(category.items.slice(0, 2).map((item) => item.age_seconds), [null, null]);
    assert.deepEqual(category.items.slice(2).map((item) => item.issue), [1, 4, 2]);
    assert.deepEqual(category.items.slice(2).map((item) => item.observed_at), [
      '2026-01-01T12:00:00.000Z', '2026-01-01T12:00:00.000Z', '2026-01-01T13:00:00.000Z',
    ]);
    const again = await getQueue(socketPath);
    assert.deepEqual(again.category.items.map((item) => item.id), category.items.map((item) => item.id));
  });
});

test('QUEUE-2-05: a cutoff describes matching rows and preserves stale status', async () => {
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  const rows = Array.from({ length: 101 }, (_, i) => workRow({ issue: i + 1, updated_at: old.toISOString() }));
  const dbPath = worksDb(rows);
  utimesSync(dbPath, old, old);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.equal(category.status, 'stale');
    assert.equal(category.complete, false);
    assert.equal(category.truncated, true);
    assert.equal(category.items.length, 100);
  });
});

test('QUEUE-2-06: more than 100 works remain reachable when a row arrives above the cursor', async () => {
  const stamp = new Date().toISOString();
  const rows = Array.from({ length: 150 }, (_, i) => workRow({ issue: i + 1, updated_at: stamp }));
  const dbPath = worksDb(rows);
  await withServer({ dbPath, config: CONFIG }, async ({ socketPath }) => {
    const first = JSON.parse((await get(socketPath, '/api/works?limit=100')).body);
    assert.equal(first.source, 'available');
    assert.equal(first.works.length, 100);
    assert.equal(typeof first.next, 'string');
    changeWorksDb(dbPath,
      "INSERT INTO works (repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, 1000, 'blocked', ?, NULL, ?)",
      SECRET_REPO, SECRET_REASON, new Date(Date.now() + 1000).toISOString());
    const second = JSON.parse((await get(socketPath, `/api/works?limit=100&cursor=${first.next}`)).body);
    assert.equal(second.works.length, 50);
    assert.equal(second.next, null);
    const allIssues = [...first.works, ...second.works].map((work) => work.issue);
    assert.equal(new Set(allIssues).size, 150);
    assert.equal(allIssues.includes(1000), false);
  });
});

test('QUEUE-2-09: cutoff follows triage order and is false for exactly 100 matches', async () => {
  const stamp = new Date().toISOString();
  const rows = Array.from({ length: 100 }, (_, i) => workRow({ issue: i + 1, updated_at: stamp }));
  const dbPath = worksDb(rows);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const first = await getQueue(socketPath);
    assert.equal(first.category.items.length, 100);
    assert.equal(first.category.truncated, false);
    changeWorksDb(dbPath,
      "INSERT INTO works (repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, 999, 'blocked', ?, NULL, ?)",
      SECRET_REPO, SECRET_REASON, new Date(Date.now() - 1800_000).toISOString());
    const second = await getQueue(socketPath);
    assert.equal(second.category.items.length, 100);
    assert.equal(second.category.truncated, true);
    assert.equal(second.category.items[0].issue, 999);
  });
});

test('QUEUE-2-10: a resolved row disappears without claiming verified source freshness', async () => {
  const dbPath = worksDb([workRow({ updated_at: new Date().toISOString() })]);
  await withServer({ dbPath, config: QUEUE_CONFIG }, async ({ socketPath }) => {
    const before = await getQueue(socketPath);
    assert.equal(before.category.items.length, 1);
    changeWorksDb(dbPath, "UPDATE works SET state='done' WHERE issue=8");
    const after = await getQueue(socketPath);
    assert.deepEqual(after.category.items, []);
    assert.equal(after.category.status, 'unknown');
    assert.equal(after.category.complete, false);
  });
});

// Rowids are inserted as BigInts so the fixture includes exact SQLite integers,
// including values which cannot be represented safely as JavaScript numbers.
const ROWID_STAMP = '2026-10-13T12:00:00.000Z';
const ROWID_ROWS = [
  { rowid: 9223372036854775807n, pr: 1, updated_at: ROWID_STAMP },
  { rowid: 9007199254740992n, pr: 2, updated_at: ROWID_STAMP },
  { rowid: 9007199254740991n, pr: 3, updated_at: ROWID_STAMP },
  { rowid: 9007199254740990n, pr: 4, updated_at: ROWID_STAMP },
  { rowid: 8n, pr: 5, updated_at: ROWID_STAMP },
  { rowid: 0n, pr: 6, updated_at: null },
  { rowid: -9007199254740990n, pr: 7, updated_at: null },
  { rowid: -9007199254740991n, pr: 8, updated_at: ROWID_STAMP },
  { rowid: -9007199254740992n, pr: 9, updated_at: ROWID_STAMP },
  { rowid: -9223372036854775808n, pr: 10, updated_at: null },
];
const rowidPrUrl = (number) => `https://github.com/${SECRET_REPO}/pull/${number}`;

function worksDbWithRowids(rows) {
  const path = worksDb([]);
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare(
      'INSERT INTO works (rowid, repo, issue, state, blocked_reason, pr_url, updated_at)' +
        " VALUES (?, ?, 8, 'blocked', ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(row.rowid, SECRET_REPO, SECRET_REASON, rowidPrUrl(row.pr), row.updated_at);
    }
    const stored = db.prepare('SELECT CAST(rowid AS TEXT) AS rowid FROM works').all();
    assert.deepEqual(new Set(stored.map((row) => row.rowid)), new Set(rows.map((row) => row.rowid.toString())));
  } finally {
    db.close();
  }
  return path;
}

test('DASH-020: unsafe rowids do not hide safe boundary rows in paginated works', async () => {
  const dbPath = worksDbWithRowids(ROWID_ROWS);
  const expected = [3, 4, 5, 8, 6, 7].map(rowidPrUrl);
  for (const limit of [1, 2, 3, 60]) {
    await withServer({ config: CONFIG, dbPath }, async ({ socketPath }) => {
      const shown = (await worksPages(socketPath, limit)).flatMap((page) => page.works);
      const actual = shown.map((work) => work.pr_url);
      assert.deepEqual(actual, expected, `limit ${limit}: safe rows are ordered and unsafe rows are excluded`);
      assert.equal(new Set(actual).size, expected.length, `limit ${limit}: each safe row appears once`);
      assert.deepEqual(shown.map((work) => work.updated_at), [ROWID_STAMP, ROWID_STAMP, ROWID_STAMP, ROWID_STAMP, null, null]);
    });
  }
});

test('DASH-020: a readable database with only unsafe rowids returns an available empty page', async () => {
  const dbPath = worksDbWithRowids(ROWID_ROWS.filter((row) => [1, 2, 9, 10].includes(row.pr)));
  await withServer({ config: CONFIG, dbPath }, async ({ socketPath }) => {
    const response = await get(socketPath, '/api/works?limit=1');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { source: 'available', works: [], next: null });
  });
});

test('DASH-020: an existing numeric works cursor keeps its position around unsafe rowids', async () => {
  const dbPath = worksDbWithRowids(ROWID_ROWS);
  const db = new DatabaseSync(':memory:');
  let instant;
  try {
    instant = db.prepare('SELECT julianday(?) AS instant').get(ROWID_STAMP).instant;
  } finally {
    db.close();
  }
  // Construct the old numeric format independently of the server's encoder.
  const cursor = Buffer.from(JSON.stringify({ instant, issue: 8, rowid: 8 })).toString('base64url');
  await withServer({ config: CONFIG, dbPath }, async ({ socketPath }) => {
    const response = await get(socketPath, `/api/works?limit=60&cursor=${cursor}`);
    assert.equal(response.status, 200);
    const page = JSON.parse(response.body);
    assert.equal(page.source, 'available');
    assert.deepEqual(page.works.map((work) => work.pr_url), [8, 6, 7].map(rowidPrUrl));
    assert.equal(page.next, null);
  });
});

test('DASH-020: owner queue retains a large rowid while works stays available', async () => {
  const dbPath = worksDbWithRowids([
    { rowid: 9007199254740992n, pr: 1, updated_at: ROWID_STAMP },
    { rowid: 8n, pr: 2, updated_at: ROWID_STAMP },
  ]);
  await withServer({ config: QUEUE_CONFIG, dbPath }, async ({ socketPath }) => {
    const { category } = await getQueue(socketPath);
    assert.notEqual(category.status, 'unavailable');
    assert.deepEqual(new Set(category.items.map((item) => item.id)), new Set(['works:9007199254740992', 'works:8']));
    const response = await get(socketPath, '/api/works?limit=1');
    const page = JSON.parse(response.body);
    assert.equal(page.source, 'available');
    assert.deepEqual(page.works.map((work) => work.pr_url), [rowidPrUrl(2)]);
    assert.equal(page.next, null);
  });
});

test('DASH-RX-1: local runtime retains partial rows and uses separate credentials', async () => {
  const { createServer } = await import('node:http');
  const calls = [];
  const peer = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization]);
    if (req.url.endsWith('/inbox')) res.writeHead(503);
    res.end(JSON.stringify({ workspaceRoot: '/fixture' }));
  });
  await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
  try {
    const dir = eventsDir([]);
    const tokenFile = join(dir, 'runtime.token');
    writeFileSync(tokenFile, 'fixture-runtime', { mode: 0o600 });
    const reasonix = { port: String(peer.address().port), runtimeId: 'r1', tokenFile };
    await withServer({ eventsDir: dir, sessionToken: 'fixture-dashboard', reasonix }, async ({ socketPath }) => {
      assert.equal((await get(socketPath, '/api/sessions')).status, 401);
      assert.equal(calls.length, 0);
      const response = await get(socketPath, '/api/sessions', { headers: { authorization: 'Bearer fixture-dashboard' } });
      const page = JSON.parse(response.body);
      assert.deepEqual(calls.sort(), ['inbox', 'status'].map(path => ['GET', '/rt/r1/' + path, 'Bearer fixture-runtime']));
      assert.equal(page.source_status.find(s => s.id === 'event-log').read, true);
      assert.equal(page.source_status.find(s => s.id === 'reasonix').read, false);
      assert.equal(page.sessions[0].workspace, '/fixture');
      assert.equal(page.complete, false);
      assert.ok(!response.body.includes('fixture-runtime'));
    });
    assert.throws(() => createDashboardServer({ reasonix, sessionToken: 'fixture-runtime' }), /separate/);
  } finally { peer.close(); }
});

test('DASH-RX-2: invalid runtime configuration fails before listening', () => {
  for (const port of [undefined, '0', '65536', '1@example.invalid', '1.5']) {
    assert.throws(() => createDashboardServer({ reasonix: { port } }), /port/);
  }
  assert.throws(() => createDashboardServer({ reasonix: { port: '1234' } }), /runtime/);
  assert.throws(() => createDashboardServer({ reasonix: {}, sessionSources: [] }), /conflict/);
});
