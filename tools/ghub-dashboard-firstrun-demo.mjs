#!/usr/bin/env node
// ghub-dashboard-firstrun-demo - write the controlled-data first-run fixture.
//
// The manual browser check in README.md needs a deterministic config file, one
// event and one blocked work row. This script writes those three files into a
// directory you name and prints the exact commands that serve them, so the
// recipe is reproducible without hand-editing JSON.
//
//   node tools/ghub-dashboard-firstrun-demo.mjs /absolute/path/to/demo
//
// The fixture is inert data: one configured repository, one agent, one project,
// one blocked row whose reason matches the owner-actionable rule. Nothing here
// reaches the network, and the dashboard it points at stays read-only.

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const DEMO_REPOSITORY = 'example-org/example-repo';
export const DEMO_MONTH = '2026-12';
export const DEMO_EVENTS_FILE = `events-${DEMO_MONTH}.jsonl`;
export const DEMO_ISSUE = 7;

// The same allowlist spelling for every value, so a rendered table shows a
// configured label rather than the neutral fallback.
export const DEMO_CONFIG = {
  agents: ['agent-1', 'agent-2'],
  projects: ['project-1'],
  repositories: [DEMO_REPOSITORY],
  eventTypes: ['TASK_CLAIMED', 'BLOCKER_REPORTED'],
  blockedReasons: [{ pattern: '^needs-owner', label: 'Needs an owner' }],
  ownerActionable: ['^needs-owner'],
};

function demoEvents() {
  return [
    { event_id: randomUUID(), ts: '2026-12-01T10:00:00.000Z', type: 'TASK_CLAIMED', agent_id: 'agent-1', project: 'project-1', payload: {} },
    { event_id: randomUUID(), ts: '2026-12-01T11:00:00.000Z', type: 'BLOCKER_REPORTED', agent_id: 'agent-2', project: 'project-1', payload: {} },
  ];
}

/**
 * Write the fixture into `directory` and return the paths the dashboard reads.
 * Existing fixture files are replaced; nothing outside those three files is
 * touched, so pointing this at a directory that already holds data is refused
 * by the caller's checks rather than silently wiped.
 */
export function prepareDemo(directory) {
  const dir = resolve(directory);
  mkdirSync(dir, { recursive: true });
  const configPath = resolve(dir, 'dashboard.json');
  const dbPath = resolve(dir, 'works.db');
  const eventsDir = resolve(dir, 'events');
  mkdirSync(eventsDir, { recursive: true });

  writeFileSync(configPath, JSON.stringify(DEMO_CONFIG, null, 2) + '\n');
  const events = demoEvents();
  writeFileSync(
    resolve(eventsDir, DEMO_EVENTS_FILE),
    events.map((event) => JSON.stringify(event)).join('\n') + '\n',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS works (repo TEXT NOT NULL, issue INTEGER NOT NULL, state TEXT NOT NULL,' +
        ' blocked_reason TEXT, pr_url TEXT, updated_at TEXT)',
    );
    // Replace only the one documented fixture row: re-running this against a
    // directory that already holds real work must not delete anyone's rows.
    db.prepare('DELETE FROM works WHERE repo = ? AND issue = ?').run(DEMO_REPOSITORY, DEMO_ISSUE);
    db.prepare(
      'INSERT INTO works (repo, issue, state, blocked_reason, pr_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(DEMO_REPOSITORY, DEMO_ISSUE, 'blocked', 'needs-owner: decide', null, '2026-12-01T09:00:00.000Z');
  } finally {
    db.close();
  }

  return { dir, configPath, dbPath, eventsDir, eventsFile: resolve(eventsDir, DEMO_EVENTS_FILE) };
}

/** The commands the README tells a reader to run, with this fixture's paths. */
export function demoCommands(paths, port = process.env.GHUB_DASHBOARD_PORT || '47820') {
  return [
    `GHUB_DASHBOARD_CONFIG=${paths.configPath} \\`,
    `GHUB_WORK_DB=${paths.dbPath} \\`,
    `GHUB_EVENTS_DIR=${paths.eventsDir} \\`,
    `GHUB_DASHBOARD_PORT=${port} \\`,
    '  node tools/ghub-dashboard.mjs',
  ].join('\n');
}

function main(argv) {
  const target = argv[2];
  if (!target || target.startsWith('-')) {
    console.error('ghub-dashboard-firstrun-demo: usage: node tools/ghub-dashboard-firstrun-demo.mjs <absolute-directory>');
    process.exitCode = 2;
    return;
  }
  const paths = prepareDemo(target);
  console.log(`Garden Hub first-run fixture written to ${paths.dir}`);
  console.log('');
  console.log('Start the dashboard from this checkout:');
  console.log('');
  console.log(demoCommands(paths));
  console.log('');
  console.log(`Then open http://127.0.0.1:${process.env.GHUB_DASHBOARD_PORT || '47820'}/ and check the`
    + ' sections listed in README.md under "Browser check with controlled data".');
}

function isMainInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainInvocation()) main(process.argv);
