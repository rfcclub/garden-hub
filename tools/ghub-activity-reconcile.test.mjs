import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileActivity } from './ghub-activity-reconcile.mjs';

const NOW = Date.parse('2026-01-01T00:10:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const row = (o = {}) => ({ order_id: 'ord_0000000001', attempt: 1, is_current: 1, lane: 'review', kind: 'review',
  assignee: 'rev', repo: 'a/b', issue: null, pr_number: 5, state: 'running',
  execution_started_at: iso(NOW - 300_000), lease_renewed_at: iso(NOW - 10_000),
  lease_expires_at: iso(NOW + 60_000), ...o });
const lane = (...rows) => ({ available: true, rows });
const sig = (o = {}) => ({ event_id: 'e1', agent_id: 'rev', session_id: 's1', state: 'working', activity: 'revision_started',
  observed_at: NOW - 5_000, since: NOW - 5_000, ...o });

test('silent running reviewer is working from the lane alone, since execution start', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row()) });
  assert.equal(r.agents[0].state, 'working');
  assert.equal(r.agents[0].state_since, NOW - 300_000);
  assert.deepEqual([r.counts.review, r.counts.work, r.counts.agents], [1, 0, 1]);
});

test('lease expiry boundary is stale at now >= expiry, and a signal cannot renew it', () => {
  const edge = row({ lease_expires_at: iso(NOW) });
  const r = reconcileActivity({ now: NOW, lane: lane(edge), signals: [sig({ order_id: 'ord_0000000001', attempt: 1 })] });
  assert.equal(r.orders[0].state, 'stale');
  assert.equal(r.counts.total, 0);
  const before = reconcileActivity({ now: NOW - 1, lane: lane(edge) });
  assert.equal(before.orders[0].state, 'working');
});

test('missing lease deadline is unknown liveness; claimed is reserved, not running', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row({ lease_expires_at: null }), row({ order_id: 'ord_0000000002', state: 'claimed', execution_started_at: null })) });
  assert.equal(r.orders[0].state, 'unknown');
  assert.equal(r.orders[1].state, 'reserved');
  assert.equal(r.counts.total, 0);
});

test('retry by the same agent: delayed signal from the previous attempt is unmatched', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row({ attempt: 2 })),
    signals: [sig({ order_id: 'ord_0000000001', attempt: 1 })] });
  assert.equal(r.unmatched[0].reason, 'attempt_mismatch');
  assert.equal(r.orders[0].session_linked, false);
  assert.equal(r.agents[0].sessions[0].animate, false);
});

test('matching attempt links the session; unlinked order and session stay separate', () => {
  const linked = reconcileActivity({ now: NOW, lane: lane(row()), signals: [sig({ order_id: 'ord_0000000001', attempt: 1 })] });
  assert.deepEqual(linked.orders[0].sessions, ['s1']);
  const apart = reconcileActivity({ now: NOW, lane: lane(row()), signals: [sig()] });
  assert.equal(apart.orders[0].session_linked, false);
  assert.equal(apart.agents[0].sessions.length, 1);
});

test('a signal never attaches by display name: wrong assignee is unmatched', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row({ assignee: 'other' })), signals: [sig({ order_id: 'ord_0000000001', attempt: 1 })] });
  assert.equal(r.unmatched[0].reason, 'assignee_mismatch');
});

test('missing view gives null counts; empty view gives zero; independent evidence stays', () => {
  const down = reconcileActivity({ now: NOW, lane: { available: false, rows: [] }, signals: [sig()] });
  assert.equal(down.counts.total, null);
  assert.equal(down.sources.lane, 'unavailable');
  assert.equal(down.agents[0].sessions[0].state, 'working');
  const empty = reconcileActivity({ now: NOW, lane: lane() });
  assert.equal(empty.counts.total, 0);
  assert.equal(empty.sources.lane, 'ok');
});

test('terminal attempts and old attempts stay out of active counts; queued is backlog', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row({ state: 'succeeded' }), row({ is_current: 0 }),
    row({ order_id: 'ord_0000000003', state: 'queued', attempt: null, assignee: null })) });
  assert.equal(r.counts.total, 0);
  assert.equal(r.counts.backlog, 1);
});

test('orders and distinct agents are counted separately', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row(), row({ order_id: 'ord_0000000002' })) });
  assert.deepEqual([r.counts.total, r.counts.agents], [2, 1]);
});

