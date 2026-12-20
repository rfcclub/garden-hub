import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexSessionSource } from './ghub-codex-session.mjs';
import { readSessions } from './ghub-sessions.mjs';

const observedAt = '2026-12-17T12:00:00.000Z';
const now = new Date(observedAt);
const page = (sessions, opts = {}) => readSessions({
  sessionSource: createCodexSessionSource({ readSnapshot: () => ({ observedAt, sessions }), ...opts }), now,
});
const row = (p, n = 0) => p.sessions[n];

test('normal: fresh heartbeat is working', async () => {
  const p = await page([{ id: 'c1', workspace: '/w', pendingApproval: false, lastHeartbeatAt: '2026-12-17T11:59:50.000Z' }]);
  assert.equal(row(p).state, 'working');
  assert.equal(row(p).attention.open, false);
});

test('silent: attached session without observations is preserved', async () => {
  const p = await page([{ id: 'c1' }]);
  assert.equal(p.sessions.length, 1);
  assert.equal(row(p).state, 'unknown');
  assert.equal(row(p).liveness.observed_at, null);
  assert.equal(p.complete, false);
});

test('waiting: approval is distinct from a stale heartbeat', async () => {
  const p = await page([{ id: 'c1', pendingApproval: true, lastHeartbeatAt: '2026-12-17T01:00:00.000Z' }]);
  assert.deepEqual(row(p).attention, { open: true, kind: 'permission', since: null, summary: null });
  assert.equal(row(p).state, 'waiting');
  assert.notEqual(row(p).liveness.state, 'fresh');
  assert.ok(row(p).provenance.unproven.includes('attention-since'));
});

test('unknown fields stay unknown', async () => {
  const p = await page([{ id: 'c1', queueDepth: -1, workspace: ' ', lastHeartbeatAt: 'bad' }]);
  assert.equal(row(p).queue_depth, null);
  assert.equal(row(p).workspace, null);
  assert.ok(row(p).provenance.unproven.includes("attention"));
});

test('unavailable: a failing or malformed read reports the source unavailable', async () => {
  const bad = [() => { throw new Error('down'); }, () => ({ observedAt, sessions: null }), () => ({ observedAt: 'x', sessions: [] })];
  for (const readSnapshot of bad) {
    const p = await readSessions({ sessionSource: createCodexSessionSource({ readSnapshot }), now });
    assert.deepEqual(p.incomplete_reasons, ['source-unavailable']);
    assert.deepEqual(p.sessions, []);
  }
});

test('partial failure keeps valid sessions and is reported', async () => {
  const p = await page([null, { id: ' ' }, { id: 'ok', lastHeartbeatAt: '2026-12-17T11:59:50.000Z' }]);
  assert.equal(p.sessions.length, 1);
  assert.equal(p.complete, false);
  assert.ok(p.incomplete_reasons.includes('unreadable-record'));
});

test('read is bounded and the shortfall is reported', async () => {
  const sessions = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const answer = await createCodexSessionSource({ readSnapshot: () => ({ observedAt, sessions }), maxSessions: 2 }).read();
  assert.equal(answer.sessions.length, 2);
  assert.equal(answer.windowed, true);
  const p = await page(sessions, { maxSessions: 2 });
  assert.ok(p.incomplete_reasons.includes('windowed-read'));
});

test('requires an explicit reader', () => {
  assert.throws(() => createCodexSessionSource(), TypeError);
});
