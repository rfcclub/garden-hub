// ghub-transport-acp - the first adapter behind the transport seam: ACP.
//
// The Agent Client Protocol (ACP) is JSON-RPC 2.0 between a client (the hub)
// and an agent over a structured transport. This adapter speaks that wire
// shape over any peer that can deliver parsed JSON-RPC messages:
//
//   peer.request(method, params) -> Promise<result>
//   peer.notify(method, params)
//   peer.onMessage(handler)      - agent notifications (session updates)
//   peer.onRequest(handler)      - agent requests (permission questions);
//                                  the handler returns the result to send back
//   peer.onClose(handler)        - the transport dropped (a lost harness);
//                                  optional, like onRequest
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
//   session/load          -> { sessionId } or empty when the harness has no
//                            such session to resume; the adapter never reports
//                            a session as resumed unless the harness named it
//   session/prompt        -> { stopReason }
//   session/update        -> notification { sessionId, update: { sessionUpdate, ... } }
//   session/cancel        -> notification
//   session/request_permission
//                         -> agent request { sessionId, toolCall, options }
//                            answered with { outcome: { outcome: "selected", optionId } }
//                            or { outcome: { outcome: "cancelled" } }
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
};

// The base methods every ACP transport supports. Permission requests are
// added only when the peer can carry agent-initiated requests; a peer that
// lacks `onRequest` is still valid for prompt/update/cancel traffic. Resume
// (`session/load`) is part of the base set: a harness that cannot honour an id
// answers without a sessionId, which the adapter reports as unknown (#94).
const ACP_METHODS = {
  initialize: true,
  'session-new': true,
  'session-load': true,
  'session-prompt': true,
  'session-cancel': true,
  'session-update': true,
  // Answering is peer-independent: this adapter always exposes both halves
  // (`pendingQuestions` to read the question, `answerQuestion` to answer it),
  // so the method is claimed for every peer. Issue #100.
  'session-answer': true,
};

