// Live map activity for paired devices: metadata from the mesh database.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { createDashboardServer } from './ghub-dashboard.mjs';
import { classifyPath } from './ghub-client.mjs';
import { readMeshActivity } from './ghub-mesh-activity.mjs';
import { createPairingStore } from './ghub-pairing.mjs';

const OWNER = 'owner-token-owner-token-owner-token-0001';
const A = 'alpha-claude-1111aaaa@host-a';
const B = 'beta-codex-2222bbbb@host-a';
const NOW = Date.parse('2030-01-01T12:00:00.000Z');
const ago = seconds => new Date(NOW - seconds * 1000).toISOString();

function meshDb() {
  const path = join(mkdtempSync(join(tmpdir(), 'ghub-activity-')), 'mesh.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE realtime_conversations (conversation_id TEXT PRIMARY KEY, sender_endpoint_id TEXT NOT NULL,
      target_endpoint_id TEXT NOT NULL, created_at TEXT NOT NULL, origin_endpoint_id TEXT);
    CREATE TABLE realtime_events (conversation_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL,
      content TEXT, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, sequence));
    CREATE TABLE realtime_endpoints (address TEXT PRIMARY KEY, lease_expires_at TEXT NOT NULL, enabled INTEGER NOT NULL);`);
  const send = (id, sender, target, at, origin = null) => db.prepare(
    'INSERT INTO realtime_conversations VALUES (?, ?, ?, ?, ?)').run(id, sender, target, at, origin);
  const event = (id, sequence, type, at) => db.prepare(
    'INSERT INTO realtime_events VALUES (?, ?, ?, ?, ?)').run(id, sequence, type, 'SECRET-CONTENT', at);
  const endpoint = (address, lease, enabled = 1) => db.prepare(
    'INSERT INTO realtime_endpoints VALUES (?, ?, ?)').run(address, lease, enabled);
  return { path, db, send, event, endpoint };
}

test('ACTIVITY-1 sends and replies become directed events without any content', () => {
  const mesh = meshDb();
  mesh.send('old', A, B, ago(600));
  mesh.send('c1', 'mesh-service@local', B, ago(20), A);
  mesh.event('c1', 1, 'accepted', ago(20));
  mesh.event('c1', 2, 'replied', ago(5));
  mesh.send('c2', 'mesh-service@local', B, ago(3));
  mesh.endpoint(A, ago(-60));
  mesh.endpoint(B, ago(60));
  mesh.endpoint('gamma-omp-3333cccc@host-a', ago(-60), 0);
  const first = readMeshActivity(mesh.path, null, NOW);
  assert.deepEqual(first.events, [{ from: A, to: B, at: ago(20) }, { from: B, to: A, at: ago(5) }]);
  assert.deepEqual(first.agents, [{ id: A, online: true }]);
  assert.equal(JSON.stringify(first).includes('SECRET-CONTENT'), false);
});

test('ACTIVITY-2 a cursor returns only what is new', () => {
  const mesh = meshDb();
  mesh.send('c1', A, B, ago(10));
  const first = readMeshActivity(mesh.path, null, NOW);
  assert.deepEqual(readMeshActivity(mesh.path, first.cursor, NOW).events, []);
  mesh.send('c2', B, A, ago(1));
  mesh.event('c1', 1, 'replied', ago(2));
  const next = readMeshActivity(mesh.path, first.cursor, NOW);
  assert.deepEqual(next.events.map(event => event.at), [ago(2), ago(1)]);
  assert.notEqual(next.cursor, first.cursor);
  assert.equal(readMeshActivity(mesh.path, "1' OR 1=1", NOW).events.length, 3, 'a bad cursor is a first read');
});

test('ACTIVITY-3 no database, or not a mesh database, is unavailable', () => {
  assert.equal(readMeshActivity(null, null, NOW), null);
  assert.equal(readMeshActivity(join(tmpdir(), 'ghub-activity-missing.db'), null, NOW), null);
  const other = join(mkdtempSync(join(tmpdir(), 'ghub-activity-')), 'other.db');
  writeFileSync(other, 'not a database');
  assert.equal(readMeshActivity(other, null, NOW), null);
});

test('ACTIVITY-4 only a paired device token reads activity', async (t) => {
  const mesh = meshDb();
  const dir = mkdtempSync(join(tmpdir(), 'ghub-activity-pairing-'));
  const server = createDashboardServer({ sessionToken: OWNER, pairingDir: dir, meshActivityDb: mesh.path });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const store = createPairingStore({ dir });
  const { code } = await store.issueCode();
  const device = await store.redeem({ code, label: 'Phone' });
  const call = (path, token) => fetch('http://127.0.0.1:' + server.address().port + path,
    { headers: token ? { authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(5000) });
  assert.equal((await call('/api/device/activity')).status, 401);
  assert.equal((await call('/api/device/activity', OWNER)).status, 401);
  const answer = await call('/api/device/activity?since=0.0', device.token);
  assert.equal(answer.status, 200);
  assert.deepEqual((await answer.json()).events, []);
  assert.equal(classifyPath('GET', '/api/device/activity?since=1.2'), 8);
  assert.equal(classifyPath('POST', '/api/device/activity'), 3);
});

test('ACTIVITY-379 a reply stored as an event and as a new conversation is reported once', () => {
  const mesh = meshDb();
  mesh.send('c1', 'mesh-service@local', B, ago(20), A);
  mesh.event('c1', 1, 'replied', '2030-01-01T11:59:55.000Z');
  mesh.send('c2', B, A, '2030-01-01T11:59:55.004Z');
  const { events } = readMeshActivity(mesh.path, null, NOW);
  assert.deepEqual(events.map(e => [e.from, e.to]), [[A, B], [B, A]]);
});

test('ACTIVITY-379 a new exchange next to a reply in the same direction still counts', () => {
  const mesh = meshDb();
  mesh.send('c1', A, B, ago(20));
  mesh.event('c1', 1, 'replied', '2030-01-01T11:59:55.000Z');
  mesh.send('c2', B, A, '2030-01-01T11:59:55.004Z');
  mesh.send('c3', B, A, '2030-01-01T11:59:56.000Z');
  const { events } = readMeshActivity(mesh.path, null, NOW);
  assert.equal(events.length, 3);
});

test('ACTIVITY-5 a burst larger than one page arrives whole over two polls', () => {
  const mesh = meshDb();
  const first = readMeshActivity(mesh.path, null, NOW);
  for (let i = 0; i < 201; i += 1) mesh.send('b' + i, A, B, new Date(NOW - 1000 + i).toISOString());
  const one = readMeshActivity(mesh.path, first.cursor, NOW);
  assert.equal(one.events.length, 200);
  const two = readMeshActivity(mesh.path, one.cursor, NOW);
  assert.equal(two.events.length, 1);
  assert.equal(two.events[0].at, new Date(NOW - 1000 + 200).toISOString());
  assert.deepEqual(readMeshActivity(mesh.path, two.cursor, NOW).events, []);
});
