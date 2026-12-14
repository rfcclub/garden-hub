// ghub-transport-acp - the first adapter behind the transport seam: ACP.
//
// The Agent Client Protocol (ACP) is JSON-RPC 2.0 between a client (the hub)
// and an agent over a structured transport. This adapter speaks that wire
// shape over any peer that can deliver parsed JSON-RPC messages:
//
//   peer.request(method, params) -> Promise<result>
//   peer.notify(method, params)
//   peer.onMessage(handler)      - agent notifications (session updates)
//   peer.close()
//
// A real harness process supplies a stdio peer; the tests substitute a replay
// peer that replays captured protocol streams, so only the transport is
// faked. The adapter never reads a harness's terminal screen and never
// invents state: a session's status comes only from the protocol's own
// session/update events and from the result of a prompt turn.
//
// Protocol shape (ACP, version 1):
//   initialize            -> { protocolVersion, agentCapabilities, ... }
//   session/new           -> { sessionId }
//   session/prompt        -> { stopReason }
//   session/update        -> notification { sessionId, update: { sessionUpdate, ... } }
//   session/cancel        -> notification
//
// A turn's end comes from the protocol's own completion: the stopReason of
// the session/prompt response. Session updates that report a turn end are
// projected with kind "authoritative"; anything inferred locally is labelled
// "reported" or "observed" by the caller, never authoritative here.

import { assertOptionsSupported, projectTransportEvent, TransportError } from './ghub-transport.mjs';

const ACP_CAPABILITIES = {
  options: {
    // The harness can hold more than one session at once.
    'multi-session': true,
    // The hub may ask for a session to be cancelled mid-turn.
    'session-cancel': true,
  },
  methods: {
    initialize: true,
    'session-new': true,
    'session-prompt': true,
    'session-cancel': true,
    'session-update': true,
  },
};

// ACP session/update kinds that state a session or turn outcome. These are
// the only updates this adapter projects as a status; every other update is
// projected as a bare event with no status, so the hub cannot mistake
// activity for an outcome.
const STATUS_BY_UPDATE = new Map([
  ['agent_message_chunk', null],
  ['user_message_chunk', null],
  ['tool_call', 'working'],
  ['tool_call_update', 'working'],
  ['plan', 'working'],
  ['available_commands_update', null],
  ['current_mode_update', null],
  ['config_option_update', null],
  ['session_info_update', null],
]);

// The stopReason an ACP turn ends with, mapped to the hub status vocabulary.
const STATUS_BY_STOP_REASON = new Map([
  ['end_turn', 'done'],
  ['max_tokens', 'done'],
  ['max_turn_requests', 'done'],
  ['refusal', 'waiting'],
  ['cancelled', 'stopped'],
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireSessionId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TransportError('invalid-response', 'ACP response is missing a sessionId');
  }
  return value.trim();
}

/**
 * Create the ACP adapter over a substituted transport peer.
 *
 * `peer` is the only thing substituted in tests: a replay peer replays
 * captured streams through the same request/notify/onMessage shape.
 */