// Permission requests are the harness's own questions, not session updates.
// Only the option ids the harness offered may be selected, and only by the
// explicit answer command.
const PERMISSION_METHOD = 'session/request_permission';
const QUESTION_ID_PATTERN = /^q-[A-Za-z0-9._-]{1,120}$/;
const QUESTION_OPTION_KIND = /^(allow|reject)[a-z0-9_-]{0,31}$/;
const MAX_QUESTION_FIELD = 256;
export const MAX_QUESTION_OPTION_NAME = 500;
// A harness that asks more questions than the owner can answer must be
// refused, not queued: the store is where an unanswered question lives until
// it is answered or cancelled, so it is the place to bound. The option count
// is bounded too, because a single question with thousands of options is the
// amplification vector for the read route.
export const MAX_PENDING_QUESTIONS = 32;
export const MAX_QUESTION_OPTIONS = 32;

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
    || typeof peer.onMessage !== 'function' || typeof peer.close !== 'function'
    || (peer.onRequest !== undefined && typeof peer.onRequest !== 'function')
    || (peer.onClose !== undefined && typeof peer.onClose !== 'function')) {
    throw new TransportError('invalid-adapter', 'ACP adapter needs a peer with request, notify, onMessage and close');
  }

  const methods = { ...ACP_METHODS };
  if (typeof peer.onRequest === 'function') methods['session-request-permission'] = true;
  const capabilities = { options: { ...ACP_CAPABILITIES.options }, methods };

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
  // Permission questions the harness has asked and the hub has not answered
  // yet. Each is a protocol request awaiting a response: the question is
  // visible, but it is not a state the hub inferred, and it is never silently
  // answered.
  const questions = new Map();
  let questionSequence = 0;
  // Turns in flight, per session. A question is only answerable while the turn
  // that asked it is alive, so a turn's end, and a dropped transport, both
  // have to reach the store. The turn is keyed by session because that is the
  // provenance a question carries; the depth counts nested prompts so a turn
  // still in flight on the same session is not ended by an earlier one.
  const turnsInFlight = new Map();
  let disconnected = false;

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

  function beginTurn(sessionKey) {
    turnsInFlight.set(sessionKey, (turnsInFlight.get(sessionKey) ?? 0) + 1);
  }

  // Every pending question in the store resolves as cancelled; used when a
  // whole transport goes away or the adapter stops.
  function cancelAllQuestions() {
    for (const question of questions.values()) {
      question.resolve({ outcome: { outcome: 'cancelled' } });
    }
    questions.clear();
  }

  // The turn that asked a question has ended, so the question is over: it
  // resolves cancelled (the harness is told its request will not be answered)
  // and leaves the store, so no read surface offers it and no answer can be
  // accepted for a turn that no longer exists. A question is bound to the turn
  // that was in flight for its session when it arrived; one turn ending never
  // cancels another session's question, and a question asked outside any turn
  // has no turn to end, so it stays until stop() or a dropped transport.
  function endTurn(sessionKey) {
    if (!sessionKey) return;
    const depth = turnsInFlight.get(sessionKey);
    if (depth === undefined) return;
    if (depth > 1) {
      turnsInFlight.set(sessionKey, depth - 1);
      return;
    }
    turnsInFlight.delete(sessionKey);
    // A question whose provenance is this session asked into this turn, so it
    // ends with it. A question with no provenance (a harness holding several
    // sessions that named none) cannot be attributed to a turn at all, so it is
    // left for stop() or the transport dropping, rather than cancelled against
    // a turn it may not belong to.
    for (const [id, question] of questions) {
      if (question.turnSession !== sessionKey) continue;
      questions.delete(id);
      question.resolve({ outcome: { outcome: 'cancelled' } });
    }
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
    const eventSessionId = namedSessionId ?? soleSessionId();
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

  // The only session the harness has reported, or null when there are none or
  // several. Derived from `sessions` itself so a fallback never depends on the
  // newest-id variable kept for diagnostics.
  function soleSessionId() {
    if (sessions.size !== 1) return null;
    const [only] = sessions;
    return typeof only === 'string' ? only : null;
  }

  function questionSessionId(params) {
    const named = typeof params?.sessionId === 'string' && params.sessionId.trim() !== ''
      ? params.sessionId.trim()
      : null;
    const selected = named ?? soleSessionId();
    return typeof selected === 'string' ? selected.slice(0, MAX_QUESTION_FIELD) : null;
  }

  function questionOptions(params) {
    if (!Array.isArray(params?.options) || params.options.length === 0) {
      throw new TransportError('invalid-request', 'ACP permission request has no options');
    }
    if (params.options.length > MAX_QUESTION_OPTIONS) {
      throw new TransportError('invalid-request', `ACP permission request has more than ${MAX_QUESTION_OPTIONS} options`);
    }
    const seen = new Set();
    const options = [];
    for (const entry of params.options) {
      if (!isObject(entry)) {
        throw new TransportError('invalid-request', 'ACP permission option must be an object');
      }
      const optionId = typeof entry.optionId === 'string' ? entry.optionId.trim() : '';
      const kind = typeof entry.kind === 'string' ? entry.kind.trim() : '';
      if (optionId === '' || optionId.length > MAX_QUESTION_FIELD || !QUESTION_OPTION_KIND.test(kind)) {
        throw new TransportError('invalid-request', 'ACP permission option is invalid');
      }
      if (seen.has(optionId)) {
        throw new TransportError('invalid-request', 'ACP permission options repeat an optionId');
      }
      seen.add(optionId);
      const option = { optionId, kind };
      if (typeof entry.name === 'string' && entry.name.trim() !== '') {
        option.name = entry.name.trim().slice(0, MAX_QUESTION_OPTION_NAME);
      }
      options.push(option);
    }
    return options;
  }

  function newQuestionId() {
    questionSequence += 1;
    return `q-${questionSequence}`;
  }

  // An agent-initiated JSON-RPC request. Only the permission method is
  // supported; anything else is refused so the peer does not leave a request
  // hanging. The returned promise resolves when the hub answers.
  function onPeerRequest(message) {
    if (!started || stopped) {
      return Promise.reject(new TransportError('invalid-state', 'ACP adapter is not started'));
    }
    if (!isObject(message) || typeof message.method !== 'string') {
      return Promise.reject(new TransportError('invalid-request', 'Agent request must be an object'));
    }
    if (message.method !== PERMISSION_METHOD) {
      return Promise.reject(new TransportError('unsupported-request', `Unsupported agent request: ${message.method}`));
    }
    if (!isObject(message.params)) {
      return Promise.reject(new TransportError('invalid-request', 'ACP permission request needs params'));
    }
    let options;
    try {
      options = questionOptions(message.params);
    } catch (error) {
      return Promise.reject(error);
    }
    // The store is bounded: a harness that outruns the owner is refused with a
    // protocol error it can act on, instead of growing the store silently.
    if (questions.size >= MAX_PENDING_QUESTIONS) {
      return Promise.reject(new TransportError(
        'too-many-questions',
        `ACP adapter already holds ${MAX_PENDING_QUESTIONS} unanswered questions`,
      ));
    }
    const id = newQuestionId();
    const question = {
      id,
      kind: 'permission',
      sessionId: questionSessionId(message.params),
      toolCallId: typeof message.params.toolCall?.toolCallId === 'string'
        && message.params.toolCall.toolCallId.trim() !== ''
        ? message.params.toolCall.toolCallId.trim().slice(0, MAX_QUESTION_FIELD)
        : null,
      options,
      observedAt: observedAt(),
    };
    // What the question is bound to, recorded when it arrives: the session
    // whose turn was in flight, or null if no turn was open. Internal
    // bookkeeping — never part of a projection.
    const turnSession = turnsInFlight.has(question.sessionId) ? question.sessionId : null;
    return new Promise((resolve) => {
      questions.set(id, { ...question, turnSession, resolve });
    });
  }

  // A dropped transport is not a stopped adapter: the harness is gone without
  // a protocol goodbye, so every question it asked is unanswerable and the
  // adapter must stop reporting a status it can no longer observe.
  function onPeerClosed() {
    // `stop()` closes the peer on purpose; that is an ordered shutdown, not a
    // dropped harness, and it has already cancelled the questions.
    if (disconnected || stopped) return;
    disconnected = true;
    started = false;
    cancelAllQuestions();
    turnsInFlight.clear();
    emitStatus('failed');
  }

  peer.onMessage(onPeerMessage);
  // A peer that cannot carry agent requests (an older transport) leaves the
  // adapter read-only for questions instead of pretending they are handled.
  if (typeof peer.onRequest === 'function') peer.onRequest(onPeerRequest);
  // A peer that cannot signal a drop leaves questions alive until stop(); that
  // is the same read-only fallback, stated rather than assumed.
  if (typeof peer.onClose === 'function') peer.onClose(onPeerClosed);

  return {
    capabilities,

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
      // A start is a new connection over this peer, so the drop that ended the
      // last one no longer describes the current transport. Without this reset
      // the second drop would be ignored and the very defect #83 reports —
      // answerable questions on a dead harness, status stuck at `working` —
      // would come back silently on a restarted adapter.
      disconnected = false;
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
        // A stopped adapter cannot answer, so resolve every outstanding
        // permission request as cancelled instead of leaving it hanging.
        cancelAllQuestions();
        turnsInFlight.clear();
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
      if (method === 'session/load') {
        // Resume is the harness's own promise, so it is only ever reported as
        // resumed when the harness answered with the session it loaded. A
        // harness that does not know the id answers with nothing, and that is
        // reported as unknown by the caller rather than as a resumed session.
        const requestedSessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
        const result = await peer.request(method, params);
        if (!isObject(result)) {
          throw new TransportError('invalid-response', 'ACP session/load response must be an object');
        }
        const loaded = typeof result.sessionId === 'string' ? result.sessionId.trim() : '';
        if (loaded === '') {
          if (requestedSessionId === '') {
            throw new TransportError('invalid-response', 'ACP session/load response is missing a sessionId');
          }
          return { status: 'unknown', reason: 'not-found' };
        }
        sessionId = loaded;
        sessions.add(loaded);
        emitStatus('working');
        return { sessionId: loaded };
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
        const turnSessionId = requestedSessionId ?? soleSessionId();
        // The turn is in flight from the moment its prompt is sent: that is the
        // window in which a question asked for this session is answerable.
        const turnKey = turnSessionId;
        if (turnKey) beginTurn(turnKey);
        let result;
        try {
          result = await peer.request(method, params);
        } catch (error) {
          if (turnKey) endTurn(turnKey);
          emitEvent(projectTransportEvent({
            kind: 'authoritative',
            type: 'session/prompt-failed',
            ...(turnSessionId ? { sessionId: turnSessionId } : {}),
            observedAt: observedAt(),
          }));
          throw error;
        }
        if (!isObject(result) || typeof result.stopReason !== 'string' || result.stopReason.trim() === '') {
          if (turnKey) endTurn(turnKey);
          emitEvent(projectTransportEvent({
            kind: 'authoritative',
            type: 'session/prompt-failed',
            ...(turnSessionId ? { sessionId: turnSessionId } : {}),
            observedAt: observedAt(),
          }));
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
        // The turn the harness just reported as complete is over, so any
        // question it was still holding resolves cancelled and leaves the
        // store — before the caller sees the result, so a read that follows
        // the turn's end can never offer an answerable question for it.
        if (turnKey) endTurn(turnKey);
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

    pendingQuestions() {
      return [...questions.values()].map((question) => ({
        id: question.id,
        kind: question.kind,
        sessionId: question.sessionId,
        toolCallId: question.toolCallId,
        options: question.options.map((option) => ({ ...option })),
        observedAt: question.observedAt,
      }));
    },

    answerQuestion(questionId, optionId) {
      if (typeof questionId !== 'string' || !QUESTION_ID_PATTERN.test(questionId)
        || typeof optionId !== 'string' || optionId.trim() === '') {
        throw new TransportError('invalid-option', 'Question id and option id must be non-empty strings');
      }
      const question = questions.get(questionId);
      if (!question) {
        throw new TransportError('unknown-question', 'No pending question has that id');
      }
      const selected = optionId.trim();
      if (!question.options.some((option) => option.optionId === selected)) {
        throw new TransportError('invalid-option', 'Option was not offered for this question');
      }
      questions.delete(questionId);
      const result = { outcome: { outcome: 'selected', optionId: selected } };
      question.resolve(result);
      return result;
    },

    isTurnInFlight(targetSessionId) {
      const requested = typeof targetSessionId === 'string' && targetSessionId.trim() !== ''
        ? targetSessionId.trim()
        : null;
      const key = requested ?? soleSessionId();
      if (key) return (turnsInFlight.get(key) ?? 0) > 0;
      return turnsInFlight.size > 0;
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
        pendingQuestions: questions.size,
        capabilities,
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
  const requestHandlers = new Set();
  const closeHandlers = new Set();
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
    onRequest(handler) {
      requestHandlers.add(handler);
      return () => requestHandlers.delete(handler);
    },
    // A real stdio peer signals the drop when the harness process goes away;
    // the replay peer signals it on close so the same handler runs.
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const handler of closeHandlers) handler();
    },
    // Test driver: model a transport that is re-established over the same peer
    // object (a peer the adapter keeps across a drop). A stdio peer would be a
    // new object; a reconnecting peer is the same shape, and either way the
    // adapter must treat the next close as a drop again.
    reconnect() {
      closed = false;
    },
    // Test driver: deliver an agent-initiated request (one that expects a
    // response) through the same inbound-request path a real transport uses.
    requestFromAgent(method, params) {
      calls.push({ kind: 'agent-request', method, params });
      if (requestHandlers.size === 0) {
        return Promise.reject(new TransportError('unsupported-request', `No handler for ${method}`));
      }
      const [handler] = requestHandlers;
      return handler({ jsonrpc: '2.0', id: `agent-${calls.length}`, method, params });
    },
    // Test driver: deliver the next captured notification on demand.
    deliverNext,
    deliverAll() {
      while (deliverNext()) { /* drain */ }
    },
  };
}
