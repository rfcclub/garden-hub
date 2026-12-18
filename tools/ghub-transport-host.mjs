// ghub-transport-host - the authenticated host for transport commands.
//
// The host is the process boundary from issue #23: it binds loopback by
// default, checks the exact Origin, requires authentication, and protects
// commands against replay with an idempotent command id and a receipt.
//
// Unlike the assignment store, this host speaks to harness adapters through
// the transport seam. Every command type starts disabled: a command is
// refused until the operator enables its type, and once enabled it leaves a
// receipt. A replayed command id has no second effect and returns the first
// receipt. Nothing here dispatches work on its own; the host only admits a
// command the operator enabled, through the seam, and records the outcome.
//
// Authentication reuses the dashboard's bearer-token discipline: a token
// configured out of band, compared in constant time. The viewer's identity
// would come from the private network's own authentication in deployment;
// here the token is the configured credential and no token is ever returned
// in a response or a receipt.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertTransportAdapter, TransportError } from './ghub-transport.mjs';
import { inspectCommand } from './ghub-transport-policy.mjs';

const STATE_FILE = 'transport-commands.json';
const STATE_VERSION = 1;
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/;
const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RECEIPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// The question read is bounded in bytes, not in count: how many questions fit
// depends on how wide each one is, and the operator's reader is the thing that
// must not be handed a body larger than it can hold. A projection that cannot
// return everything says so, the same way a page over the event log does.
export const MAX_QUESTION_RESPONSE_BYTES = 65536;
const QUESTION_RESPONSE_DROP_REASON = 'response-byte-limit';

// Command types the host knows about. Each starts disabled; enabling one is
// an operator decision recorded in configuration, never a request default.
export const COMMAND_TYPES = ['session-prompt', 'session-cancel', 'session-answer', 'session-start', 'session-resume'];

export class TransportHostError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'TransportHostError';
    this.status = status;
  }
}

function fail(status, message) {
  throw new TransportHostError(status, message);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function readState(path) {
  if (!existsSync(path)) return { missing: true };
  try {
    const raw = readFileSync(path, 'utf8');
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return { corrupt: true };
    }
    if (stored.version !== STATE_VERSION) return { corrupt: true };
    if (!stored.receipts || typeof stored.receipts !== 'object' || Array.isArray(stored.receipts)) {
      return { corrupt: true };
    }
    return stored;
  } catch {
    return { corrupt: true };
  }
}

function tokenMatches(header, token) {
  if (typeof header !== 'string' || typeof token !== 'string' || token === '') return false;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) return false;
  const given = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

/**
 * The exact-origin rule for a write: the Origin must name this loopback host
 * exactly (scheme, host and port). A missing Origin is refused rather than
 * accepted, so a non-browser client cannot bypass the same-origin rule by
 * omitting the header.
 */
export function checkExactOrigin(headers, host) {
  const origin = headers?.origin;
  if (typeof origin !== 'string' || typeof host !== 'string' || host.trim() === '') {
    fail(403, 'Forbidden');
  }
  if (!LOOPBACK_ORIGIN.test(origin)) fail(403, 'Forbidden');
  let normalized;
  try {
    normalized = new URL(origin).origin;
  } catch {
    fail(403, 'Forbidden');
  }
  if (normalized !== `http://${host.toLowerCase()}`) fail(403, 'Forbidden');
}

export function assertCommandId(value, field = 'commandId') {
  if (typeof value !== 'string' || !COMMAND_ID_PATTERN.test(value)) {
    fail(400, `Invalid ${field}`);
  }
  if (Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
    fail(400, `Invalid ${field}`);
  }
  return value;
}

export function receiptFor(commandId, type, outcome, at) {
  // The receipt id is derived from the command id so a retry can be matched
  // to the first receipt without storing anything secret.
  const digest = createHash('sha256').update(commandId).digest('hex').slice(0, 32);
  return {
    id: `rcpt-${digest}`,
    command_id: commandId,
    type,
    outcome,
    recorded_at: at,
    duplicate: false,
  };
}

function assertCommandType(value) {
  if (typeof value !== 'string' || !COMMAND_TYPES.includes(value)) {
    fail(400, 'Invalid command type');
  }
  return value;
}

