import test from 'node:test';
import assert from 'node:assert/strict';
import { mapReasonixSession } from './ghub-reasonix-session.mjs';
import { projectSessions } from './ghub-sessions.mjs';

const observedAt = '2026-12-17T12:00:00.000Z';
const old = '2026-12-17T01:00:00.000Z';
const map = (status, inbox) => mapReasonixSession({ id: 'r1', observedAt, status, inbox });

test('maps a proved running approval without inventing its age', () => {
  const result = map({ running: true, workspaceRoot: '/workspace', decisions: [{ id: 'd', kind: 'tool_approval', ts: old }] }, { items: [], unrecovered: false });
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.sessions[0].attention, { open: true, kind: 'permission', since: null });
  assert.equal(result.sessions[0].queue_depth, 0);
  assert.equal(result.sessions[0].workspace, '/workspace');
  assert.equal(result.observedAt, observedAt);
});

test('each decision class and malformed shape preserves unknowns', () => {
  for (const [kind, expected] of [['tool_approval', 'permission'], ['ask', 'question'], ['plan_approval', null], ['recovery_approval', null], ['future', null]]) {
    assert.deepEqual(map({ decisions: [{ id: 'd', kind }] }).sessions[0].attention, { open: true, kind: expected, since: null });
  }
  for (const status of [{}, { decisions: null }, { decisions: {} }, { decisions: [null] }, { decisions: [{ kind: 42 }] }]) {
    const result = map(status, { items: [], unrecovered: true });
    assert.equal(result.sessions[0].attention, undefined);
    assert.equal(result.sessions[0].queue_depth, null);
    assert.deepEqual(result.records, []);
  }
  assert.deepEqual(map({ decisions: [] }).sessions[0].attention, { open: false });
  assert.equal(map({ running: false, decisions: [] }, { items: null }).sessions[0].queue_depth, null);
});

test('a valid decision survives malformed neighbours without guessing its class', () => {
  for (const decisions of [[{ id: 'd', kind: 'ask' }, null], [null, { id: 'd', kind: 'ask' }]]) {
    assert.deepEqual(map({ decisions }).sessions[0].attention, { open: true, kind: null, since: null });
  }
});

test('conflicting decision classes do not depend on order', () => {
  const decisions = [{ id: 'a', kind: 'ask' }, { id: 'b', kind: 'tool_approval' }];
  for (const list of [decisions, [...decisions].reverse()]) {
    assert.deepEqual(map({ decisions: list }).sessions[0].attention, { open: true, kind: null, since: null });
  }
});

test('running is independent of whether decisions are available', () => {
  const result = map({ running: true });
  assert.equal(result.sessions[0].attention, undefined);
  assert.deepEqual(result.records, []);
});

test('a running status does not become a reported heartbeat in the projection', () => {
  const result = map({ running: true, decisions: [] });
  const page = projectSessions({ adapterId: 'reasonix', records: result.records, observedAt: result.observedAt, declaredSessions: result.sessions, now: new Date(observedAt) });
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].liveness.state, 'unknown');
  assert.equal(page.sessions[0].liveness.observed_at, null);
  assert.equal(page.sessions[0].attention.open, false);
});

test('workspaceRoot identifies the workspace; cwd is the session directory', () => {
  assert.equal(map({ cwd: '/sessions', workspaceRoot: '/workspace' }).sessions[0].workspace, '/workspace');
  assert.equal(map({ cwd: '/sessions', workspaceRoot: '  ' }).sessions[0].workspace, null);
  assert.equal(map({ cwd: '/sessions' }).sessions[0].workspace, null);
});

test('queue depth excludes taken items and preserves held items', () => {
  const items = ['queued', 'steer_accepted', 'blocked', 'uncertain', 'running', 'steer_consumed'].map((state) => ({ state }));
  assert.equal(map({}, { items }).sessions[0].queue_depth, 4);
  assert.equal(map({}, { items, unrecovered: true }).sessions[0].queue_depth, null);
  assert.equal(map({}, { items: [], unrecovered: false }).sessions[0].queue_depth, 0);
  for (const item of [null, {}, { state: 'future' }, { state: 42 }]) {
    assert.equal(map({}, { items: [{ state: 'queued' }, item] }).sessions[0].queue_depth, null);
  }
  for (const unrecovered of [null, 0, 'false']) {
    assert.equal(map({}, { items: [], unrecovered }).sessions[0].queue_depth, null);
  }
});

test('an open decision and nonempty inbox survive projection without a fabricated age', () => {
  const result = map({ decisions: [{ id: 'd', kind: 'ask', ts: old }] }, { items: [{ state: 'queued' }, { state: 'blocked' }], unrecovered: false });
  const page = projectSessions({ adapterId: 'reasonix', records: result.records, observedAt: result.observedAt, declaredSessions: result.sessions, now: new Date(observedAt) });
  assert.equal(page.sessions.length, 1);
  const session = page.sessions[0];
  assert.deepEqual(session.attention, { open: true, kind: 'question', since: null, summary: null });
  assert.equal(session.queue_depth, 2);
  assert.ok(session.provenance.unproven.includes('attention-since'));
});

test('rejects malformed session identifiers and observation instants', () => {
  for (const id of [undefined, null, '', '  ', 42]) {
    assert.throws(() => mapReasonixSession({ id, observedAt }), TypeError);
  }
  for (const instant of [undefined, null, '', 'invalid', 42]) {
    assert.throws(() => mapReasonixSession({ id: 'r1', observedAt: instant }), TypeError);
  }
});

test('a sparse inbox cannot prove queue depth', () => {
  assert.equal(map({}, { items: new Array(1) }).sessions[0].queue_depth, null);
  assert.equal(map({}, { items: [{ state: 'queued' }, , { state: 'running' }] }).sessions[0].queue_depth, null);
});
