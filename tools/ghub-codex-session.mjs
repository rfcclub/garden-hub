// Read-only Codex session source for the existing session projection.
// The host supplies `readSnapshot` (explicit configuration, authentication stays
// in the host). This module discovers nothing, opens no route and writes nothing.
const DEFAULT_MAX_SESSIONS = 200;

const validInstant = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

export function createCodexSessionSource({ readSnapshot, maxSessions = DEFAULT_MAX_SESSIONS, id = 'codex' } = {}) {
  if (typeof readSnapshot !== 'function') throw new TypeError('readSnapshot is required');
  const bound = Number.isSafeInteger(maxSessions) && maxSessions > 0 ? maxSessions : DEFAULT_MAX_SESSIONS;
  return {
    id,
    // A rejection or malformed snapshot means the source is unavailable.
    async read() {
      const snapshot = await readSnapshot();
      const observedAt = validInstant(snapshot?.observedAt);
      if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.sessions) || observedAt === null) {
        throw new TypeError('Codex snapshot is malformed');
      }
      const entries = snapshot.sessions;
      const records = [];
      const sessions = [];
      let unreadable = 0;
      for (const entry of entries.slice(0, bound)) {
        const sid = typeof entry?.id === 'string' ? entry.id.trim() : '';
        if (!sid) { unreadable += 1; continue; }
        const session = {
          id: sid,
          harness: 'codex',
          workspace: typeof entry.workspace === 'string' && entry.workspace.trim() ? entry.workspace : null,
          channel: 'unknown',
          turn: { started_at: validInstant(entry.turnStartedAt) },
          queue_depth: Number.isSafeInteger(entry.queueDepth) && entry.queueDepth >= 0 ? entry.queueDepth : null,
          last_inbound_at: null,
          last_outbound_at: null,
        };
        // Approval is a current-state fact, separate from heartbeat freshness.
        // Absent or non-boolean stays unanswered rather than "not waiting".
        if (entry.pendingApproval === true) session.attention = { open: true, kind: 'permission', since: null };
        else if (entry.pendingApproval === false) session.attention = { open: false };
        sessions.push(session);
        // Only a real heartbeat instant becomes a liveness record; an attached
        // session with none is kept, with unknown liveness.
        const ts = validInstant(entry.lastHeartbeatAt);
        if (ts !== null) records.push({ type: 'HEARTBEAT', ts, instance_id: sid, runtime: 'codex' });
      }
      return {
        observedAt,
        records,
        sessions,
        unreadable,
        // Sessions beyond the bound are reported, not silently dropped.
        windowed: entries.length > bound,
      };
    },
  };
}
