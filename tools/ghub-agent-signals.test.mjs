import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  attachToHeartbeat, createSignalStore, signalFromOperation, validateSignal, MAX_SIGNAL_BYTES,
} from './ghub-agent-signals.mjs';

const T0 = 1_800_000_000_000;
const TOKEN = 'remote-secret';
const producers = [
  { id: 'host-local', remote: false, agents: ['eve-cli-1@mac'] },
  { id: 'vps-1', remote: true, agents: ['rina-cli-2@vps'], token_sha256: createHash('sha256').update(TOKEN).digest('hex') },
];
const local = { producer_id: 'host-local', local: true };
const remote = { producer_id: 'vps-1', credential: TOKEN };

function fixture(clock = { t: T0 }) {
  const store = createSignalStore({ producers, now: () => clock.t });
  let n = 0;
  const make = (producer, agent, session) => {
    let seq = 0;
    return (kind, extra = {}) => {
      seq += 1; n += 1;
      return { v: 1, event_id: `e${n}-${session}`, producer_id: producer, agent_id: agent, session_id: session,
        kind, seq, observed_at: clock.t, ...extra };
    };
  };
  return { store, clock, localSig: make('host-local', 'eve-cli-1@mac', 's-local'), remoteSig: make('vps-1', 'rina-cli-2@vps', 's-remote') };
}

test('SIGNAL-1: local and remote sessions walk accept, open, revise, merge, available', () => {
  const { store, clock, localSig, remoteSig } = fixture();
  const order = { order_id: 'ord_1', attempt: 2 };
  const steps = [
    ['issue_accepted', { repo: 'o/r', issue: 215, ...order }, 'issue_accepted'],
    ['pr_opened', { repo: 'o/r', pr: 9, ...order }, 'pr_opened'],
    ['revision_started', { repo: 'o/r', pr: 9, ...order }, 'revision_started'],
    ['revision_pushed', { repo: 'o/r', pr: 9, head_sha: 'abc1234', ...order }, 'revision_pushed'],
    ['pr_merged', { repo: 'o/r', pr: 9, merge_sha: 'def5678', actor: 'eve', pr_author: 'rina', ...order }, 'pr_merged'],
    ['available', {}, 'available_for_work'],
  ];
  for (const [make, channel, producer, session] of [[localSig, local, 'host-local', 's-local'], [remoteSig, remote, 'vps-1', 's-remote']]) {
    for (const [kind, extra, activity] of steps) {
      clock.t += 1000;
      assert.equal(store.ingest(make(kind, { ...extra }), channel).status, 'accepted', kind);
      assert.equal(store.snapshot(producer, session).activity, activity);
    }
    const snap = store.snapshot(producer, session);
    assert.equal(snap.state, 'idle');
    assert.equal(snap.merge_sha, undefined, 'available clears the PR evidence');
    assert.deepEqual(Object.keys(snap).filter((k) => /block|owner|attention/.test(k)), []);
  }
});

test('SIGNAL-2: merge keeps the actor apart from the PR author and needs merge evidence', () => {
  const { store, localSig } = fixture();
  assert.match(validateSignal(localSig('pr_merged', { repo: 'o/r', pr: 9 })), /merge_sha/);
  store.ingest(localSig('pr_merged', { repo: 'o/r', pr: 9, merge_sha: 'abcdef1', actor: 'eve', pr_author: 'rina' }), local);
  const snap = store.snapshot('host-local', 's-local');
  assert.equal(snap.actor, 'eve');
  assert.equal(snap.pr_author, 'rina');
});

test('SIGNAL-3: failed or unknown operations emit no success event', () => {
  const base = { producer_id: 'host-local', agent_id: 'eve-cli-1@mac', session_id: 's-local', event_id: 'x1', seq: 1, observed_at: T0 };
  assert.equal(signalFromOperation({ type: 'push', ok: false, repo: 'o/r', pr: 9, head_sha: 'abc1234' }, base), null);
  assert.equal(signalFromOperation({ type: 'push', repo: 'o/r', pr: 9, head_sha: 'abc1234' }, base), null);
  assert.equal(signalFromOperation({ type: 'nothing', ok: true }, base), null);
  const ok = signalFromOperation({ type: 'push', ok: true, repo: 'o/r', pr: 9, head_sha: 'abc1234' }, base);
  assert.equal(ok.kind, 'revision_pushed');
  assert.equal(validateSignal(ok), null);
});

