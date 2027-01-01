// Read-only view of a Forge server for paired devices (#372). The Hub reads it on
// this machine only: the configured address must be loopback, no credential is
// sent, and only a fixed set of goal fields is passed on.

const GOALS_LIMIT = 20;
const TIMEOUT_MS = 5000;

/** The base URL if it is a plain http(s) loopback origin, else null. */
export function forgeBaseUrl(value) {
  if (typeof value !== 'string' || value === '') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
  if (!loopback || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.origin;
}

const text = (value, limit = 200) => (typeof value === 'string' && value !== '' ? value.slice(0, limit) : null);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

function goalView(goal) {
  return {
    id: text(goal.id, 80),
    title: text(goal.title),
    status: text(goal.status, 40),
    reason: text(goal.paused === true ? goal.pauseReason : goal.statusReason),
    repository: text(goal.repository, 120),
    items: count(goal.items),
    accepted: count(goal.accepted),
    running: count(goal.running),
    blocked: count(goal.blocked),
    open_questions: count(goal.openQuestions),
    paused: goal.paused === true,
    updated_at: text(goal.updatedAt, 40),
  };
}

/** source: 'not-configured' | 'unavailable' | 'available'. Never throws. */
export async function readForgeStatus(configured, fetchImpl = fetch) {
  const observed_at = new Date().toISOString();
  const empty = { observed_at, healthy: null, goals: [], truncated: false };
  if (!configured) return { source: 'not-configured', ...empty };
  const base = forgeBaseUrl(configured);
  if (base === null) return { source: 'unavailable', ...empty };
  const get = (path) => fetchImpl(base + path, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  try {
    const response = await get('/api/v1/queen/goals');
    if (!response.ok) return { source: 'unavailable', ...empty };
    const body = await response.json();
    if (!Array.isArray(body?.goals)) return { source: 'unavailable', ...empty };
    const goals = body.goals.filter((goal) => goal && typeof goal === 'object').map(goalView)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    const health = await get('/api/v1/health').then((r) => r.ok, () => false);
    return { source: 'available', observed_at, healthy: health, goals: goals.slice(0, GOALS_LIMIT), truncated: goals.length > GOALS_LIMIT };
  } catch {
    return { source: 'unavailable', ...empty };
  }
}
