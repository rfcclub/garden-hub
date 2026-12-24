import { createHash, timingSafeEqual } from 'node:crypto';

// Versioned agent lifecycle signals (#215). A harness or host reports what
// changed; this module validates the report, checks who sent it, and folds it
// into one latest snapshot per producer and session. The snapshot rides on the
// existing sidecar heartbeat. Nothing here calls a model, sets a timer, sends a
// message or wakes an agent, and no field can carry a prompt, a transcript,
// command arguments or a credential: an unknown field rejects the whole report.
//
// Scope: this slice is the module only. Host or harness emission and the
// heartbeat attach have no caller yet; that producer wiring is the follow-up
// for #215. The gdp-wired laws cover the seq and clock-clamp helpers only.

export const SIGNAL_VERSION = 1;
export const MAX_SIGNAL_BYTES = 1024;
export const MAX_SKEW_MS = 5 * 60_000;
export const FRESH_MS = 90_000;
const MAX_SEEN_IDS = 256;

// kind -> normalized state, activity label, and the evidence the kind needs.
// 'available' is idle: it is never a blocker and never asks an owner for anything.
export const KINDS = {
  session_started: { state: 'working', activity: 'session_started', need: [] },
  issue_accepted: { state: 'working', activity: 'issue_accepted', need: ['repo', 'issue'] },
  pr_opened: { state: 'working', activity: 'pr_opened', need: ['repo', 'pr'] },
  revision_started: { state: 'working', activity: 'revision_started', need: ['repo', 'pr'] },
  revision_pushed: { state: 'working', activity: 'revision_pushed', need: ['repo', 'pr', 'head_sha'] },
  pr_merged: { state: 'working', activity: 'pr_merged', need: ['repo', 'pr', 'merge_sha'] },
  available: { state: 'idle', activity: 'available_for_work', need: [] },
  waiting_input: { state: 'waiting', activity: 'waiting_for_input', need: [] },
  resumed: { state: 'working', activity: 'resumed', need: [] },
  completed: { state: 'completed', activity: 'completed', need: [] },
  disconnected: { state: 'disconnected', activity: 'disconnected', need: [] },
  heartbeat: { state: null, activity: null, need: [] },
};

const ALLOWED = new Set(['v', 'event_id', 'producer_id', 'agent_id', 'session_id', 'order_id', 'attempt',
  'repo', 'issue', 'pr', 'head_sha', 'merge_sha', 'actor', 'pr_author', 'kind', 'label', 'seq', 'observed_at']);
const ID = /^[A-Za-z0-9._:@-]{1,128}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{7,64}$/;
const LABEL = /^[a-z_]{1,40}$/;
const posInt = (n) => Number.isSafeInteger(n) && n > 0;

/** Returns an error string, or null when the report is well formed. */
export function validateSignal(s, { enforceSize = true } = {}) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'signal must be an object';
  for (const key of Object.keys(s)) if (!ALLOWED.has(key)) return `field "${key}" is not part of the contract`;
  if (enforceSize && Buffer.byteLength(JSON.stringify(s), 'utf8') > MAX_SIGNAL_BYTES) return 'signal too large';
  if (s.v !== SIGNAL_VERSION) return 'unsupported version';
  const kind = KINDS[s.kind];
  if (!kind) return 'unknown kind';
  for (const key of ['event_id', 'producer_id', 'agent_id', 'session_id']) {
    if (typeof s[key] !== 'string' || !ID.test(s[key])) return `${key} is required`;
  }
  if (!posInt(s.seq)) return 'seq must be a positive integer';
  if (!posInt(s.observed_at)) return 'observed_at must be a positive integer';
  if ((s.order_id === undefined) !== (s.attempt === undefined)) return 'order_id and attempt go together';
  if (s.order_id !== undefined && (typeof s.order_id !== 'string' || !ID.test(s.order_id) || !posInt(s.attempt))) return 'invalid order identity';
  if (s.repo !== undefined && (typeof s.repo !== 'string' || !REPO.test(s.repo))) return 'invalid repo';
  for (const key of ['issue', 'pr']) if (s[key] !== undefined && !posInt(s[key])) return `invalid ${key}`;
  for (const key of ['head_sha', 'merge_sha']) if (s[key] !== undefined && (typeof s[key] !== 'string' || !SHA.test(s[key]))) return `invalid ${key}`;
  for (const key of ['actor', 'pr_author']) if (s[key] !== undefined && (typeof s[key] !== 'string' || !ID.test(s[key]))) return `invalid ${key}`;
  if (s.label !== undefined && (typeof s.label !== 'string' || !LABEL.test(s.label))) return 'invalid label';
  for (const key of kind.need) if (s[key] === undefined) return `${s.kind} needs ${key}`;
  return null;
}

/**
 * Turn the confirmed result of a host operation into a signal. A failed or
 * unconfirmed operation yields null, so no success event exists for it.
 * The actor stays separate from the PR author.
 */
export function signalFromOperation(op, base) {
  if (!op || op.ok !== true) return null;
  const map = { assignment: 'issue_accepted', pr_open: 'pr_opened', revision_start: 'revision_started',
    push: 'revision_pushed', merge: 'pr_merged' };
  const kind = map[op.type];
  if (!kind) return null;
  const out = { v: SIGNAL_VERSION, ...base, kind };
  for (const key of ['repo', 'issue', 'pr', 'head_sha', 'merge_sha', 'actor', 'pr_author']) {
    if (op[key] !== undefined) out[key] = op[key];
  }
  return out;
}