test('SIGNAL-4: a failed push leaves the earlier state in place', () => {
  const { store, localSig } = fixture();
  store.ingest(localSig('revision_started', { repo: 'o/r', pr: 9 }), local);
  const failed = signalFromOperation({ type: 'push', ok: false }, {});
  assert.equal(failed, null);
  assert.equal(store.snapshot('host-local', 's-local').activity, 'revision_started');
});

test('SIGNAL-5: duplicates are idempotent and late events cannot undo newer state', () => {
  const { store, clock, localSig } = fixture();
  const a = localSig('issue_accepted', { repo: 'o/r', issue: 1 });
  const b = localSig('available');
  clock.t += 10;
  assert.equal(store.ingest(a, local).status, 'accepted');
  assert.equal(store.ingest(b, local).status, 'accepted');
  const before = JSON.stringify(store.snapshot('host-local', 's-local'));
  assert.equal(store.ingest(b, local).status, 'duplicate');
  assert.equal(store.ingest(a, local).status, 'duplicate');
  const late = { ...a, event_id: 'late-1' };
  assert.equal(store.ingest(late, local).status, 'stale');
  assert.equal(JSON.stringify(store.snapshot('host-local', 's-local')), before);
});

test('SIGNAL-6: a heartbeat keeps the state start, never clears a wait and never implies work', () => {
  const { store, clock, localSig } = fixture();
  store.ingest(localSig('waiting_input'), local);
  const since = store.snapshot('host-local', 's-local').since;
  clock.t += 30_000;
  assert.equal(store.ingest(localSig('heartbeat'), local).status, 'accepted');
  let snap = store.snapshot('host-local', 's-local');
  assert.equal(snap.state, 'waiting');
  assert.equal(snap.since, since);
  clock.t += 1000;
  store.ingest(localSig('resumed'), local);
  snap = store.snapshot('host-local', 's-local');
  assert.equal(snap.state, 'working');
  const workSince = snap.since;
  clock.t += 1000;
  store.ingest(localSig('pr_opened', { repo: 'o/r', pr: 3 }), local);
  assert.equal(store.snapshot('host-local', 's-local').since, workSince, 'same state keeps its start');
});

test('SIGNAL-7: a heartbeat for an unknown session creates no activity', () => {
  const { store, localSig } = fixture();
  store.ingest(localSig('heartbeat'), local);
  assert.equal(store.snapshot('host-local', 's-local'), null);
});

test('SIGNAL-8: a missed heartbeat turns the snapshot stale, not idle', () => {
  const { store, clock, localSig } = fixture();
  store.ingest(localSig('issue_accepted', { repo: 'o/r', issue: 1 }), local);
  assert.equal(store.snapshot('host-local', 's-local').freshness, 'fresh');
  clock.t += 5 * 60_000;
  const snap = store.snapshot('host-local', 's-local');
  assert.equal(snap.freshness, 'stale');
  assert.equal(snap.state, 'working');
});

test('SIGNAL-9: a disconnect without an idle signal reads disconnected', () => {
  const { store, clock, remoteSig } = fixture();
  store.ingest(remoteSig('issue_accepted', { repo: 'o/r', issue: 1 }), remote);
  clock.t += 1000;
  store.ingest(remoteSig('disconnected'), remote);
  assert.equal(store.snapshot('vps-1', 's-remote').state, 'disconnected');
});

test('SIGNAL-10: spoofed or missing identity is rejected', () => {
  const { store, localSig, remoteSig } = fixture();
  const reject = (sig, channel, pattern) => {
    const out = store.ingest(sig, channel);
    assert.equal(out.status, 'rejected');
    assert.match(out.reason, pattern);
  };
  reject(remoteSig('available'), { producer_id: 'vps-1', credential: 'wrong' }, /authentication/);
  reject(remoteSig('available'), { producer_id: 'vps-1' }, /authentication/);
  reject(localSig('available'), { producer_id: 'host-local' }, /not verified/);
  reject(localSig('available'), { producer_id: 'nobody', local: true }, /unknown producer/);
  reject({ ...localSig('available'), agent_id: 'rina-cli-2@vps' }, local, /not owned/);
  reject({ ...remoteSig('available'), producer_id: 'host-local' }, remote, /mismatch/);
  const noAgent = localSig('available');
  delete noAgent.agent_id;
  reject(noAgent, local, /agent_id/);
  assert.equal(store.snapshot('host-local', 's-local'), null);
});

