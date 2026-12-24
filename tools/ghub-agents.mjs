// ghub-agents - read-only agent status view for the dashboard (issue #173).
//
// Two sources sit behind the session adapter interface `{ id, read() }`:
//   - `agent-runtime`: the local agent runtime's health and per-agent state
//     endpoints (GET only; the address comes from configuration);
//   - `agent-registry`: the local agent registry file (id, working directory,
//     harness, online or offline).
// Adapters never write and never start, stop or message an agent. A source that
// cannot be read is reported as unavailable and the page says it is incomplete;
// it is never presented as a trusted empty list.

import { readFileSync } from 'node:fs';
import { agentNameFromId, fetchRegistryList } from './ghub-registry-snapshot.mjs';

export const AGENT_STATES = ['working', 'waiting', 'idle', 'offline'];
export const RUNTIME_SOURCE = 'agent-runtime';
export const REGISTRY_SOURCE = 'agent-registry';
export const MESH_REGISTRY_SOURCE = 'mesh-registry';

const MAX_AGENTS = 200;
const RUNTIME_TIMEOUT_MS = 3000;
const MAX_RUNTIME_BYTES = 1024 * 1024;

const text = (value, max = 200) =>
  (typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : null);

function instant(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function getJson(fetchImpl, url, signal) {
  const response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const body = await response.text();
  if (body.length > MAX_RUNTIME_BYTES) throw new Error('response too large');
  return JSON.parse(body);
}

/**
 * Runtime adapter. `baseUrl` unset means the runtime is not asked: the adapter
 * is simply not created by the caller. Reads `<base>/health` and
 * `<base>/agents`; both must answer for the source to count as available.
 */
export function createAgentRuntimeSource({ baseUrl, fetchImpl = globalThis.fetch, now = null } = {}) {
  const root = String(baseUrl).replace(/\/+$/, '');
  return {
    id: RUNTIME_SOURCE,
    async read() {
      const health = await getJson(fetchImpl, `${root}/health`, AbortSignal.timeout(RUNTIME_TIMEOUT_MS));
      if (health?.ok === false || health?.status === 'down') throw new Error('runtime unhealthy');
      const body = await getJson(fetchImpl, `${root}/agents`, AbortSignal.timeout(RUNTIME_TIMEOUT_MS));
      const list = Array.isArray(body) ? body : body?.agents;
      if (!Array.isArray(list)) throw new Error('malformed agent list');
      return {
        observedAt: (now ? now() : new Date()).toISOString(),
        records: list.map((a) => ({ ...a, source: RUNTIME_SOURCE })),
      };
    },
  };
}

/** Registry adapter: reads a JSON file `{ agents: [...] }` and never writes it. */
export function createAgentRegistrySource({ path, now = null } = {}) {
  return {
    id: REGISTRY_SOURCE,
    read() {
      const body = JSON.parse(readFileSync(path, 'utf8'));
      const list = Array.isArray(body) ? body : body?.agents;
      if (!Array.isArray(list)) throw new Error('malformed registry');
      return {
        observedAt: (now ? now() : new Date()).toISOString(),
        records: list.map((a) => ({ ...a, source: REGISTRY_SOURCE })),
      };
    },
  };
}

// The activity an agent's harness put on its mesh heartbeat. Only the fields
// the view uses are copied, and a shape it does not know reads as absent.
const MESH_STATES = ['working', 'waiting', 'idle', 'completed', 'disconnected'];
const MESH_FRESHNESS = ['fresh', 'stale', 'unknown'];

function meshActivity(value) {
  if (!value || typeof value !== 'object' || !MESH_STATES.includes(value.state)
    || !MESH_FRESHNESS.includes(value.freshness) || typeof value.activity !== 'string'
    || !/^[a-z_]{1,40}$/.test(value.activity) || !Number.isSafeInteger(value.observed_at) || value.observed_at <= 0) return null;
  const observed = new Date(value.observed_at);
  if (!Number.isFinite(observed.getTime())) return null;
  return {
    code: value.activity,
    state: value.state,
    observed_at: observed.toISOString(),
    freshness: value.freshness,
    repo: typeof value.repo === 'string' && REPO_NAME.test(value.repo) ? value.repo : null,
    issue: count(value.issue),
    pr: count(value.pr),
  };
}

/** Read live reachability from the operator-selected local socket. */
export function createAgentMeshRegistrySource({ socketPath, now = () => new Date() } = {}) {
  return {
    id: MESH_REGISTRY_SOURCE,
    async read() {
      try {
        const list = await fetchRegistryList(socketPath);
        if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('invalid list');
        const records = Object.entries(list).map(([id, entry]) => {
          if (!id.trim() || !entry || typeof entry !== 'object' || Array.isArray(entry)
            || !['online', 'offline'].includes(entry.status)) throw new Error('invalid registration');
          return { id, name: agentNameFromId(id), harness: entry.harness, online: entry.status === 'online',
            working_directory: entry.cwd, last_seen: null, activity: meshActivity(entry.activity), source: MESH_REGISTRY_SOURCE };
        });
        return { observedAt: now().toISOString(), records };
      } catch {
        throw new Error('registry unavailable');
      }
    },
  };
}

function normalise(record) {
  if (!record || typeof record !== 'object') return null;
  const id = text(record.id ?? record.agent_id, 120);
  if (!id) return null;
  const online = record.online === false ? false : record.online === true ? true : null;
  let state = AGENT_STATES.includes(record.state) ? record.state : null;
  if (online === false) state = 'offline';
  return {
    id,
    // Registrations of one agent share a session; the newest online wins.
    session: text(record.session ?? record.session_id, 120) ?? id,
    name: text(record.name, 120) ?? id,
    harness: text(record.harness, 80),
    state: state ?? 'unknown',
    stateKnown: state !== null,
    online: online ?? (state === null ? null : state !== 'offline'),
    order_id: text(record.order_id ?? record.current_order, 120),
    working_directory: text(record.working_directory ?? record.cwd, 500),
    last_seen: instant(record.last_seen),
    registered_at: instant(record.registered_at) ?? instant(record.last_seen),
    activity: record.source === MESH_REGISTRY_SOURCE ? record.activity ?? null : null,
    source: record.source,
  };
}

const ms = (iso) => (iso ? Date.parse(iso) : -Infinity);

export const REPORT_STATES = ['working', 'waiting', 'idle', 'blocked'];
const REPORT_SKEW_MS = 5 * 60_000;
const REPORT_TYPE_STATES = { TASK_CLAIMED: 'working', BLOCKER_REPORTED: 'blocked' };
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

/**
 * The newest event each configured CLI registration wrote about itself. Events
 * are matched on `instance_id`, never on the agent name: a runtime agent and a
 * CLI agent can share a name. Only a local registration may report without its
 * host suffix. Pure.
 */
export function latestReports(events, cliAgents, { now = new Date() } = {}) {
  const ceiling = now.getTime() + REPORT_SKEW_MS;
  const reports = {};
  for (const { registration, group } of cliAgents) {
    const names = new Set([registration, ...(group === 'local' ? [registration.split('@')[0]] : [])]);
    let best = null;
    let newest = -Infinity;
    for (const event of events) {
      if (!names.has(event?.instance_id)) continue;
      const at = Date.parse(event.ts);
      if (!(at <= ceiling) || at <= newest) continue;
      best = event;
      newest = at;
    }
    if (!best) continue;
    const payload = best.payload ?? {};
    reports[registration] = {
      at: new Date(newest).toISOString(),
      state: REPORT_STATES.includes(payload.state) ? payload.state : (REPORT_TYPE_STATES[best.type] ?? null),
      activity: text(typeof payload.activity === 'string' ? payload.activity.replace(/\s+/g, ' ') : null, 160),
      repo: typeof payload.repo === 'string' && REPO_NAME.test(payload.repo) ? payload.repo : null,
      issue: count(payload.issue),
      pr: count(payload.pr),
    };
  }
  return reports;
}

/** Merge records from all sources into one row per agent. Pure. */
export function projectAgents(records) {
  // Match exact registration ids before interpreting optional session ids.
  const byId = new Map();
  for (const raw of records) {
    const rec = normalise(raw);
    if (!rec) continue;
    const prior = byId.get(rec.id);
    if (!prior) { byId.set(rec.id, { ...rec, sources: [rec.source] }); continue; }
    const runtime = rec.source === RUNTIME_SOURCE ? rec : prior;
    const other = runtime === rec ? prior : rec;
    const mesh = rec.source === MESH_REGISTRY_SOURCE ? rec : prior.source === MESH_REGISTRY_SOURCE ? prior : null;
    const online = mesh?.online ?? runtime.online ?? other.online;
    const state = runtime.stateKnown ? runtime.state : other.state;
    byId.set(rec.id, {
      ...other,
      session: runtime.session !== rec.id ? runtime.session : other.session,
      registered_at: runtime.registered_at ?? other.registered_at,
      // Live mesh reachability takes precedence over inferred presence.
      state: online === false ? 'offline' : mesh && state === 'offline' ? 'unknown' : state,
      online,
      order_id: runtime.order_id ?? other.order_id,
      activity: mesh?.activity ?? null,
      harness: other.harness ?? runtime.harness,
      working_directory: other.working_directory ?? runtime.working_directory,
      last_seen: ms(runtime.last_seen) >= ms(other.last_seen) ? runtime.last_seen : other.last_seen,
      sources: [...new Set([...prior.sources, rec.source])].sort(),
    });
  }
  // One row per session: newest online registration wins, the rest is history.
  const bySession = new Map();
  for (const rec of byId.values()) {
    (bySession.get(rec.session) ?? bySession.set(rec.session, []).get(rec.session)).push(rec);
  }
  const agents = [];
  for (const group of bySession.values()) {
    const regs = group.sort((a, b) =>
      (Number(b.online) - Number(a.online)) || (ms(b.registered_at) - ms(a.registered_at)) || a.id.localeCompare(b.id));
    const [winner, ...older] = regs;
    agents.push({
      ...winner,
      history: older.map((o) => ({
        id: o.id, state: 'offline', last_seen: o.last_seen, sources: o.sources,
      })),
    });
  }
  return agents.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Read every source and project one page. A rejecting source is listed under
 * `unavailable` with its reason and marks the page incomplete. No source
 * configured at all is also incomplete, never an empty trusted list.
 */
export async function readAgents({ sources = [], now = () => new Date() } = {}) {
  const records = [];
  const unavailable = [];
  const read = [];
  await Promise.all(sources.map(async (source) => {
    try {
      const answer = await source.read();
      if (!answer || !Array.isArray(answer.records)) throw new Error('malformed answer');
      records.push(...answer.records.map((r) => ({ ...r, source: source.id })));
      read.push(source.id);
    } catch (error) {
      const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'timeout' : (text(error?.message, 120) ?? 'unreadable');
      unavailable.push({ source: source.id, reason });
    }
  }));
  const reasons = unavailable.map((u) => `source-unavailable:${u.source}`);
  if (sources.length === 0) reasons.push('no-source-configured');
  const all = projectAgents(records);
  const agents = all.length > MAX_AGENTS
    ? [...all.filter(row => row.online === true), ...all.filter(row => row.online !== true)].slice(0, MAX_AGENTS)
    : all;
  if (all.length > agents.length) reasons.push('truncated');
  return {
    observed_at: now().toISOString(),
    complete: reasons.length === 0,
    incomplete_reasons: reasons.sort(),
    sources: read.sort(),
    unavailable: unavailable.sort((a, b) => a.source.localeCompare(b.source)),
    agents: agents.map(({ id, name, harness, state, online, order_id, working_directory, last_seen, activity, sources: from, history }) => ({
      id, name, harness, state, online, order_id, working_directory, last_seen, activity, sources: from, history,
    })),
  };
}
