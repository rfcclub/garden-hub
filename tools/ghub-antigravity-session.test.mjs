// Antigravity read-only session source (issue #192).
// Run: node --test tools/ghub-antigravity-session.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAntigravitySessionSource, readSessions, sessionIdFor } from './ghub-sessions.mjs';

const ID = 'antigravity';
const NOW = new Date('2026-12-08T12:00:00.000Z');
const iso = (ms) => new Date(NOW.getTime() + ms).toISOString();
const MIN = 60_000;
const rec = (instance_id, type, ts) => ({ event_id: `${instance_id}-${type}-${ts}`, ts, type, agent_id: 'a', instance_id, runtime: ID, source: ID });
const make = (read, extra = {}) => createAntigravitySessionSource({ read, now: () => NOW, ...extra });
const page = (source) => readSessions({ sessionSource: source, now: () => NOW, staleAfterSeconds: 7200 });
const byId = (p, id) => p.sessions.find((s) => s.id === sessionIdFor(ID, id));

test('source: default id, no read gives an empty stamped answer', () => {
  const answer = createAntigravitySessionSource({ now: () => NOW }).read();
  assert.equal(createAntigravitySessionSource().id, ID);
  assert.deepEqual(answer.records, []);
  assert.equal(answer.observedAt, iso(0));
});

test('source: the probe observation instant is kept, else the host clock stamps', () => {
  assert.equal(make(() => ({ observedAt: iso(-5 * MIN), records: [] })).read().observedAt, iso(-5 * MIN));
  assert.equal(make(() => ({ observedAt: 'nope', records: [] })).read().observedAt, iso(0));
  assert.equal(make(() => []).read().observedAt, iso(0));
});

test('source: a malformed answer rejects instead of looking empty', () => {
  assert.throws(() => make(() => null).read(), TypeError);
  assert.throws(() => make(() => 'x').read(), TypeError);
});

test('Antigravity-1 normal: a heartbeating session is working and complete', async () => {
  const p = await page(make(() => [rec('a', 'SESSION_STARTED', iso(-50 * MIN)), rec('a', 'HEARTBEAT', iso(-5 * MIN))]));
  assert.equal(p.source, 'available');
  assert.equal(p.complete, true);
  assert.equal(p.adapter, ID);
  assert.equal(p.sessions.length, 1);
  assert.equal(p.sessions[0].state, 'working');
  assert.equal(p.sessions[0].provenance.source, ID);
});

test('Antigravity-2 silent: no records is available but not complete', async () => {
  const p = await page(make(() => ({ observedAt: iso(0), records: [] })));
  assert.equal(p.source, 'available');
  assert.equal(p.complete, false);
  assert.deepEqual(p.sessions, []);
  assert.ok(p.incomplete_reasons.includes('empty-source'));
});

test('Antigravity-3 waiting: a declared approval wait is waiting while heartbeats stay fresh', async () => {
  const p = await page(make(() => ({
    observedAt: iso(0),
    records: [rec('fresh', 'HEARTBEAT', iso(-2 * MIN)), rec('wait', 'HEARTBEAT', iso(-2 * MIN))],
    sessions: [{ id: 'wait', attention: { open: true, kind: 'permission', since: iso(-30 * MIN) } }],
  })));
  assert.equal(byId(p, 'fresh').state, 'working');
  const waiting = byId(p, 'wait');
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.liveness.state, 'working');
  assert.equal(waiting.attention.kind, 'permission');
  assert.equal(waiting.attention.since, iso(-30 * MIN));
});

test('Antigravity-4 unavailable: a throwing read is unavailable, not empty', async () => {
  const p = await page(make(() => { throw new Error('offline'); }));
  assert.equal(p.source, 'unavailable');
  assert.equal(p.complete, false);
  assert.deepEqual(p.sessions, []);
  assert.ok(p.incomplete_reasons.includes('source-unavailable'));
});

test('Antigravity-5 attached without observations: declared sessions are preserved', async () => {
  const p = await page(make(() => ({
    observedAt: iso(0),
    records: [],
    sessions: [{ id: 'idle', attention: { open: false } }, { id: 'ask', attention: { open: true, kind: 'question' } }],
  })));
  assert.equal(p.sessions.length, 2);
  assert.equal(byId(p, 'idle').state, 'unknown');
  assert.equal(byId(p, 'idle').liveness.observed_at, null);
  assert.equal(byId(p, 'ask').state, 'waiting');
  assert.equal(byId(p, 'ask').attention.since, null, 'an unproven wait age is not invented');
});

test('Antigravity-6 partial failure: unreadable records are reported and valid ones kept', async () => {
  const p = await page(make(() => ({ observedAt: iso(0), records: [rec('good', 'HEARTBEAT', iso(-MIN))], unreadable: 2 })));
  assert.equal(p.source, 'available');
  assert.equal(p.complete, false);
  assert.ok(p.incomplete_reasons.includes('unreadable-record'));
  assert.equal(byId(p, 'good').state, 'working');
});

test('Antigravity-7 bounded read: records past the bound keep the newest and report a window', async () => {
  const records = Array.from({ length: 10 }, (_, i) => rec(`r${i}`, 'HEARTBEAT', iso(-(10 - i) * MIN)));
  const source = make(() => records, { maxRecords: 3 });
  const answer = source.read();
  assert.equal(answer.records.length, 3);
  assert.deepEqual(answer.records.map((r) => r.instance_id), ['r7', 'r8', 'r9']);
  const p = await page(source);
  assert.equal(p.complete, false);
  assert.ok(p.incomplete_reasons.includes('windowed-read'));
  assert.equal(p.sessions.length, 3);
});

test('Antigravity-8 unknown fields: extra record or answer fields do not leak', async () => {
  const r = { ...rec('x', 'HEARTBEAT', iso(-MIN)), payload: { secret: 'token' }, extra: 1 };
  const p = await page(make(() => ({ observedAt: iso(0), records: [r], mystery: { deep: true } })));
  assert.equal(p.sessions.length, 1);
  assert.ok(!JSON.stringify(p).includes('token'));
  assert.ok(!('mystery' in p));
});