export function createAcpAdapter({ peer, now = () => new Date() } = {}) {
  if (!peer || typeof peer.request !== 'function' || typeof peer.notify !== 'function'
    || typeof peer.onMessage !== 'function' || typeof peer.close !== 'function') {
    throw new TransportError('invalid-adapter', 'ACP adapter needs a peer with request, notify, onMessage and close');
  }

  const eventHandlers = new Set();
  const statusHandlers = new Set();
  let started = false;
  let stopped = false;
  let status = 'unknown';
  // Every session the harness has reported. `sessionId` stays the newest, for
  // diagnostics only; provenance for a turn comes from the session the
  // request names (see session/prompt).
  const sessions = new Set();
  let sessionId = null;
  let protocolVersion = null;
  let lastEventAt = null;
  let eventsSeen = 0;

  function observedAt() {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(instant) ? new Date(instant).toISOString() : new Date().toISOString();
  }

  function emitStatus(next) {
    if (status === next) return;
    status = next;
    for (const handler of statusHandlers) handler(next);
  }

  function emitEvent(event) {
    eventsSeen += 1;
    lastEventAt = event.observed_at ?? null;
    for (const handler of eventHandlers) handler(event);
  }

  // Session updates are the harness speaking about its own session: they are
  // authoritative by construction. A status is attached only when the update
  // kind states an outcome; a bare update never certifies a state.
  function onPeerMessage(message) {
    if (!isObject(message) || message.method !== 'session/update' || !isObject(message.params)) return;
    const update = isObject(message.params.update) ? message.params.update : {};
    const updateKind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : null;
    if (!updateKind) return;
    // An update that names no session can only be attributed when the harness
    // holds exactly one; with several open, attributing it to the newest would
    // mislabel provenance, so the session id is left off.
    const namedSessionId = typeof message.params.sessionId === 'string' && message.params.sessionId.trim() !== ''
      ? message.params.sessionId.trim()
      : null;
    const eventSessionId = namedSessionId ?? (sessions.size === 1 ? sessionId : null);
    const mapped = STATUS_BY_UPDATE.get(updateKind);
    const projectedStatus = mapped === undefined ? null : mapped;
    const event = projectTransportEvent({
      kind: 'authoritative',
      type: `session/${updateKind}`,
      ...(eventSessionId ? { sessionId: eventSessionId } : {}),
      ...(projectedStatus ? { status: projectedStatus } : {}),
      observedAt: observedAt(),
    });
    emitEvent(event);
    if (projectedStatus) emitStatus(projectedStatus);
  }

  peer.onMessage(onPeerMessage);

  return {
    capabilities: ACP_CAPABILITIES,

    async start(options = {}) {
      if (started) throw new TransportError('invalid-state', 'ACP adapter is already started');
      // Refuse, before anything starts, any option this harness cannot honour.
      assertOptionsSupported(ACP_CAPABILITIES, options);
      emitStatus('starting');
      const result = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      if (!isObject(result) || typeof result.protocolVersion !== 'number') {
        emitStatus('failed');
        throw new TransportError('invalid-response', 'ACP initialize response is missing protocolVersion');
      }
      protocolVersion = result.protocolVersion;
      started = true;
      stopped = false;
      emitStatus('ready');
      return { protocolVersion };
    },

    async stop() {
      if (!started || stopped) return;
      stopped = true;
      started = false;
      try {
        await peer.close();
      } finally {
        emitStatus('stopped');
      }
    },

    async request(method, params = {}) {
      if (!started || stopped) {
        throw new TransportError('invalid-state', 'ACP adapter is not started');
      }
      if (typeof method !== 'string' || method.trim() === '') {
        throw new TransportError('invalid-request', 'Request method must be a non-empty string');
      }
      if (method === 'session/new') {
        const result = await peer.request(method, params);
        if (!isObject(result)) {
          throw new TransportError('invalid-response', 'ACP session/new response must be an object');
        }
        sessionId = requireSessionId(result.sessionId);
        sessions.add(sessionId);
        emitStatus('working');
        return { sessionId };
      }
      if (method === 'session/prompt') {
        // The harness can hold several sessions at once, so the turn belongs to
        // the session this request names, not to the most recently created one.
        // A prompt that names no session falls back to the only session the
        // harness has reported; with more than one open that is ambiguous, so
        // the provenance is left off rather than mislabelled.
        const requestedSessionId = typeof params?.sessionId === 'string' && params.sessionId.trim() !== ''
          ? params.sessionId.trim()
          : null;
        const turnSessionId = requestedSessionId
          ?? (sessions.size === 1 ? sessionId : null);
        const result = await peer.request(method, params);
        if (!isObject(result) || typeof result.stopReason !== 'string' || result.stopReason.trim() === '') {
          throw new TransportError('invalid-response', 'ACP session/prompt response is missing stopReason');
        }
        const stopReason = result.stopReason.trim();
        const next = STATUS_BY_STOP_REASON.get(stopReason) ?? 'unknown';
        // The turn's end is the protocol's own completion, projected as an
        // authoritative event so the hub shows protocol state only.
        emitEvent(projectTransportEvent({
          kind: 'authoritative',
          type: 'session/prompt-complete',
          ...(turnSessionId ? { sessionId: turnSessionId } : {}),
          status: next === 'unknown' ? 'unknown' : next,
          observedAt: observedAt(),
        }));
        emitStatus(next);
        return { stopReason };
      }
      return peer.request(method, params);
    },

    send(method, params = {}) {
      if (!started || stopped) {
        throw new TransportError('invalid-state', 'ACP adapter is not started');
      }
      if (typeof method !== 'string' || method.trim() === '') {
        throw new TransportError('invalid-request', 'Notification method must be a non-empty string');
      }
      peer.notify(method.trim(), params);
    },

    onEvent(handler) {
      if (typeof handler !== 'function') {
        throw new TransportError('invalid-adapter', 'onEvent needs a handler function');
      }
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },

    onStatus(handler) {
      if (typeof handler !== 'function') {
        throw new TransportError('invalid-adapter', 'onStatus needs a handler function');
      }
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },

    diagnostics() {
      return {
        adapter: 'acp',
        status,
        started,
        stopped,
        protocolVersion,
        sessionId, // the newest harness id; the hub hashes it before display
        sessions: [...sessions],
        eventsSeen,
        lastEventAt,
        capabilities: ACP_CAPABILITIES,
      };
    },
  };
}

/**
 * A replay peer: the substitution point for adapter tests. It replays a
 * captured protocol stream (responses keyed by method, notifications in
 * order) through the same peer shape a real stdio transport would use, so
 * tests prove adapter behaviour against recorded protocol, not a fake hub.
 */
export function createReplayPeer({ responses = {}, notifications = [] } = {}) {
  const handlers = new Set();
  const calls = [];
  let closed = false;
  let notificationIndex = 0;

  function deliverNext() {
    const note = notifications[notificationIndex];
    if (!note) return false;
    notificationIndex += 1;
    for (const handler of handlers) handler(note);
    return true;
  }

  return {
    calls,
    get closed() { return closed; },
    async request(method, params) {
      calls.push({ kind: 'request', method, params });
      if (!Object.prototype.hasOwnProperty.call(responses, method)) {
        throw new TransportError('replay-missing', `No captured response for ${method}`);
      }
      const value = responses[method];
      // Notifications are delivered on the test's cadence (deliverNext /
      // deliverAll), never automatically: a captured stream is replayed one
      // step at a time so a test observes each event where it subscribes,
      // instead of the whole backlog draining inside initialize.
      return typeof value === 'function' ? value(params) : value;
    },
    notify(method, params) {
      calls.push({ kind: 'notify', method, params });
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close() {
      closed = true;
    },
    // Test driver: deliver the next captured notification on demand.
    deliverNext,
    deliverAll() {
      while (deliverNext()) { /* drain */ }
    },
  };
}
