// ghub-claude-code-sessions: read-only { id, read() } source for Claude Code.
//
// The source is configured with an explicit `read` function that returns a
// snapshot of what the host already holds. It never discovers files, opens
// routes, reaches a live process, writes, or touches credentials. Prompts,
// transcripts and unknown fields are dropped; only the fields below cross.
//
// Snapshot shape (all optional except where noted):
//   { observedAt, unreadable, sessions: [{
//       id (required), workspace, connected, queue_depth, turn_started_at,
//       last_inbound_at, last_outbound_at, last_heartbeat_at, ended,
//       approval: { pending: true|false, kind, since, summary } }] }
//
// An attached session with no observations is still reported, as a declaration
// that proves nothing. A pending approval is declared as attention; a heartbeat
// is a record. The two never stand in for each other.

export const SOURCE_ID = 'claude-code';
export const MAX_SESSIONS = 200;

const KINDS = new Set(['permission', 'question', 'blocker']);

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function instant(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function sessionId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return text(value);
}

function mapAttention(approval) {
  if (!approval || typeof approval !== 'object') return undefined;
  if (approval.pending === false) return { open: false };
  if (approval.pending !== true) return undefined;
  return {
    open: true,
    kind: KINDS.has(approval.kind) ? approval.kind : null,
    since: instant(approval.since) ?? null,
    summary: text(approval.summary),
  };
}

function mapDeclaration(raw, id) {
  const declaration = { id, source: SOURCE_ID, harness: SOURCE_ID };
  const workspace = text(raw.workspace);
  if (workspace !== undefined) declaration.workspace = workspace;
  if (raw.connected === true) declaration.channel = 'connected';
  else if (raw.connected === false) declaration.channel = 'disconnected';
  if (Number.isSafeInteger(raw.queue_depth) && raw.queue_depth >= 0) declaration.queue_depth = raw.queue_depth;
  const started = instant(raw.turn_started_at);
  if (started !== undefined) declaration.turn = { started_at: started };
  for (const field of ['last_inbound_at', 'last_outbound_at']) {
    const value = instant(raw[field]);
    if (value !== undefined) declaration[field] = value;
  }
  const attention = mapAttention(raw.approval);
  if (attention !== undefined) declaration.attention = attention;
  return declaration;
}

/**
 * Pure mapping of one snapshot into the neutral answer. Bounded by
 * `maxSessions`; the shortfall is reported as `windowed`, and malformed
 * entries are counted in `unreadable` without discarding valid ones.
 */
export function mapClaudeCodeSnapshot(snapshot, { observedAt, maxSessions = MAX_SESSIONS } = {}) {
  const raws = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  let unreadable = Number.isSafeInteger(snapshot?.unreadable) && snapshot.unreadable > 0 ? snapshot.unreadable : 0;
  const sessions = [];
  const records = [];
  const seen = new Set();
  let windowed = snapshot?.windowed === true;
  for (const raw of raws) {
    const id = raw && typeof raw === 'object' ? sessionId(raw.id) : undefined;
    if (id === undefined) { unreadable += 1; continue; }
    if (seen.has(id)) { unreadable += 1; continue; }
    if (sessions.length >= maxSessions) { windowed = true; break; }
    seen.add(id);
    sessions.push(mapDeclaration(raw, id));
    const beat = instant(raw.last_heartbeat_at);
    if (beat !== undefined && raw.ended !== true) {
      records.push({ type: 'HEARTBEAT', ts: beat, instance_id: id, source: SOURCE_ID });
    }
    const ended = instant(raw.ended_at);
    if (raw.ended === true && ended !== undefined) {
      records.push({ type: 'SESSION_ENDED', ts: ended, instance_id: id, source: SOURCE_ID });
    }
  }
  return { observedAt, records, sessions, unreadable, windowed };
}

export function createClaudeCodeSessionSource({ read, now = null, maxSessions = MAX_SESSIONS } = {}) {
  if (typeof read !== 'function') throw new TypeError('A read function is required');
  const clock = () => (typeof now === 'function' ? now() : now ?? Date.now());
  return {
    id: SOURCE_ID,
    // A throw from `read` propagates: the projection reports the source
    // unavailable instead of an empty list that looks healthy.
    async read() {
      const snapshot = await read();
      const stamped = instant(snapshot?.observedAt) ?? new Date(clock()).toISOString();
      return mapClaudeCodeSnapshot(snapshot, { observedAt: stamped, maxSessions });
    },
  };
}
