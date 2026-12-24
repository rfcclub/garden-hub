// Read-only reconciliation of agent activity with ANIMA work orders (#217).
// Pure function: it takes the lane view (#1255), direct agent signals (#215) and
// log observations (#216), and returns what each agent is doing, which orders
// are held, and which signals could not be attached. It never writes, sets a
// timer or wakes an agent. Assignment, activity and availability stay separate.
//
// No gdp-wired law: this module derives a view from its inputs and owns no
// budget, lease, queue, state machine or permission. The lease rule here only
// reads lease_expires_at; the lane view stays the sole authority on leases.

export const ACTIVITY_FRESH_MS = 90_000;

// Repository events are history. A push or a merge does not prove ongoing editing.
const HISTORY = new Set(['issue_accepted', 'pr_opened', 'revision_pushed', 'pr_merged']);

const parse = (t) => (typeof t === 'string' ? Date.parse(t) : Number.isFinite(t) ? t : NaN);
const orNull = (n) => (Number.isFinite(n) ? n : null);

/** Lane row -> evidence about the order, judged at `now`. A signal never reaches this. */
function laneEvidence(row, now) {
  if (Number(row.is_current) !== 1) return null;
  if (row.state === 'queued') return { kind: 'backlog' };
  if (row.state !== 'claimed' && row.state !== 'running') return null; // terminal or unknown: not active
  const expiry = parse(row.lease_expires_at);
  let liveness;
  if (!Number.isFinite(expiry)) liveness = 'unknown';
  else liveness = now >= expiry ? 'stale' : 'active';
  const started = orNull(parse(row.execution_started_at));
  let state;
  if (row.state === 'claimed' || started === null) state = 'reserved';
  else if (liveness === 'active') state = 'working';
  else state = liveness; // stale | unknown
  // since is the execution start; lease renewal never resets it.
  return { kind: 'order', state, liveness, since: started };
}

function directState(sig, now, freshMs) {
  const age = now - sig.observed_at;
  const fresh = age <= freshMs;
  let state = sig.state;
  if (state === 'disconnected' || state === 'completed' || state == null) state = 'unknown';
  else if (state === 'working' && !fresh) state = 'stale';
  return { state, fresh, age };
}