/**
 * Create the transport command host.
 *
 * Options:
 *   stateRoot       directory holding the receipt ledger (required for writes)
 *   token           bearer token configured out of band; without one the host
 *                   refuses every write with 503, like the sessions route
 *   enabledCommands operator-enabled command types; every type starts disabled
 *   adapter         the transport adapter commands run through (optional;
 *                   a command with no adapter behind it is refused)
 *   now             clock, injected in tests
 */
export function createTransportHost({
  stateRoot,
  token,
  enabledCommands = [],
  adapter = null,
  now = () => new Date(),
} = {}) {
  if (adapter !== null && adapter !== undefined) {
    try {
      assertTransportAdapter(adapter);
    } catch (error) {
      if (error instanceof TransportError) fail(500, 'Transport adapter is invalid');
      throw error;
    }
  }
  const enabled = new Set();
  for (const type of enabledCommands ?? []) {
    if (!COMMAND_TYPES.includes(type)) fail(500, 'Invalid enabled command type');
    enabled.add(type);
  }
  const configured = typeof stateRoot === 'string' && stateRoot.trim() !== ''
    && typeof token === 'string' && token !== '';

  function clockIso() {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(instant)) fail(500, 'Transport host clock is invalid');
    return new Date(instant).toISOString();
  }

  function statePath() {
    return join(stateRoot, STATE_FILE);
  }

  function loadState() {
    const state = readState(statePath());
    if (state.corrupt) fail(503, 'Transport commands unavailable');
    if (state.missing) return { version: STATE_VERSION, receipts: {} };
    return state;
  }

  function saveState(state) {
    ensureDir(stateRoot);
    writeJsonAtomically(statePath(), state);
  }

  // --- deterministic policy --------------------------------------------------
  //
  // The deny-list itself lives in ghub-transport-policy.mjs, where it is
  // documented and tested as a unit. This host applies it to every command
  // that carries a structured instruction, before the adapter sees it. See
  // that module for the scope statement: only the envelope this host names.
  function applyPolicy(params) {
    const verdict = inspectCommand({ params });
    if (verdict.refused) {
      fail(422, `Refused by policy ${verdict.rule}: ${verdict.label}`);
    }
  }
  // Commands run concurrently, so the idempotency check cannot be a plain
  // check-then-act split across the command's await. Two things make the
  // ledger safe: `inflight` collapses concurrent retries of one command id
  // onto a single effect, and `withStateLock` serialises each
  // read-modify-write of the receipt file so two distinct commands cannot
  // overwrite each other's receipt.
  const inflight = new Map();
  let stateQueue = Promise.resolve();

  function withStateLock(fn) {
    const run = stateQueue.then(fn);
    stateQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  // Cancel notifications have no wire response, so a cancel receipt cannot
  // assert cancellation at send time. While a turn is in flight it records
  // `requested: true, pending: true, cancelled: false`, and resolves once the
  // turn settles (with `cancelled: true` only on harness-confirmed `stopped`).
  const pendingCancels = new Map();
  const settledCancels = new Map();
  const hostTurnsInFlight = new Map();
  const adapterActiveSessions = new Set();
  let hostTotalTurns = 0;

  function sessionKeyFor(params) {
    const requested = typeof params?.sessionId === 'string' && params.sessionId.trim() !== ''
      ? params.sessionId.trim()
      : null;
    if (requested) return requested;
    const sessions = adapter?.diagnostics?.()?.sessions;
    if (Array.isArray(sessions) && sessions.length === 1 && typeof sessions[0] === 'string') {
      return sessions[0];
    }
    return null;
  }

  function isTurnActive(sessionKey) {
    if (typeof adapter?.isTurnInFlight === 'function') {
      return adapter.isTurnInFlight(sessionKey)
        || (sessionKey === null && hostTotalTurns > 0);
    }
    if (sessionKey !== null) {
      if ((hostTurnsInFlight.get(sessionKey) ?? 0) > 0) return true;
      if (adapterActiveSessions.has(sessionKey)) return true;
      if (hostTotalTurns === 0 && adapterActiveSessions.size === 0) {
        const status = adapter?.diagnostics?.()?.status;
        return status === 'working' || status === 'waiting';
      }
      return false;
    }
    if (hostTotalTurns > 0 || adapterActiveSessions.size > 0) return true;
    const status = adapter?.diagnostics?.()?.status;
    return status === 'working' || status === 'waiting';
  }

  function resolveCancels({ sessionId = null, cancelled = false, wildcard = false } = {}) {
    if (pendingCancels.size === 0) return;
    const matched = [];
    for (const [id, entry] of pendingCancels) {
      const matches = wildcard
        || (entry.sessionId === null && sessionId === null)
        || (sessionId !== null && entry.sessionId === sessionId);
      if (!matches) continue;
      matched.push(id);
    }
    if (matched.length === 0) return;
    const nextOutcome = { requested: true, pending: false, cancelled: Boolean(cancelled) };
    for (const id of matched) {
      pendingCancels.delete(id);
      settledCancels.set(id, nextOutcome);
    }
    if (!configured) return;
    withStateLock(() => {
      const state = loadState();
      const writtenIds = [];
      for (const id of matched) {
        if (!settledCancels.has(id)) continue;
        const existing = state.receipts[id];
        if (!existing || existing.type !== 'session-cancel') continue;
        state.receipts[id] = { ...existing, outcome: { ...nextOutcome } };
        writtenIds.push(id);
      }
      if (writtenIds.length > 0) {
        saveState(state);
        for (const id of writtenIds) settledCancels.delete(id);
      }
    }).catch(() => {
      // Keep the resolved outcome in settledCancels if disk state is temporarily unavailable.
    });
  }

  if (adapter) {
    adapter.onEvent((event) => {
      if (!event || typeof event !== 'object') return;
      const eventSessionId = typeof event.session_id === 'string' && event.session_id.trim() !== ''
        ? event.session_id.trim()
        : null;
      if (event.type === 'session/prompt-complete') {
        if (eventSessionId !== null) adapterActiveSessions.delete(eventSessionId);
        resolveCancels({
          sessionId: eventSessionId,
          cancelled: event.status === 'stopped',
        });
      } else if (event.type === 'session/prompt-failed') {
        if (eventSessionId !== null) adapterActiveSessions.delete(eventSessionId);
        resolveCancels({
          sessionId: eventSessionId,
          cancelled: false,
        });
      } else if (eventSessionId !== null) {
        if (event.status === 'working' || event.status === 'waiting') {
          adapterActiveSessions.add(eventSessionId);
        } else if (event.status === 'done' || event.status === 'stopped' || event.status === 'failed') {
          adapterActiveSessions.delete(eventSessionId);
        }
      }
    });
    adapter.onStatus((nextStatus) => {
      if (nextStatus === 'failed' || nextStatus === 'stopped') {
        adapterActiveSessions.clear();
        resolveCancels({ cancelled: false, wildcard: true });
      } else if (nextStatus === 'ready') {
        adapterActiveSessions.clear();
      }
    });
  }

  async function runCommand(type, params, commandId) {
    // The deterministic policy layer is this host's own (`capabilities().policy`),
    // so destructive instructions must still fail with 422 before checking whether
    // a peer is wired (#150).
    if (type === 'session-prompt' || type === 'session-start' || type === 'session-resume') {
      applyPolicy(params);
    }
    // No peer is not a transient fault: nothing in the hub starts a harness on
    // demand, so a retry cannot help until the operator names one. The refusal
    // says which component is missing, and the capability read reports the same
    // fact before the command is attempted (issue #86).
    if (!adapter) fail(503, 'No transport peer configured');
    if (type === 'session-prompt') {
      const turnKey = sessionKeyFor(params);
      hostTotalTurns += 1;
      if (turnKey !== null) hostTurnsInFlight.set(turnKey, (hostTurnsInFlight.get(turnKey) ?? 0) + 1);
      try {
        const result = await adapter.request('session/prompt', params);
        if (typeof adapter.isTurnInFlight !== 'function') {
          const stopReason = typeof result?.stopReason === 'string' ? result.stopReason.trim() : '';
          resolveCancels({ sessionId: turnKey, cancelled: stopReason === 'cancelled' });
        }
        return result;
      } catch (error) {
        if (typeof adapter.isTurnInFlight !== 'function') {
          resolveCancels({ sessionId: turnKey, cancelled: false });
        }
        throw error;
      } finally {
        hostTotalTurns = Math.max(0, hostTotalTurns - 1);
        if (turnKey !== null) {
          const depth = hostTurnsInFlight.get(turnKey) ?? 0;
          if (depth <= 1) {
            hostTurnsInFlight.delete(turnKey);
            if (typeof adapter.isTurnInFlight !== 'function') {
              adapterActiveSessions.delete(turnKey);
            }
          } else {
            hostTurnsInFlight.set(turnKey, depth - 1);
          }
        }
      }
    }
    if (type === 'session-start') {
      return adapter.request('session/new', params);
    }
    if (type === 'session-resume') {
      const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
      if (sessionId === '') fail(400, 'Invalid session id');
      try {
        return await adapter.request('session/load', params);
      } catch (error) {
        // A resume the harness cannot honour is reported as unknown, never as
        // resumed. Peer/RPC rejections (`rpc-error`, `harness-error`) fall
        // through to `unknown`; local adapter-state, dropped-transport or
        // malformed-response errors still surface to the caller.
        if (error instanceof TransportError && error.code !== 'rpc-error' && error.code !== 'harness-error') {
          throw error;
        }
        return { status: 'unknown', reason: 'not-found', message: error instanceof Error ? error.message : 'unknown session' };
      }
    }
    if (type === 'session-cancel') {
      // Interrupt is a notification, not a request: the harness confirms it
      // with the prompt turn's own `stopReason: 'cancelled'`, and nothing
      // here can observe that confirmation at send time (#85). While the
      // turn is in flight the receipt records `requested: true, pending:
      // true, cancelled: false`, and resolves once the turn settles -- with
      // `cancelled: true` only when the harness itself reported `stopped`.
      const targetSession = sessionKeyFor(params);
      const active = isTurnActive(targetSession);
      if (!active) {
        await adapter.send('session/cancel', params);
        return { requested: true, pending: false, cancelled: false };
      }
      const initial = { requested: true, pending: true, cancelled: false };
      pendingCancels.set(commandId, { commandId, sessionId: targetSession, outcome: initial });
      try {
        await adapter.send('session/cancel', params);
      } catch (error) {
        pendingCancels.delete(commandId);
        settledCancels.delete(commandId);
        throw error;
      }
      const settled = settledCancels.get(commandId);
      if (settled) return { ...settled };
      return initial;
    }
    if (type === 'session-answer') {
      if (commandCapability('session-answer') === 'unsupported') {
        // Gate execution on `commandCapability()`, the function `capabilities()`
        // also uses. It requires the adapter to declare `session-answer` and to
        // provide both `answerQuestion` and `pendingQuestions`, so disclosure
        // and execution never disagree (issue #139).
        fail(503, 'Transport adapter cannot answer questions');
      }
      const questionId = typeof params.questionId === 'string' ? params.questionId.trim() : '';
      const optionId = typeof params.optionId === 'string' ? params.optionId.trim() : '';
      if (questionId === '' || optionId === '') fail(400, 'Invalid question answer');
      try {
        return adapter.answerQuestion(questionId, optionId);
      } catch (error) {
        if (error instanceof TransportError && error.code === 'unknown-question') fail(404, 'Question not found');
        if (error instanceof TransportError && error.code === 'invalid-option') fail(400, 'Invalid question option');
        if (error instanceof TransportError) fail(409, 'Question is no longer pending');
        throw error;
      }
    }
    fail(400, 'Invalid command type');
  }

  /**
   * Admit one command. Order matters: origin and authentication first, then
   * the enabled-type gate, then the idempotency check, then the command
   * itself. A replayed command id returns the first receipt with
   * duplicate: true and has no second effect — including a replay that
   * arrives while the first attempt is still running.
   */
  async function execute({ headers, host, commandId, type, params = {} } = {}) {
    if (!configured) fail(503, 'Transport commands unavailable');
    checkExactOrigin(headers ?? {}, host);
    if (!tokenMatches(headers?.authorization, token)) fail(401, 'Unauthorized');
    const id = assertCommandId(commandId);
    const commandType = assertCommandType(type);
    if (!enabled.has(commandType)) fail(403, 'Command type is disabled');

    // This lookup happens before the first await, so two calls in the same
    // turn cannot both miss it: the second joins the first's task instead of
    // running the command again.
    const running = inflight.get(id);
    if (running) {
      const receipt = await running;
      if (receipt.type !== commandType) fail(409, 'Command id already used for a different type');
      return { ...receipt, duplicate: true };
    }

    const task = (async () => {
      const existing = await withStateLock(() => loadState().receipts[id] ?? null);
      if (existing) {
        if (existing.type !== commandType) fail(409, 'Command id already used for a different type');
        return { ...applySettledCancel(existing), duplicate: true };
      }

      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        fail(400, 'Invalid command params');
      }
      let outcome;
      try {
        outcome = await runCommand(commandType, params, id);
      } catch (error) {
        if (error instanceof TransportHostError) throw error;
        fail(502, 'Transport command failed');
      }
      const at = clockIso();
      const receipt = receiptFor(id, commandType, outcome, at);
      // Only allowlisted outcome fields are recorded; a prompt result carries
      // its stopReason and nothing else, so no content crosses into the ledger.
      // The ledger is re-read under the lock, so a receipt another command
      // recorded while this one ran survives this save.
      return withStateLock(() => {
        const state = loadState();
        const already = state.receipts[id];
        if (already) {
          if (already.type !== commandType) fail(409, 'Command id already used for a different type');
          return { ...applySettledCancel(already), duplicate: true };
        }
        const resolved = settledCancels.get(id);
        if (resolved) {
          receipt.outcome = { ...resolved };
        }
        state.receipts[id] = { ...receipt };
        saveState(state);
        if (resolved) settledCancels.delete(id);
        return receipt;
      });
    })();

    inflight.set(id, task);
    const settled = () => { inflight.delete(id); };
    task.then(settled, settled);
    return task;
  }

  function applySettledCancel(receipt) {
    if (!receipt || receipt.type !== 'session-cancel') return receipt;
    const settled = settledCancels.get(receipt.command_id);
    return settled ? { ...receipt, outcome: { ...settled } } : receipt;
  }

  function getReceipt(commandId) {
    if (!configured) fail(503, 'Transport commands unavailable');
    const id = assertCommandId(commandId);
    const receipt = loadState().receipts[id];
    return receipt ? applySettledCancel(receipt) : null;
  }

  function listReceipts() {
    if (!configured) return { source: 'unavailable', receipts: [] };
    const receipts = Object.values(loadState().receipts)
      .map(applySettledCancel)
      .sort((a, b) => String(a.recorded_at).localeCompare(String(b.recorded_at)));
    return { source: 'available', receipts };
  }

  // Pending questions are transient adapter state, not receipt state. The
  // read surface is explicitly unavailable when no adapter is configured; an
  // empty list from a live adapter means the adapter knows of no question.
  function listQuestions({ maxBytes = MAX_QUESTION_RESPONSE_BYTES } = {}) {
    if (!adapter || typeof adapter.pendingQuestions !== 'function') {
      return { source: 'unavailable', questions: [], dropped: 0, incomplete_reasons: [] };
    }
    const pending = adapter.pendingQuestions().map((question) => {
      const projected = {
        id: question.id,
        kind: 'permission',
        observed_at: question.observedAt,
        options: question.options.map((option) => ({
          option_id: option.optionId,
          ...(typeof option.name === 'string' ? { name: option.name } : {}),
          kind: option.kind,
        })),
      };
      if (typeof question.sessionId === 'string') projected.session_id = question.sessionId;
      if (typeof question.toolCallId === 'string') projected.tool_call_id = question.toolCallId;
      return projected;
    });
    // The budget is on the body that leaves the host, so it is measured on the
    // serialized envelope: `source`, the array's own brackets, and `dropped` --
    // which depends on how many questions fit -- all count. A page is therefore
    // measured as it would be written, not summed from its parts.
    const page = (count) => {
      const dropped = pending.length - count;
      return {
        source: 'available',
        questions: pending.slice(0, count),
        dropped,
        incomplete_reasons: dropped > 0 ? [QUESTION_RESPONSE_DROP_REASON] : [],
      };
    };
    // A page that returns nothing tells the caller nothing: it cannot be told
    // apart from "all clear". So one question is always returned whole, even
    // when that single question is wider than the whole budget, and every
    // question that stayed behind is counted rather than hidden.
    let count = 0;
    while (count < pending.length) {
      if (Buffer.byteLength(JSON.stringify(page(count + 1))) > maxBytes) {
        if (count === 0) count = 1;
        break;
      }
      count += 1;
    }
    return page(count);
  }

  // Three states, one meaning each (#84's contract, applied to every command
  // type for #86):
  //
  //   unsupported           there is no peer this host could ever run the
  //                         command through, so retrying cannot help; the
  //                         operator has to name a harness
  //   available-but-disabled  the peer exists and the operator has not enabled
  //                         this command type
  //   available             the peer exists and the command type is enabled
  //
  // A 503 alone could not tell the first state from a transient fault, which is
  // what issue #86 reports: an operator who enabled a command type saw a 503
  // that read like "try again" instead of "nothing is behind this route".
  function commandCapability(type) {
    if (!configured || !adapter) return 'unsupported';
    // Answering needs more than a peer: the adapter has to carry the answer
    // surface, and it has to say so (issue #100). All three halves have to hold
    // together — the adapter's own declaration, the method that answers, and
    // the method that produces a question id to answer. A declaration that is
    // absent or `false` is not a claim, so duck-typing a function beside a
    // silent adapter cannot produce `available`. Without all three the command
    // is as unreachable as it is with no peer, which is why
    // `commands['session-answer']` and `answer` agree rather than the one
    // payload contradicting itself.
    if (type === 'session-answer') {
      if (adapter?.capabilities?.methods?.['session-answer'] !== true) return 'unsupported';
      if (typeof adapter.answerQuestion !== 'function') return 'unsupported';
      if (typeof adapter.pendingQuestions !== 'function') return 'unsupported';
    }
    if (type === 'session-start') {
      if (typeof adapter.request !== 'function' || adapter?.capabilities?.methods?.['session-new'] !== true) {
        return 'unsupported';
      }
    }
    if (type === 'session-resume') {
      if (typeof adapter.request !== 'function' || adapter?.capabilities?.methods?.['session-load'] !== true) {
        return 'unsupported';
      }
    }
    if (type === 'session-cancel') {
      if (typeof adapter.send !== 'function') return 'unsupported';
    }
    return enabled.has(type) ? 'available' : 'available-but-disabled';
  }

  return {
    configured,
    // `capabilities()` answers "can this host act"; `listQuestions()` and
    // `listReceipts()` answer "was this read available". An unconfigured host
    // is therefore `unsupported` here and `source: 'unavailable'` there —
    // different questions, deliberately different words. Neither is what an
    // HTTP caller sees: the dashboard refuses an unconfigured host with 503
    // before any of this runs (README, "Two layers, two vocabularies").
    capabilities: () => {
      const commands = {};
      for (const type of COMMAND_TYPES) commands[type] = commandCapability(type);
      return {
        start: commands['session-start'],
        resume: commands['session-resume'],
        interrupt: commands['session-cancel'],
        // The policy layer is this host's own: it exists whenever the host is
        // configured, because a refusal is what it can always honour.
        policy: configured ? 'available' : 'unsupported',
        // Kept for #84's contract; derived from the same rule as
        // `commands['session-answer']` so the two cannot disagree.
        answer: commands['session-answer'],
        // Receiving permission requests is a separate fact from answering them:
        // the adapter must declare that its transport carries agent-initiated
        // requests. An adapter can be answer-capable without that declaration.
        permissionRequests: !configured
          || adapter?.capabilities?.methods?.['session-request-permission'] !== true
          ? 'unsupported' : 'available',
        // Every command type's own state, so the read names *unreachable, no
        // peer* next to *enabled but answerless* instead of leaving both to a
        // 503 that they happen to share.
        commands,
      };
    },
    enabledCommands: [...enabled].sort(),
    execute,
    getReceipt,
    listReceipts,
    listQuestions,
    // Receipt ids share the command-id charset so a caller can validate one.
    isReceiptId: (value) => typeof value === 'string' && RECEIPT_ID_PATTERN.test(value),
  };
}

// The host's HTTP surface: one write route and one read route, mounted by the
// dashboard server behind its loopback Host check.
export const TRANSPORT_COMMANDS_PATH = '/api/transport/commands';
export const TRANSPORT_QUESTIONS_PATH = '/api/transport/questions';

export function matchTransportWrite(url) {
  if (url.pathname === TRANSPORT_COMMANDS_PATH) return { kind: 'execute' };
  return null;
}

export function matchTransportRead(url) {
  if (url.pathname === TRANSPORT_COMMANDS_PATH) return { kind: 'list' };
  if (url.pathname === TRANSPORT_QUESTIONS_PATH) return { kind: 'questions' };
  if (url.pathname === '/api/transport/capabilities') return { kind: 'capabilities' };
  const match = /^\/api\/transport\/commands\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(url.pathname);
  if (match) return { kind: 'get', commandId: match[1] };
  return null;
}
