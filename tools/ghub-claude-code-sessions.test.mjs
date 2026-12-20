import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeCodeSessionSource, mapClaudeCodeSnapshot } from './ghub-claude-code-sessions.mjs';
import { readSessions } from './ghub-sessions.mjs';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const iso = (offsetSeconds) => new Date(NOW.getTime() + offsetSeconds * 1000).toISOString();
const source = (snapshot, options = {}) => createClaudeCodeSessionSource({
  read: typeof snapshot === 'function' ? snapshot : () => snapshot,
  now: () => NOW.getTime(),
  ...options,
});
const page = (src) => readSessions({ sessionSource: src, now: NOW, staleAfterSeconds: 900 });

test('normal: a heartbeating session is reported with proven fields', async () => {
  const projected = await page(source({ sessions: [{
    id: 's1', workspace: '/workspace', connected: true, queue_depth: 0,
    turn_started_at: iso(-60), last_inbound_at: iso(-120), last_outbound_at: iso(-30),
    last_heartbeat_at: iso(-10), approval: { pending: false },
    prompt: 'secret', cwd: '/private',
  }] }));
  assert.equal(projected.adapter, 'claude-code');
  assert.equal(projected.complete, true);
  const [s] = projected.sessions;
  assert.equal(s.state, 'working');
  assert.equal(s.workspace, '/workspace');
  assert.equal(s.queue_depth, 0);
  assert.equal(s.attention.open, false);
  assert.equal(JSON.stringify(projected).includes('secret'), false);
  assert.equal(JSON.stringify(projected).includes('/private'), false);
});

test('silent: an attached session without observations is preserved and unproven', async () => {
  const projected = await page(source({ sessions: [{ id: 'quiet' }] }));
  assert.equal(projected.sessions.length, 1);
  const [s] = projected.sessions;
  assert.equal(s.state, 'unknown');
  assert.equal(projected.complete, false);
  assert.equal(s.attention.open, false);
  assert.ok(JSON.stringify(s).includes('attention'), 'the gap is named');
});

test('waiting: a pending approval is distinct from a fresh heartbeat', async () => {
  const projected = await page(source({ sessions: [{
    id: 'w', last_heartbeat_at: iso(-5),
    approval: { pending: true, kind: 'permission', since: iso(-600), summary: 'Run tests?' },
  }] }));
  const [s] = projected.sessions;
  assert.equal(s.state, 'waiting');
  assert.equal(s.attention.kind, 'permission');
  assert.equal(s.attention.since, iso(-600));
  assert.equal(s.liveness.state, 'working');
});

test('waiting: an unknown approval kind and missing time stay null', async () => {
  const [s] = (await page(source({ sessions: [{ id: 'w', approval: { pending: true, kind: 'weird' } }] }))).sessions;
  assert.equal(s.state, 'waiting');
  assert.equal(s.attention.kind, null);
  assert.equal(s.attention.since, null);
});

test('unavailable: a failing read reports the source unavailable', async () => {
  const projected = await page(source(() => { throw new Error('gone'); }));
  assert.equal(projected.complete, false);
  assert.deepEqual(projected.sessions, []);
  assert.equal(projected.source, 'unavailable');
});

test('partial failure keeps valid sessions and reports the rest', async () => {
  const projected = await page(source({ unreadable: 1, sessions: [null, { id: '' }, { id: 'a', last_heartbeat_at: iso(-1) }, { id: 'a' }] }));
  assert.equal(projected.sessions.length, 1);
  assert.equal(projected.complete, false);
  assert.ok(projected.incomplete_reasons.includes('unreadable-record'));
});

test('reads are bounded and report the cut', async () => {
  const sessions = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, last_heartbeat_at: iso(-1) }));
  const mapped = mapClaudeCodeSnapshot({ sessions }, { observedAt: iso(0), maxSessions: 3 });
  assert.equal(mapped.sessions.length, 3);
  assert.equal(mapped.windowed, true);
  const projected = await page(source({ sessions }, { maxSessions: 3 }));
  assert.ok(projected.incomplete_reasons.includes('windowed-read'));
});

test('an ended session reports done and invalid fields are dropped', async () => {
  const [s] = (await page(source({ sessions: [{
    id: 'e', ended: true, ended_at: iso(-30), queue_depth: -1, workspace: 7, last_inbound_at: 'nope',
  }] }))).sessions;
  assert.equal(s.state, 'done');
  assert.equal(s.queue_depth, null);
  assert.equal(s.last_inbound_at, null);
});

test('a read function is required', () => {
  assert.throws(() => createClaudeCodeSessionSource({}), TypeError);
});