export function reconcileActivity({
  now = Date.now(), lane = null, signals = [], logs = [], seenEventIds = [], freshMs = ACTIVITY_FRESH_MS,
} = {}) {
  const seen = new Set(seenEventIds);
  const laneOk = !!lane && lane.available === true && Array.isArray(lane.rows);
  const rows = laneOk ? lane.rows : [];
  const unmatched = [];
  const eventIds = [];

  // 1. Deduplicate by stable event identity. Direct wins over a log copy.
  const byEvent = new Map();
  for (const s of signals) if (s?.event_id && !byEvent.has(s.event_id)) byEvent.set(s.event_id, { ...s, source: 'direct' });
  for (const l of logs) if (l?.event_id && !byEvent.has(l.event_id)) byEvent.set(l.event_id, { ...l, source: 'log' });

  // 2. Keep the newest observation per verified (agent, session). Log is a
  // fallback: it is used only when no direct observation exists or the direct
  // one is stale, and never replaces a newer direct one.
  const sessions = new Map();
  for (const e of byEvent.values()) {
    if (!e.agent_id || !e.session_id || !Number.isFinite(e.observed_at)) {
      unmatched.push({ event_id: e.event_id ?? null, source: e.source, reason: 'unverified_identity' });
      continue;
    }
    eventIds.push(e.event_id);
    const key = `${e.agent_id}\u0000${e.session_id}`;
    const cur = sessions.get(key) ?? { agent_id: e.agent_id, session_id: e.session_id, current: null, direct: null, history: [] };
    sessions.set(key, cur);
    if (HISTORY.has(e.activity) || HISTORY.has(e.kind)) {
      cur.history.push(e);
      continue;
    }
    if (e.source === 'direct') {
      if (!cur.direct || e.observed_at > cur.direct.observed_at) cur.direct = e;
    } else if (!cur.log || e.observed_at > cur.log.observed_at) cur.log = e;
  }

  // 3. Per-session current activity.
  const agents = new Map();
  const orderHolders = new Map(); // order_id -> row
  for (const row of rows) if (Number(row.is_current) === 1) orderHolders.set(row.order_id, row);
  const claimedSessions = new Set();

  const agentOf = (id) => {
    if (!agents.has(id)) agents.set(id, { agent_id: id, presence: 'unknown', sessions: [], orders: [], history: [] });
    return agents.get(id);
  };

  for (const s of sessions.values()) {
    const agent = agentOf(s.agent_id);
    let pick = s.direct;
    let fallback = false;
    if (s.log && (!pick || (!directState(pick, now, freshMs).fresh && s.log.observed_at > pick.observed_at))) {
      pick = s.log;
      fallback = true;
    }
    const entry = { session_id: s.session_id, state: 'unknown', activity: null, source: null, observed_at: null,
      since: null, fresh: false, fallback, order: null, animate: false };
    if (pick) {
      const d = directState(pick, now, freshMs);
      Object.assign(entry, { state: d.state, activity: pick.activity ?? null, source: pick.source,
        observed_at: pick.observed_at, since: orNull(pick.since), fresh: d.fresh });
      entry.animate = d.state === 'working' && d.fresh && !seen.has(pick.event_id);
      if (pick.order_id) {
        const row = orderHolders.get(pick.order_id);
        const ok = row && row.assignee === pick.agent_id && Number(row.attempt) === Number(pick.attempt);
        if (ok) {
          entry.order = { order_id: row.order_id, attempt: row.attempt };
          claimedSessions.add(`${row.order_id}\u0000${row.attempt}\u0000${s.session_id}`);
        } else {
          // Delayed report from a prior attempt, other assignee, or an order the lane does not show.
          let reason = 'order_not_in_lane';
          if (row && row.assignee !== pick.agent_id) reason = 'assignee_mismatch';
          else if (row) reason = 'attempt_mismatch';
          else if (!laneOk) reason = 'lane_unavailable';
          unmatched.push({ event_id: pick.event_id, agent_id: pick.agent_id, session_id: s.session_id,
            order_id: pick.order_id, attempt: pick.attempt, source: pick.source, reason });
          entry.state = 'unknown';
          entry.activity = null;
          entry.animate = false;
          entry.unmatched = true;
        }
      }
    }
    agent.sessions.push(entry);
    for (const h of s.history) {
      agent.history.push({
        event_id: h.event_id, session_id: s.session_id, source: h.source, kind: h.kind ?? h.activity,
        repo: h.repo ?? null, issue: h.issue ?? null, pr: h.pr ?? null,
        head_sha: h.head_sha ?? null, merge_sha: h.merge_sha ?? null,
        actor: h.actor ?? null, pr_author: h.pr_author ?? null,
        // A merge by another actor is never credited to the author.
        by_author: h.actor && h.pr_author ? h.actor === h.pr_author : null,
        observed_at: h.observed_at,
        url: h.repo && h.pr ? `https://github.com/${h.repo}/pull/${h.pr}` : h.repo && h.issue ? `https://github.com/${h.repo}/issues/${h.issue}` : null,
      });
    }
    agent.history.sort((a, b) => b.observed_at - a.observed_at);
  }

  // 4. Orders held, from the lane view alone. A signal never renews a lease.
  let work = 0, review = 0;
  const activeAgents = new Set();
  const backlog = [];
  const orders = [];
  for (const row of rows) {
    const ev = laneEvidence(row, now);
    if (!ev) continue;
    if (ev.kind === 'backlog') { backlog.push({ order_id: row.order_id, lane: row.lane, repo: row.repo }); continue; }
    const holder = row.assignee ? agentOf(row.assignee) : null;
    const sessionsForOrder = holder
      ? holder.sessions.filter((x) => x.order && x.order.order_id === row.order_id && Number(x.order.attempt) === Number(row.attempt))
      : [];
    const o = { order_id: row.order_id, attempt: row.attempt, lane: row.lane, kind: row.kind, assignee: row.assignee,
      repo: row.repo, issue: row.issue, pr: row.pr_number, state: ev.state, liveness: ev.liveness,
      since: ev.since, evidence: 'lane', lease_expires_at: row.lease_expires_at ?? null,
      // Session linkage is shown only when verified; otherwise order and session stay apart.
      sessions: sessionsForOrder.map((x) => x.session_id), session_linked: sessionsForOrder.length > 0 };
    orders.push(o);
    if (holder) holder.orders.push(o);
    if (ev.state === 'working') {
      if (o.lane === 'work') work++; else if (o.lane === 'review') review++;
      if (holder) activeAgents.add(row.assignee);
    }
  }

  for (const agent of agents.values()) {
    // Presence is not activity: any session evidence means reachable, not busy.
    if (agent.sessions.some((x) => x.observed_at !== null)) agent.presence = 'reachable';
    const live = agent.sessions.filter((x) => !x.unmatched);
    const working = agent.orders.find((o) => o.state === 'working') ?? null;
    let state = 'unknown', source = null, since = null;
    if (working) { state = 'working'; source = 'lane'; since = working.since; }
    else {
      const rank = { working: 4, waiting: 3, idle: 2, stale: 1, unknown: 0 };
      const best = [...live].sort((a, b) => rank[b.state] - rank[a.state] || (b.observed_at ?? 0) - (a.observed_at ?? 0))[0];
      if (best && best.state !== 'unknown') { state = best.state; source = best.source; since = best.since; }
      else if (agent.orders.some((o) => o.state === 'stale')) { state = 'stale'; source = 'lane'; }
    }
    agent.state = state;
    agent.state_source = source;
    agent.state_since = since;
  }

  const counts = laneOk
    ? { work, review, total: work + review, agents: activeAgents.size, backlog: backlog.length }
    : { work: null, review: null, total: null, agents: null, backlog: null };

  return {
    sources: { lane: laneOk ? 'ok' : 'unavailable', direct: 'ok', log: 'ok' },
    counts, agents: [...agents.values()], orders, backlog, unmatched, eventIds,
  };
}
