// ghub-mesh-transport - the hub's own Colony Mesh identity and delivery
// evidence for colony chat (#236).
//
// Messages travel through the existing Mesh; there is no second delivery path.
// The hub joins Mesh under its own registered identity (never an agent's
// sidecar or credential), so a recipient sees the true sender. Sending goes
// through identity-runtime's continuity send, which mints the grant that names
// the hub's mesh ID as `from`. Delivery evidence is read back over the hub's
// own inbox capability from the conversation's recorded events: `delivered`,
// `visible`, `replied`, `failed`. What stage a message may claim is decided by
// the proven `meshStage` rule in ghub-mesh-rules.ts; this module imports that
// function, so the code gdp-wired proves is the code that runs.
//
// Accepted is not delivered: a message Mesh accepted but nobody reported
// seeing stays `accepted`. Message text crosses this module only as the
// content sent and as a reply read from the conversation; it is never logged,
// returned in an error or written to a receipt.

import { hostname } from 'node:os';
import { meshStage } from './ghub-mesh-rules.ts';
import { decideBeatOutcome, decideSessionStep, decideTimerArm } from './ghub-mesh-keepalive-rules.ts';

// The issue's vocabulary, indexed by the proven rule's result.
export const MESH_STAGE_NAMES = Object.freeze(['accepted', 'delivered', 'read', 'answered', 'unavailable']);

const DEFAULT_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const JOIN_MARGIN_MS = 5_000;
const MAX_EVENTS = 200;

export class MeshTransportError extends Error {
  constructor(message, reason = 'mesh-unavailable') {
    super(message);
    this.name = 'MeshTransportError';
    this.reason = reason;
  }
}

/** Stage name from recorded evidence, through the proven rule. */
export function meshStageName(accepted, delivered, visible, replied, failed) {
  const level = meshStage(accepted, delivered, visible, replied, failed);
  return MESH_STAGE_NAMES[level] ?? 'unavailable';
}

/**
 * The delivery stage a Mesh conversation may claim from its recorded events.
 * `accepted` is the conversation existing; only a recorded report raises it.
 */
export function stageFromEvents(events, { accepted = true } = {}) {
  const list = Array.isArray(events) ? events : [];
  const types = new Set();
  for (const event of list) {
    if (event && typeof event === 'object' && typeof event.type === 'string') types.add(event.type);
  }
  const stage = meshStageName(
    accepted || types.has('accepted') ? 1 : 0,
    types.has('delivered') ? 1 : 0,
    types.has('visible') ? 1 : 0,
    types.has('replied') ? 1 : 0,
    types.has('failed') || types.has('delivery_failed') ? 1 : 0,
  );
  // Every recorded reply, in the order the conversation recorded them: one
  // conversation can carry several, and each is its own message in the mail
  // store, so none may be dropped.
  const replies = list
    .filter((event) => event && event.type === 'replied' && typeof event.content === 'string')
    .map((event, index) => ({
      content: event.content,
      at: typeof event.createdAt === 'string' ? event.createdAt : null,
      sequence: Number.isSafeInteger(event.sequence) ? event.sequence : index,
    }));
  return {
    stage,
    state: stage === 'unavailable' ? 'failed' : stage === 'accepted' ? 'accepted' : stage,
    provenance: 'mesh-conversation',
    observed_at: latestEventAt(list),
    events: [...types].sort(),
    reply: replies.length > 0 ? { content: replies[0].content, at: replies[0].at } : null,
    replies,
  };
}

/**
 * One SSE inbox frame: an inbound item with its verified sender line split off,
 * or null for a keepalive, an error or anything malformed. Mesh writes the
 * `[mesh from <mesh ID>]` or `[mesh reply from <mesh ID> re conversation_id=<id>]`
 * first line itself, so the recipient can trust it; the bare name fallback is
 * never trusted as a sender.
 */
export function parseInboxFrame(frame) {
  const lines = String(frame).split('\n');
  const event = lines.find((line) => line.startsWith('event: '))?.slice(7).trim();
  const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
  if (!data || (event !== undefined && event !== 'inbound')) return null;
  let value;
  try { value = JSON.parse(data); } catch { return null; }
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.cursor)
    || typeof value.conversationId !== 'string' || value.conversationId === ''
    || typeof value.content !== 'string') return null;
  const firstLine = value.content.split('\n', 1)[0];
  const from = /^\[mesh from ([^\]\s]+)\]$/.exec(firstLine)?.[1] ?? null;
  const reply = /^\[mesh reply from ([^\]\s]+) re conversation_id=([^\]\s]+)\]$/.exec(firstLine) ?? null;
  // No verified sender line means no trusted sender: the item is not an
  // authenticated inbound message and is dropped rather than guessed at.
  if (from === null && reply === null) return null;
  const body = value.content.includes('\n') ? value.content.slice(value.content.indexOf('\n') + 1) : '';
  return {
    cursor: value.cursor,
    conversationId: value.conversationId,
    from: from ?? reply[1],
    replyTo: typeof value.replyTo === 'string' && value.replyTo !== ''
      ? value.replyTo
      : (reply?.[2] ?? null),
    body,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : null,
  };
}

