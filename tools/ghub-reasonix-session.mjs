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
