import { DatabaseSync } from 'node:sqlite';

// ANIMA's order queue generates ord_ plus ten hex digits and bounds agent and head identifiers.
const ORDER_ID = /^ord_[0-9a-f]{10}(?![\s\S])/;
const AGENT_ID = /^[A-Za-z0-9_.-]{1,80}(?![\s\S])/;
const PR_HEAD = /^[A-Za-z0-9_./-]{1,128}(?![\s\S])/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?![\s\S])/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z(?![\s\S])/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => {
  if (value === null) return true;
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === (value.length === 20 ? value.slice(0, -1) + '.000Z' : value);
};

// Open the caller's database read-only; never accept an arbitrary connection.
export function readWorkOrderStatus(path, { repositories, nowMs = Date.now(), liveOnly = false } = {}) {
  const unavailable = { available: false, rows: [], activeCounts: null };
  if (typeof path !== 'string' || !path || path === ':memory:' || !Array.isArray(repositories) || !repositories.every(repo => typeof repo === 'string' && REPO.test(repo)) || !Number.isFinite(nowMs)) return unavailable;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rawRows = db.prepare(`SELECT order_id, attempt, is_current, lane, kind, assignee, repo, issue, pr_number, pr_head,
      review_round, state, reason_code, state_since, execution_started_at, lease_renewed_at,
      lease_expires_at, observed_at, finished_at FROM work_order_status_v1
      ${liveOnly ? "WHERE is_current = 1 AND state IN ('queued', 'claimed', 'running')" : ''}
      ORDER BY order_id ASC, is_current DESC, COALESCE(attempt, 0) DESC`).all();
    const allowed = new Set(repositories.map(repo => repo.toLowerCase()));
    const activeCounts = { work: 0, review: 0, total: 0 };
    const rows = rawRows.filter(row => typeof row.repo === 'string' && allowed.has(row.repo.toLowerCase())).map(row => {
      const { order_id, attempt, is_current, lane, kind, assignee, repo, issue, pr_number, pr_head,
        review_round, state, reason_code, state_since, execution_started_at, lease_renewed_at,
        observed_at, finished_at } = row;
      const lease_expires_at = timestamp(row.lease_expires_at) ? row.lease_expires_at : null;
      if (typeof order_id !== 'string' || !ORDER_ID.test(order_id)
        || !REPO.test(repo)
        || (assignee !== null && (typeof assignee !== 'string' || !AGENT_ID.test(assignee)))
        || (pr_head !== null && (typeof pr_head !== 'string' || !PR_HEAD.test(pr_head)))
        || (attempt !== null && !positive(attempt)) || (is_current !== 0 && is_current !== 1)
        || !['work', 'review'].includes(lane) || !['implement', 'resolve-review', 'review'].includes(kind)
        || (kind === 'review' ? lane !== 'review' : lane !== 'work')
        || (issue !== null && !positive(issue)) || (pr_number !== null && !positive(pr_number))
        || !Number.isSafeInteger(review_round) || review_round < 0
        || !['queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'].includes(state)
        || ![null, 'preparation_failed', 'runner_failed', 'cancelled', 'released', 'lease_expired', 'missing_evidence'].includes(reason_code)
        || ![state_since, execution_started_at, lease_renewed_at, observed_at, finished_at].every(timestamp)) throw new Error('invalid status row');
      let liveness;
      if (state === 'queued') liveness = 'queued';
      else if (state === 'claimed' || state === 'running') {
        const expiry = typeof lease_expires_at === 'string' ? Date.parse(lease_expires_at) : NaN;
        liveness = !Number.isFinite(expiry) ? 'unknown' : expiry <= nowMs ? 'stale' : 'active';
      } else if (state === 'unknown') liveness = 'unknown';
      else liveness = 'terminal';
      if (Number(is_current) === 1 && state === 'running' && execution_started_at && liveness === 'active' && (lane === 'work' || lane === 'review')) {
        activeCounts[lane]++;
        activeCounts.total++;
      }
      return { order_id, attempt, is_current, lane, kind, assignee, repo, issue, pr_number, pr_head,
        review_round, state, reason_code, state_since, execution_started_at, lease_renewed_at,
        lease_expires_at, observed_at, finished_at, liveness };
    });
    return { available: true, rows, activeCounts };
  } catch {
    return unavailable;
  } finally {
    db?.close();
  }
}
