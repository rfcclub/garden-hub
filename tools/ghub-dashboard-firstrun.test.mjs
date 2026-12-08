// ghub-dashboard first-run tests - the documented first-run path, as served.
// Run: node --test tools/ghub-dashboard-firstrun.test.mjs
//
// A first run has an event log and no work database. The page must still load
// and show its sections, the configured event source must be available, and
// the unconfigured sources must say "unavailable" rather than present an empty
// or healthy result. The server is reached over a Unix socket in a temporary
// directory, so no TCP port is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { createDashboardServer } from './ghub-dashboard.mjs';

const REPOSITORY = 'example-org/example-repo';

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghd-firstrun-${name}-`));
}

// The event schema the log validates, with the configured labels so nothing here
// depends on a neutral fallback.
function eventsDir() {
  const dir = tmpdirFor('events');
  const events = [
    { event_id: randomUUID(), ts: '2026-12-01T10:00:00.000Z', type: 'TASK_CLAIMED', agent_id: 'agent-1', project: 'project-1', payload: {} },
    { event_id: randomUUID(), ts: '2026-12-01T11:00:00.000Z', type: 'BLOCKER_REPORTED', agent_id: 'agent-2', project: 'project-1', payload: {} },
  ];
  writeFileSync(join(dir, 'events-2026-12.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  return dir;
}

async function start(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function get(socketPath, path) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method: 'GET', headers: { host: '127.0.0.1:47820' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// A works database with only the columns the dashboard reads, so the recipe
// needs no external tooling.
function withWorksDb(path, rows) {
  const db = new DatabaseSync(path);
  try {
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
  } finally {
    db.close();
  }
}

const CONFIG = {
  agents: ['agent-1', 'agent-2'],
  projects: ['project-1'],
  repositories: [REPOSITORY],
  eventTypes: ['TASK_CLAIMED', 'BLOCKER_REPORTED'],
  blockedReasons: [{ pattern: '^needs-owner', label: 'Needs an owner' }],
  ownerActionable: ['^needs-owner'],
};

test('FIRST-RUN-1: a first run with only an event log serves the page and its sections', async () => {
  await start({ config: CONFIG, eventsDir: eventsDir() }).then(async (server) => {
    try {
      const page = await get(server.socketPath, '/');
      assert.equal(page.status, 200, 'the page must load with no work database configured');
      assert.match(page.headers['content-type'], /^text\/html/);
      // The sections a first-run visitor is told to look for.
      assert.match(page.body, /id="queue-list"/, 'the owner queue section is on the page');
      assert.match(page.body, /id="events-body"/, 'the events section is on the page');
      assert.match(page.body, /id="works-body"/, 'the blocked-work section is on the page');
      // The health route the documented check calls answers from the event log.
      const health = await get(server.socketPath, '/api/events');
      assert.equal(health.status, 200, 'the documented health check must answer 200');
      const events = JSON.parse(health.body);
      assert.equal(events.source, 'available');
      assert.deepEqual(events.events.map((event) => event.type), ['BLOCKER_REPORTED', 'TASK_CLAIMED']);
      assert.deepEqual(events.events.map((event) => event.agent), ['agent-2', 'agent-1']);
    } finally {
      await server.close();
    }
  });
});

test('FIRST-RUN-2: unconfigured sources report unavailable, never an empty or healthy result', async () => {
  await start({ config: CONFIG, eventsDir: eventsDir() }).then(async (server) => {
    try {
      const works = await get(server.socketPath, '/api/works');
      assert.equal(works.status, 200);
      assert.equal(JSON.parse(works.body).source, 'unavailable', '/api/works must not look like an empty healthy list');

      const overview = await get(server.socketPath, '/api/work-overview');
      assert.equal(overview.status, 200);
      assert.equal(JSON.parse(overview.body).source, 'unavailable', '/api/work-overview must report unavailable');

      const queue = await get(server.socketPath, '/api/queue');
      assert.equal(queue.status, 200);
      const queueBody = JSON.parse(queue.body);
      // The rule is configured but the database is not: the source, not the rule,
      // is what is missing, and the category must not claim a complete empty queue.
      assert.equal(queueBody.source, 'unavailable');
      const category = queueBody.categories[0];
      assert.equal(category.status, 'unavailable');
      assert.equal(category.complete, false, 'an unavailable source is never a complete queue');
      assert.deepEqual(category.items, []);
    } finally {
      await server.close();
    }
  });
});

test('FIRST-RUN-3: the documented controlled-data recipe lights up all three sections', async () => {
  // This mirrors the browser-check recipe in the README: one config file, one
  // event, one blocked row. Everything the page offers is then available, so a
  // reader can tell an available section from the unavailable ones above.
  const dir = tmpdirFor('recipe');
  const configPath = join(dir, 'dashboard.json');
  writeFileSync(configPath, JSON.stringify(CONFIG));
  const dbPath = join(dir, 'works.db');
  await withWorksDb(dbPath, [
    { repo: REPOSITORY, issue: 7, state: 'blocked', blocked_reason: 'needs-owner: decide', updated_at: '2026-12-01T09:00:00.000Z' },
  ]);
  const server = await start({ configPath, dbPath, eventsDir: eventsDir() });
  try {
    const works = JSON.parse((await get(server.socketPath, '/api/works')).body);
    assert.equal(works.source, 'available');
    assert.deepEqual(works.works.map((work) => [work.repository, work.issue]), [[REPOSITORY, 7]]);

    const queue = JSON.parse((await get(server.socketPath, '/api/queue')).body);
    assert.notEqual(queue.categories[0].status, 'unavailable');
    assert.deepEqual(queue.categories[0].items.map((item) => item.issue), [7]);

    const overview = JSON.parse((await get(server.socketPath, '/api/work-overview')).body);
    assert.equal(overview.source, 'available');
  } finally {
    await server.close();
  }
});