function latestEventAt(events) {
  let newest = null;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const at = typeof event.createdAt === 'string' ? event.createdAt : null;
    if (at && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/** A Mesh ID is the installation address; a bare name is resolved through the directory. */
export function meshTargetOf(to) {
  return typeof to === 'string' && to.includes('@') ? to : null;
}

/** The online mesh ID for a bare agent name, or null when none is registered. */
export function resolveMeshTarget(to, directory) {
  const direct = meshTargetOf(to);
  if (direct) return direct;
  if (typeof to !== 'string' || to.trim() === '' || !directory || typeof directory !== 'object') return null;
  const prefix = `${to.trim().toLowerCase()}-`;
  const candidates = Object.entries(directory)
    .filter(([meshId, entry]) => meshId.toLowerCase().startsWith(prefix)
      && entry && entry.status === 'online')
    .map(([meshId]) => meshId)
    .sort();
  return candidates[0] ?? null;
}

/**
 * The hub's own Mesh identity and transport.
 *
 * options:
 *   identityUrl  identity-runtime base URL (default http://127.0.0.1:13541)
 *   meshUrl      Colony Mesh gateway base URL (default http://127.0.0.1:1526)
 *   agent        the hub's own agent id (default 'garden-hub')
 *   harness      the hub's harness name (default 'garden-hub')
 *   cwd, machine the installation's directory and machine label
 *   fetchImpl    fetch implementation (tests substitute it)
 *   now          clock in epoch ms
 */
export function createMeshTransport({
  identityUrl = 'http://127.0.0.1:13541',
  meshUrl = 'http://127.0.0.1:1526',
  agent = 'garden-hub',
  harness = 'garden-hub',
  cwd = process.cwd(),
  machine = hostname(),
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (handle) => clearInterval(handle),
} = {}) {
  if (typeof agent !== 'string' || agent.trim() === '') throw new Error('agent must be a non-empty string');
  if (typeof harness !== 'string' || harness.trim() === '') throw new Error('harness must be a non-empty string');
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl must be a function');

  const identityBase = String(identityUrl).replace(/\/+$/, '');
  const meshBase = String(meshUrl).replace(/\/+$/, '');
  const normalizedAgent = agent.trim();
  const normalizedHarness = harness.trim();
  const machineLabel = String(machine).split('.')[0].toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const clientId = normalizedHarness;
  const surfaceId = `garden-hub-${normalizedHarness}`;

  let session = null;

  function clockMs() {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(instant)) throw new MeshTransportError('Mesh clock is invalid', 'clock-invalid');
    return instant;
  }

  async function callJson(url, { method = 'POST', headers = {}, body, timeout = timeoutMs } = {}) {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new MeshTransportError('Mesh transport is unreachable', 'mesh-unreachable');
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    return { status: response.status, body: payload };
  }

  // The hub joins under its own identity with installation metadata; identity
  // enrolls the installation with Mesh and returns the lease and the hub's own
  // mesh ID and inbox capability. Never an agent's sidecar or credential.
  async function join() {
    const joined = await callJson(`${identityBase}/identity-runtime/${encodeURIComponent(normalizedAgent)}/join`, {
      body: {
        clientId,
        surfaceId,
        message: `Garden Hub chat transport for ${normalizedAgent}.`,
        mesh: { harness: normalizedHarness, cwd: String(cwd), machine: machineLabel },
      },
    });
    const body = joined.body;
    if (joined.status !== 200 || !body || typeof body !== 'object'
      || typeof body.leaseId !== 'string' || typeof body.sessionToken !== 'string') {
      throw new MeshTransportError('Hub identity join failed', 'identity-unavailable');
    }
    const enrollment = body.meshEnrollment;
    if (!enrollment || enrollment.status !== 'enrolled' || typeof enrollment.meshId !== 'string'
      || typeof enrollment.heartbeatCredential !== 'string') {
      throw new MeshTransportError('Hub Mesh enrollment is unavailable', 'mesh-not-enrolled');
    }
    const at = clockMs();
    session = {
      leaseId: body.leaseId,
      sessionToken: body.sessionToken,
      meshId: enrollment.meshId,
      inboxCapability: enrollment.heartbeatCredential,
      heartbeatAt: at,
      expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : at + 30 * 60 * 1000,
    };
    return session;
  }

  async function heartbeat(current) {
    const reply = await callJson(`${meshBase}/mesh/v1/${encodeURIComponent(current.meshId)}/heartbeat`, {
      headers: { 'x-mesh-registration-credential': current.inboxCapability },
      body: {},
    });
    if (reply.status !== 200) throw new MeshTransportError('Hub Mesh heartbeat was refused', 'mesh-unavailable');
    current.heartbeatAt = clockMs();
    return current;
  }

  // One live session: joined when absent or near expiry, heartbeated when the
  // registration lease would otherwise lapse. A 401 from identity re-joins once.
  // Concurrent callers share one in-flight refresh, so a timer tick and a
  // request never join twice and leave two sessions behind.
  let refreshing = null;
  function ensureSession() {
    if (refreshing === null) {
      const run = refreshSession().finally(() => { if (refreshing === run) refreshing = null; });
      refreshing = run;
    }
    return refreshing;
  }

  async function refreshSession() {
    const at = clockMs();
    const step = decideSessionStep(
      session === null ? 0 : 1,
      session !== null && at >= session.expiresAt - JOIN_MARGIN_MS ? 1 : 0,
      session !== null && at - session.heartbeatAt >= HEARTBEAT_INTERVAL_MS ? 1 : 0,
    );
    if (step === 1) return join();
    if (step === 2) {
      let beatOk = 1;
      let beaten = session;
      try { beaten = await heartbeat(session); } catch { beatOk = 0; }
      return decideBeatOutcome(beatOk) === 1 ? join() : beaten;
    }
    return session;
  }

  // Keeps the registration online while the service runs, with or without a
  // dashboard request. One timer at most; a failed tick is retried by the next.
  let keepAliveTimer = null;
  function startKeepAlive() {
    if (decideTimerArm(keepAliveTimer === null ? 0 : 1) !== 1) return;
    keepAliveTimer = setTimer(() => { ensureSession().catch(() => {}); }, HEARTBEAT_INTERVAL_MS / 2);
    if (typeof keepAliveTimer?.unref === 'function') keepAliveTimer.unref();
    ensureSession().catch(() => {});
  }
  function stopKeepAlive() {
    if (keepAliveTimer === null) return;
    clearTimer(keepAliveTimer);
    keepAliveTimer = null;
  }

  async function forward(path, fields, { retryOnUnauthorized = true } = {}) {
    const current = await ensureSession();
    const reply = await callJson(`${identityBase}/identity-runtime/continuity/${path}`, {
      body: { leaseId: current.leaseId, clientId, sessionToken: current.sessionToken, ...fields },
    });
    if (reply.status === 401 && retryOnUnauthorized) {
      // Drop the refused session and any refresh still holding it, so the
      // retry joins instead of resending the dead token.
      session = null;
      refreshing = null;
      return forward(path, fields, { retryOnUnauthorized: false });
    }
    return reply;
  }

  /** The Mesh directory as the hub sees it; empty when it cannot be read. */
  async function list() {
    try {
      const reply = await forward('mesh/list', {});
      return reply.status === 200 && reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body)
        ? reply.body
        : {};
    } catch {
      return {};
    }
  }

  /**
   * Send one message over the Mesh as the hub. Returns the Mesh outcome for the
   * resolved target: accepted with its conversation id, or unavailable.
   */
  async function send({ to, content, messageId } = {}) {
    if (typeof content !== 'string' || content === '') throw new MeshTransportError('Message content is required', 'invalid-content');
    if (typeof messageId !== 'string' || messageId === '') throw new MeshTransportError('Message id is required', 'invalid-message-id');
    const target = meshTargetOf(to) ?? resolveMeshTarget(to, await list());
    if (target === null) return { to: typeof to === 'string' ? to : '', status: 'unavailable', conversationId: null };
    let reply;
    try {
      reply = await forward('mesh/send', { target, content, messageId, from: (await ensureSession()).meshId });
    } catch (error) {
      if (error instanceof MeshTransportError && error.reason === 'mesh-unreachable') {
        return { to, status: 'unavailable', conversationId: null };
      }
      throw error;
    }
    if (reply.status !== 200 || !reply.body || typeof reply.body !== 'object') {
      return { to, status: 'unavailable', conversationId: null };
    }
    const results = reply.body.results && typeof reply.body.results === 'object' ? reply.body.results : {};
    const outcome = results[target] ?? null;
    if (outcome && outcome.status === 'accepted' && typeof outcome.conversationId === 'string' && outcome.conversationId !== '') {
      return { to, status: 'accepted', conversationId: outcome.conversationId, meshId: target };
    }
    return { to, status: 'unavailable', conversationId: null, meshId: target };
  }

  /** The conversation's recorded lifecycle events, read with the hub's own inbox capability. */
  async function events(conversationId) {
    if (typeof conversationId !== 'string' || conversationId === '') return [];
    const current = await ensureSession();
    const reply = await callJson(`${meshBase}/a2a`, {
      headers: { authorization: `Bearer ${current.inboxCapability}` },
      body: {
        jsonrpc: '2.0',
        id: `ghub-events-${conversationId}`,
        method: 'tasks/get',
        params: { conversationId },
      },
    });
    const result = reply.status === 200 && reply.body && typeof reply.body === 'object' && !reply.body.error
      ? reply.body.result
      : null;
    if (!result || typeof result !== 'object' || !Array.isArray(result.events)) {
      throw new MeshTransportError('Mesh conversation events unavailable', 'mesh-events-unavailable');
    }
    return result.events.slice(-MAX_EVENTS);
  }

  /**
   * Items waiting in the hub's own inbox after `after`. The gateway streams the
   * inbox over SSE, so this reads the stream for at most `waitMs` and returns
   * the items seen; a cursor is the caller's to keep. Message text stays in the
   * item and is never logged here.
   */
  async function inbox({ after = 0, waitMs = 1500 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0) throw new MeshTransportError('Inbox cursor is invalid', 'invalid-cursor');
    const current = await ensureSession();
    let response;
    try {
      response = await fetchImpl(`${meshBase}/a2a/inbox/events?after=${after}`, {
        method: 'GET',
        headers: { accept: 'text/event-stream', authorization: `Bearer ${current.inboxCapability}` },
        signal: AbortSignal.timeout(waitMs),
      });
    } catch {
      return [];
    }
    if (!response || !response.ok || !response.body) return [];
    const items = [];
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      const reader = response.body.getReader();
      const deadline = clockMs() + waitMs;
      for (;;) {
        if (clockMs() > deadline) { await reader.cancel().catch(() => {}); break; }
        const part = await reader.read();
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const item = parseInboxFrame(frame);
          if (item) items.push(item);
        }
      }
    } catch {
      // A timeout or a dropped stream keeps whatever arrived before it.
    }
    return items;
  }

  /** The stage a recorded conversation may claim, from its events. */
  async function stageFor(conversationId, { accepted = true } = {}) {
    try {
      return stageFromEvents(await events(conversationId), { accepted });
    } catch {
      return {
        stage: accepted ? 'accepted' : 'unavailable',
        state: accepted ? 'accepted' : 'unknown',
        provenance: 'mesh-conversation',
        observed_at: null,
        events: [],
        reply: null,
        unavailable: true,
      };
    }
  }

  async function historyRpc(method, params) {
    const current = await ensureSession();
    const id = `ghub-${method}`;
    const reply = await callJson(`${meshBase}/a2a`, {
      headers: { authorization: `Bearer ${current.inboxCapability}` },
      body: { jsonrpc: '2.0', id, method, params },
    });
    const envelope = reply.body;
    if (reply.status !== 200 || envelope?.jsonrpc !== '2.0' || envelope.id !== id
      || envelope.error || !envelope.result || typeof envelope.result !== 'object') {
      throw new MeshTransportError('Mesh history unavailable', 'mesh-history-unavailable');
    }
    return { meshId: current.meshId, result: envelope.result };
  }

  async function historyPage(after = 0) {
    const { meshId, result } = await historyRpc('history/list', { after, limit: 100 });
    return { ...result, meshId };
  }

  async function historyEvents(conversationId, expectedMeshId) {
    const { meshId, result } = await historyRpc('history/events', { conversationId });
    if ((expectedMeshId && expectedMeshId !== meshId) || !Array.isArray(result.events)) {
      throw new MeshTransportError('Mesh history unavailable', 'mesh-history-unavailable');
    }
    return result.events;
  }

  return { agent: normalizedAgent, harness: normalizedHarness, machine: machineLabel, list, send, inbox, events, stageFor, historyPage, historyEvents, startKeepAlive, stopKeepAlive };
}
