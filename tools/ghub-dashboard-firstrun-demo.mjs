#!/usr/bin/env node
// ghub-dashboard-firstrun-demo - write the controlled-data first-run fixture.
//
// The manual browser check in docs/dashboard.md needs a deterministic config file, one
// event and one blocked work row. This script writes those three files into a
// directory you name and prints the exact commands that serve them, so the
// recipe is reproducible without hand-editing JSON.
//
//   node tools/ghub-dashboard-firstrun-demo.mjs /absolute/path/to/demo
//
// The fixture is inert data: one configured repository, one agent, one project,
// one blocked row whose reason matches the owner-actionable rule. Nothing here
// reaches the network, and the dashboard it points at stays read-only.
//
// The script refuses to touch a directory that already holds any of those three
// files unless you pass --overwrite, so pointing it at real data cannot wipe a
// config or an event log by accident. With --overwrite the fixture files are
// rewritten and only the one documented row in works.db is replaced; other rows
// in that database are kept.

import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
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

// POSIX shell quoting: inside single quotes every byte is literal, and an
// embedded single quote is written as '\''. Paths come from the command line and
// are printed for a reader to copy, so an unquoted path containing a space would
// break the recipe and one containing `$(...)` would run a command.
export function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

/**
 * Write the fixture into `directory` and return the paths the dashboard reads.
 * Existing fixture files are refused unless `overwrite` is set, so this can be
 * pointed at a directory of real data without silently truncating it.
 */
export function prepareDemo(directory, { overwrite = false } = {}) {
  const dir = resolve(directory);
  const configPath = resolve(dir, 'dashboard.json');
  const dbPath = resolve(dir, 'works.db');
  const eventsDir = resolve(dir, 'events');
  const eventsFile = resolve(eventsDir, DEMO_EVENTS_FILE);

  const existing = [configPath, dbPath, eventsFile].filter((path) => existsSync(path));
  if (existing.length > 0 && !overwrite) {
    throw new Error(
      `refusing to overwrite existing files: ${existing.join(', ')};`
        + ' choose an empty directory or pass --overwrite',
    );
  }

  mkdirSync(dir, { recursive: true });
  mkdirSync(eventsDir, { recursive: true });

  const flags = { flag: overwrite ? 'w' : 'wx' };
  writeFileSync(configPath, JSON.stringify(DEMO_CONFIG, null, 2) + '\n', flags);
  const events = demoEvents();
  writeFileSync(
    eventsFile,
    events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    flags,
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

  return { dir, configPath, dbPath, eventsDir, eventsFile };
}

/** The commands the README tells a reader to run, with this fixture's paths. */
export function demoCommands(paths, port = process.env.GHUB_DASHBOARD_PORT || '47820') {
  return [
    `GHUB_DASHBOARD_CONFIG=${shellQuote(paths.configPath)} \\`,
    `GHUB_WORK_DB=${shellQuote(paths.dbPath)} \\`,
    `GHUB_EVENTS_DIR=${shellQuote(paths.eventsDir)} \\`,
    `GHUB_DASHBOARD_PORT=${shellQuote(port)} \\`,
    '  node tools/ghub-dashboard.mjs',
  ].join('\n');
}

const USAGE = 'usage: node tools/ghub-dashboard-firstrun-demo.mjs <absolute-directory> [--overwrite]';

function main(argv) {
  const args = argv.slice(2);
  const overwrite = args.includes('--overwrite');
  const positional = args.filter((arg) => arg !== '--overwrite');
  const target = positional[0];
  if (!target || target.startsWith('-') || positional.length > 1) {
    console.error(`ghub-dashboard-firstrun-demo: ${USAGE}`);
    process.exitCode = 2;
    return;
  }
  let paths;
  try {
    paths = prepareDemo(target, { overwrite });
  } catch (error) {
    console.error(`ghub-dashboard-firstrun-demo: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Garden Hub first-run fixture written to ${paths.dir}`);
  console.log('');
  console.log('Start the dashboard from this checkout:');
  console.log('');
  console.log(demoCommands(paths));
  console.log('');
  console.log(`Then open http://127.0.0.1:${process.env.GHUB_DASHBOARD_PORT || '47820'}/ and check the`
    + ' sections listed in docs/dashboard.md under "Browser check with controlled data".');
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