// Proven in ghub-agent-signal-rules.ts (gdp-wired reads typed TypeScript only).
// No gdp-wired law covers the stateful store (ingest state machine, permissions):
// gdp-wired proves standalone scalar helpers only; the store is covered by the
// SIGNAL-5/6 node tests.
export function advanceSeq(last, seq) {
  return seq > last ? seq : last;
}

// Proven in ghub-agent-signal-rules.ts.
export function clampObserved(observedAt, received, maxSkew) {
  return observedAt > received + maxSkew ? received : observedAt;
}

const digest = (text) => createHash('sha256').update(String(text)).digest();

/**
 * producers: [{ id, remote, agents: [agent ids it may speak for], token_sha256 (remote only, hex) }].
 * A local producer is identified by the host channel (`channel.local === true`, set by the
 * socket owner); a remote producer must present a credential matching its stored hash.
 * Sequence numbers, and so state, are scoped to producer and session.
 */
export function createSignalStore({ producers = [], now = () => Date.now() } = {}) {
  const known = new Map(producers.map((p) => [p.id, p]));
  const sessions = new Map();

  function authenticate(channel, signal) {
    const producer = known.get(channel?.producer_id);
    if (!producer) return 'unknown producer';
    if (producer.remote) {
      const hash = typeof producer.token_sha256 === 'string' ? Buffer.from(producer.token_sha256, 'hex') : null;
      if (typeof channel.credential !== 'string' || !hash || hash.length !== 32
        || !timingSafeEqual(digest(channel.credential), hash)) return 'authentication failed';
    } else if (channel.local !== true) return 'local channel not verified';
    if (signal.producer_id !== producer.id) return 'producer identity mismatch';
    if (!producer.agents?.includes(signal.agent_id)) return 'agent not owned by producer';
    return null;
  }

  function ingest(signal, channel) {
    const invalid = validateSignal(signal);
    if (invalid) return { status: 'rejected', reason: invalid };
    const denied = authenticate(channel, signal);
    if (denied) return { status: 'rejected', reason: denied };
    const received = now();
    const key = `${signal.producer_id}\u0000${signal.session_id}`;
    let entry = sessions.get(key);
    if (!entry) {
      entry = { seq: 0, seen: new Set(), snap: null, heartbeat_at: null };
      sessions.set(key, entry);
    }
    if (entry.seen.has(signal.event_id)) return { status: 'duplicate' };
    if (advanceSeq(entry.seq, signal.seq) === entry.seq) return { status: 'stale', reason: 'older than the latest sequence' };
    if (entry.snap && entry.snap.agent_id !== signal.agent_id) return { status: 'rejected', reason: 'session belongs to another agent' };
    entry.seen.add(signal.event_id);
    if (entry.seen.size > MAX_SEEN_IDS) entry.seen.delete(entry.seen.values().next().value);
    entry.seq = advanceSeq(entry.seq, signal.seq);

    const skewed = signal.observed_at > received + MAX_SKEW_MS;
    const observed = clampObserved(signal.observed_at, received, MAX_SKEW_MS);
    if (signal.kind === 'heartbeat') {
      // Proves the sender is alive. It never changes state, so it cannot
      // clear an open wait or imply productive work.
      entry.heartbeat_at = Math.max(entry.heartbeat_at ?? 0, received);
      if (entry.snap) entry.snap.received_at = received;
      return { status: 'accepted', clock_skew: skewed };
    }
    if (entry.snap && observed < entry.snap.observed_at) {
      return { status: 'stale', reason: 'observed before the current state' };
    }
    const kind = KINDS[signal.kind];
    const prev = entry.snap;
    const sameState = prev && prev.state === kind.state;
    entry.snap = {
      version: SIGNAL_VERSION,
      event_id: signal.event_id,
      producer_id: signal.producer_id,
      agent_id: signal.agent_id,
      session_id: signal.session_id,
      order_id: signal.order_id ?? null,
      attempt: signal.attempt ?? null,
      repo: signal.repo ?? null,
      issue: signal.issue ?? null,
      pr: signal.pr ?? null,
      head_sha: signal.head_sha ?? null,
      merge_sha: signal.merge_sha ?? null,
      actor: signal.actor ?? null,
      pr_author: signal.pr_author ?? null,
      state: kind.state,
      activity: signal.label ?? kind.activity,
      seq: signal.seq,
      since: sameState ? prev.since : observed,
      observed_at: observed,
      received_at: received,
    };
    entry.heartbeat_at = Math.max(entry.heartbeat_at ?? 0, received);
    return { status: 'accepted', clock_skew: skewed };
  }

  /** Latest snapshot for a session, shaped for the sidecar heartbeat. */
  function snapshot(producerId, sessionId) {
    const entry = sessions.get(`${producerId}\u0000${sessionId}`);
    if (!entry?.snap) return null;
    const s = entry.snap;
    const age = now() - Math.max(entry.heartbeat_at ?? 0, s.received_at);
    const out = {
      version: s.version, activity: s.activity, state: s.state, seq: s.seq, since: s.since,
      observed_at: s.observed_at, received_at: s.received_at, freshness: age <= FRESH_MS ? 'fresh' : 'stale',
      session_id: s.session_id,
    };
    for (const key of ['repo', 'issue', 'pr', 'head_sha', 'merge_sha', 'actor', 'pr_author', 'order_id', 'attempt']) {
      if (s[key] !== null) out[key] = s[key];
    }
    return out;
  }

  return { ingest, snapshot };
}

/** Attach the latest snapshot to a heartbeat that is being sent anyway. */
export function attachToHeartbeat(heartbeat, snap) {
  return snap ? { ...heartbeat, activity: snap } : { ...heartbeat };
}