test('direct and log copies dedupe by event id; log never overwrites newer direct', () => {
  const r = reconcileActivity({ now: NOW, signals: [sig()], logs: [sig({ event_id: 'e1' }),
    sig({ event_id: 'l2', state: 'waiting', activity: 'waiting_for_input', observed_at: NOW - 60_000 })] });
  assert.equal(r.agents[0].sessions[0].state, 'working');
  assert.equal(r.agents[0].sessions[0].source, 'direct');
  assert.equal(r.eventIds.filter((x) => x === 'e1').length, 1);
});

test('log is a labelled fallback when direct is stale and the log is newer', () => {
  const r = reconcileActivity({ now: NOW, signals: [sig({ observed_at: NOW - 600_000 })],
    logs: [sig({ event_id: 'l1', state: 'waiting', activity: 'waiting_for_input', observed_at: NOW - 20_000 })] });
  const s = r.agents[0].sessions[0];
  assert.equal(s.state, 'waiting');
  assert.equal(s.source, 'log');
  assert.equal(s.fallback, true);
});

test('stale working signal is stale; online with no evidence is unknown, never idle', () => {
  const stale = reconcileActivity({ now: NOW, signals: [sig({ observed_at: NOW - 600_000 })] });
  assert.equal(stale.agents[0].state, 'stale');
  const gone = reconcileActivity({ now: NOW, signals: [sig({ state: 'disconnected', activity: 'disconnected' })] });
  assert.equal(gone.agents[0].state, 'unknown');
  assert.equal(gone.agents[0].presence, 'reachable');
});

test('waiting interactive session and explicit idle are distinct', () => {
  const r = reconcileActivity({ now: NOW, signals: [
    sig({ event_id: 'w', session_id: 'sw', state: 'waiting', activity: 'waiting_for_input' }),
    sig({ event_id: 'i', agent_id: 'idle1', session_id: 'si', state: 'idle', activity: 'available_for_work' })] });
  const by = Object.fromEntries(r.agents.map((a) => [a.agent_id, a.state]));
  assert.deepEqual(by, { rev: 'waiting', idle1: 'idle' });
});

test('concurrent sessions of one agent stay distinct, and one ending keeps the other', () => {
  const r = reconcileActivity({ now: NOW, signals: [sig({ event_id: 'a', session_id: 'sa' }),
    sig({ event_id: 'b', session_id: 'sb', state: 'disconnected', activity: 'disconnected' })] });
  assert.equal(r.agents[0].sessions.length, 2);
  assert.equal(r.agents[0].state, 'working');
});

test('animation fires once: replayed or stale snapshots do not animate', () => {
  const first = reconcileActivity({ now: NOW, signals: [sig()] });
  assert.equal(first.agents[0].sessions[0].animate, true);
  const replay = reconcileActivity({ now: NOW + 1000, signals: [sig()], seenEventIds: first.eventIds });
  assert.equal(replay.agents[0].sessions[0].animate, false);
  const old = reconcileActivity({ now: NOW, signals: [sig({ event_id: 'old', observed_at: NOW - 600_000 })] });
  assert.equal(old.agents[0].sessions[0].animate, false);
});

test('repository events are history: a push is not editing; merge by another actor is not the author', () => {
  const r = reconcileActivity({ now: NOW, signals: [
    sig({ event_id: 'p', activity: 'revision_pushed', kind: 'revision_pushed', repo: 'a/b', pr: 5, head_sha: 'abc1234' }),
    sig({ event_id: 'm', activity: 'pr_merged', kind: 'pr_merged', repo: 'a/b', pr: 5, merge_sha: 'def5678', actor: 'human', pr_author: 'rev', observed_at: NOW - 1000 })] });
  const a = r.agents[0];
  assert.equal(a.state, 'unknown');
  assert.equal(a.history[0].kind, 'pr_merged');
  assert.equal(a.history[0].by_author, false);
  assert.equal(a.history[0].url, 'https://github.com/a/b/pull/5');
});

test('events without verified identity are listed as unmatched', () => {
  const r = reconcileActivity({ now: NOW, logs: [{ event_id: 'x', observed_at: NOW }] });
  assert.equal(r.unmatched[0].reason, 'unverified_identity');
  assert.equal(r.agents.length, 0);
});

test('lane stays visible with no agent reports', () => {
  const r = reconcileActivity({ now: NOW, lane: lane(row()), signals: [], logs: [] });
  assert.equal(r.orders.length, 1);
});
