// Pure mapping of a Reasonix status and inbox snapshot; no transport is wired.
export function mapReasonixSession({ id, observedAt, status, inbox }) {
  if (typeof id !== 'string' || !id.trim() || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))) {
    throw new TypeError('A session id and observation instant are required');
  }
  const pendingStates = new Set(['queued', 'steer_accepted', 'blocked', 'uncertain']);
  const takenStates = new Set(['running', 'steer_consumed']);
  const items = inbox?.items;
  const queueDepth = Array.isArray(items) && (inbox.unrecovered === undefined || inbox.unrecovered === false)
    && Array.from(items).every((item) => item && (pendingStates.has(item.state) || takenStates.has(item.state)))
    ? items.filter((item) => pendingStates.has(item.state)).length : null;
  const session = {
    id, harness: 'reasonix',
    workspace: typeof status?.workspaceRoot === 'string' && status.workspaceRoot.trim() ? status.workspaceRoot : null,
    channel: 'unknown', turn: { started_at: null },
    queue_depth: queueDepth,
    last_inbound_at: null, last_outbound_at: null,
  };
  const decisions = status?.decisions;
  if (Array.isArray(decisions)) {
    const valid = decisions.filter((d) => d && typeof d === 'object' && !Array.isArray(d) && typeof d.id === 'string' && d.id.length > 0 && typeof d.kind === 'string' && d.kind.length > 0);
    if (decisions.length === 0) session.attention = { open: false };
    else if (valid.length > 0) {
      const kinds = new Set(valid.map((d) => d.kind === 'tool_approval' ? 'permission' : d.kind === 'ask' ? 'question' : null));
      const kind = valid.length === decisions.length && kinds.size === 1 ? [...kinds][0] : null;
      session.attention = { open: true, kind, since: null };
    }
  }
  return { observedAt, records: [], sessions: [session] };
}

export const MAX_INBOX_ITEMS = 1000;
export const MAX_DECISIONS = 100;
const DEFAULT_TIMEOUT_MS = 2000;

// Run one injected read under a time bound. Returns { ok, value }.
async function boundedRead(read, timeoutMs) {
  if (typeof read !== 'function') return { ok: true, value: read };
  let timer;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => read()),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    return { ok: true, value };
  } catch {
    return { ok: false, value: undefined };
  } finally {
    clearTimeout(timer);
  }
}

// Read-only { id, read() } source. `status` and `inbox` are explicit values or
// functions supplied by the host (fixtures in tests); each is read, bounded and
// failed independently, so one failure keeps the other's observations.
export function createReasonixSessionSource({ sessionId, status, inbox, now = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return {
    id: 'reasonix',
    async read() {
      if (typeof sessionId !== 'string' || !sessionId.trim() || status === undefined) {
        throw new Error('Reasonix session source is not configured');
      }
      const observedAt = (now === null ? new Date() : new Date(now)).toISOString();
      const [s, i] = await Promise.all([boundedRead(status, timeoutMs), boundedRead(inbox, timeoutMs)]);
      let unreadable = (s.ok ? 0 : 1) + (i.ok || inbox === undefined ? 0 : 1);
      let statusValue = s.ok && s.value && typeof s.value === 'object' ? s.value : undefined;
      let inboxValue = i.ok && i.value && typeof i.value === 'object' ? i.value : undefined;
      if (s.ok && statusValue === undefined) unreadable += 1;
      if (i.ok && inbox !== undefined && inboxValue === undefined) unreadable += 1;
      if (Array.isArray(inboxValue?.items) && inboxValue.items.length > MAX_INBOX_ITEMS) { inboxValue = undefined; unreadable += 1; }
      if (Array.isArray(statusValue?.decisions) && statusValue.decisions.length > MAX_DECISIONS) {
        statusValue = { ...statusValue, decisions: undefined }; unreadable += 1;
      }
      const mapped = mapReasonixSession({ id: sessionId, observedAt, status: statusValue, inbox: inboxValue });
      return { ...mapped, unreadable };
    },
  };
}