test('SIGNAL-11: payload is bounded and cannot carry prompts, commands or credentials', () => {
  const { localSig } = fixture();
  for (const field of ['prompt', 'transcript', 'command', 'args', 'token', 'password']) {
    assert.match(validateSignal({ ...localSig('available'), [field]: 'x' }), /not part of the contract/);
  }
  assert.match(validateSignal({ ...localSig('available'), label: 'a'.repeat(41) }), /label/);
  assert.match(validateSignal({ ...localSig('available'), label: 'Has Spaces' }), /label/);
  assert.match(validateSignal({ ...localSig('issue_accepted', { repo: 'o/r', issue: 1 }), order_id: 'ord_1' }), /go together/);
  assert.ok(MAX_SIGNAL_BYTES <= 1024);
});

test('SIGNAL-12: clock skew is clamped to receipt time and flagged', () => {
  const { store, clock, localSig } = fixture();
  const out = store.ingest(localSig('issue_accepted', { repo: 'o/r', issue: 1, }), local);
  assert.equal(out.clock_skew, false);
  const future = { ...localSig('pr_opened', { repo: 'o/r', pr: 2 }), observed_at: clock.t + 3_600_000 };
  const res = store.ingest(future, local);
  assert.equal(res.clock_skew, true);
  assert.equal(store.snapshot('host-local', 's-local').observed_at, clock.t);
});

test('SIGNAL-13: sequence numbers are scoped to producer and session; reconnect restores the latest snapshot only', () => {
  const { store, clock, localSig, remoteSig } = fixture();
  store.ingest(localSig('issue_accepted', { repo: 'o/r', issue: 1 }), local);
  store.ingest(localSig('pr_opened', { repo: 'o/r', pr: 5 }), local);
  store.ingest(remoteSig('available'), remote); // seq 1 in a different scope is not stale
  assert.equal(store.snapshot('vps-1', 's-remote').state, 'idle');
  // The producer reconnects and sends only a resumed report; no replay.
  clock.t += 120_000;
  assert.equal(store.snapshot('host-local', 's-local').activity, 'pr_opened');
  assert.equal(store.snapshot('host-local', 's-local').freshness, 'stale');
  const resumed = { ...localSig('resumed'), seq: 3 };
  assert.equal(store.ingest(resumed, local).status, 'accepted');
  assert.equal(store.snapshot('host-local', 's-local').freshness, 'fresh');
});

test('SIGNAL-14: a session without an order carries no order identity', () => {
  const { store, localSig } = fixture();
  store.ingest(localSig('available'), local);
  const snap = store.snapshot('host-local', 's-local');
  assert.equal('order_id' in snap, false);
  assert.equal('attempt' in snap, false);
});

test('SIGNAL-15: the snapshot rides on an existing heartbeat without another message', () => {
  const { store, localSig } = fixture();
  store.ingest(localSig('issue_accepted', { repo: 'o/r', issue: 1 }), local);
  const beat = { type: 'heartbeat', agent: 'eve-cli-1@mac' };
  const out = attachToHeartbeat(beat, store.snapshot('host-local', 's-local'));
  assert.equal(out.type, 'heartbeat');
  assert.equal(out.activity.activity, 'issue_accepted');
  assert.deepEqual(attachToHeartbeat(beat, null), beat);
});

test('SIGNAL-LAW: the .mjs rules agree with the gdp-proven TypeScript twin', async () => {
  const { readFileSync } = await import('node:fs');
  const { advanceSeq, clampObserved } = await import('./ghub-agent-signals.mjs');
  const src = readFileSync(new URL('./ghub-agent-signal-rules.ts', import.meta.url), 'utf8')
    .replace(/export function (\w+)\(([^)]*)\): number/g, (_, n, a) => `globalThis.${n} = function(${a.replace(/: number/g, '')})`)
    .replace(/\/\/.*$/gm, '');
  new Function(src)();
  for (const [a, b, c] of [[0, 1, 2], [5, 3, 1], [3, 3, 9], [-1, 4, 0]]) {
    assert.equal(advanceSeq(a, b), globalThis.advanceSeq(a, b));
    assert.equal(clampObserved(a, b, c), globalThis.clampObserved(a, b, c));
  }
});
