import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Reliable activity indication and delayed-response alerts for one messaging
// channel (garden-hub#32). This module is coordination logic only: it talks
// to injected indicator/alert sinks and never to a live endpoint. An
// indicator refresh or an acceptance acknowledgement is never treated as
// proof that a request ran or that a reply was delivered; a request stops
// only on bound terminal evidence for its exact requestId, and losing
// tracking marks the outcome unconfirmed without replaying anything.

const STATE_FILE = 'activity-indicator.json';
const STATE_VERSION = 1;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

// Concise, content-free, uncertainty-honest. It carries no original message
// text (this module never receives message bodies) and recommends no command.
const ALERT_TEXT =
  'Still no confirmed response for your last message (status unconfirmed after 10 minutes). ' +
  'This notice does not confirm whether processing is running.';

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readStoredRequests(path) {
  if (!existsSync(path)) return null;
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    if (!stored || stored.version !== STATE_VERSION || !Array.isArray(stored.requests)) return null;
    return stored.requests;
  } catch {
    return null;
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

export function createActivityTracker({
  sendIndicator,
  sendAlert,
  now = () => Date.now(),
  scheduler,
  supervisionAvailable = () => true,
  stateRoot,
  onDiagnostic = (event) => console.warn(JSON.stringify(event)),
  refreshMs = 4_000,
  alertAfterMs = 600_000,
} = {}) {
  if (typeof sendIndicator !== 'function') throw new TypeError('sendIndicator is required');
  if (typeof sendAlert !== 'function') throw new TypeError('sendAlert is required');
  if (typeof supervisionAvailable !== 'function') throw new TypeError('supervisionAvailable must be a function');
  if (!(typeof refreshMs === 'number' && refreshMs > 0)) throw new TypeError('refreshMs must be a positive number');
  if (!(typeof alertAfterMs === 'number' && alertAfterMs > 0)) throw new TypeError('alertAfterMs must be a positive number');

  const sched = scheduler ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
  if (typeof sched.setTimeout !== 'function' || typeof sched.clearTimeout !== 'function') {
    throw new TypeError('scheduler must provide setTimeout and clearTimeout');
  }

  const statePath = stateRoot ? join(stateRoot, STATE_FILE) : null;
  const records = new Map(); // requestId -> internal record (record plus timer handles)
  const validByChat = new Map(); // chatId -> Set<requestId> still validly tracked
  let disposed = false;

  function snapshot(record) {
    return {
      requestId: record.requestId,
      chatId: record.chatId,
      acceptedAt: record.acceptedAt,
      status: record.status,
      tracking: record.tracking,
      alert: record.alert,
    };
  }

  function persist() {
    if (!statePath) return;
    ensureDir(stateRoot);
    writeJsonAtomically(statePath, {
      version: STATE_VERSION,
      requests: [...records.values()].map(snapshot),
    });
  }

  function diagnose(event) {
    try {
      onDiagnostic(event);
    } catch { /* The adapter may use another diagnostics sink. */ }
  }

  // In-memory state is authoritative for a live process; a failed write must
  // never undo a transition, skip the timers that make the record visible, or
  // escape into the acceptance path. What was actually written is reported as
  // a bounded diagnostic instead, so the outcome is never claimed durable.
  function persistOrDiagnose(event, record) {
    try {
      persist();
      return true;
    } catch (error) {
      diagnose({
        event,
        requestId: record?.requestId ?? null,
        chatId: record?.chatId ?? null,
        persistence: 'write-failed',
        error: errorText(error),
      });
      return false;
    }
  }

  function addValid(record) {
    let set = validByChat.get(record.chatId);
    if (!set) {
      set = new Set();
      validByChat.set(record.chatId, set);
    }
    set.add(record.requestId);
  }

  function removeValid(record) {
    const set = validByChat.get(record.chatId);
    if (!set) return;
    set.delete(record.requestId);
    if (set.size === 0) validByChat.delete(record.chatId);
  }

  function schedule(fn, ms) {
    const handle = sched.setTimeout(fn, ms);
    // A pending indicator must never, by itself, keep a process alive.
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function cancelRefresh(record) {
    if (record.refreshTimer !== null && record.refreshTimer !== undefined) {
      sched.clearTimeout(record.refreshTimer);
      record.refreshTimer = null;
    }
  }

  function cancelAlertTimer(record) {
    if (record.alertTimer !== null && record.alertTimer !== undefined) {
      sched.clearTimeout(record.alertTimer);
      record.alertTimer = null;
    }
  }

  // Continued emission cannot be established after a transport failure, so
  // refreshing stops for this request and the outcome becomes unconfirmed.
  // The single delayed alert is still considered at its deadline, because
  // the record itself remains safely known.
  function failIndicator(record, error) {
    if (TERMINAL_STATUSES.has(record.status) || record.tracking !== 'valid') return;
    record.tracking = 'lost';
    if (record.status === 'unresolved') record.status = 'unconfirmed';
    cancelRefresh(record);
    removeValid(record);
    persistOrDiagnose('indicator-persist-failed', record);
    diagnose({
      event: 'indicator-failed',
      requestId: record.requestId,
      chatId: record.chatId,
      error: errorText(error),
    });
  }

  function emitIndicator(record) {
    let attempt;
    try {
      attempt = Promise.resolve(sendIndicator(record.chatId, snapshot(record)));
    } catch (error) {
      attempt = Promise.reject(error);
    }
    attempt.catch((error) => {
      if (!disposed) failIndicator(record, error);
    });
  }

  function scheduleRefresh(record) {
    record.refreshTimer = schedule(() => {
      record.refreshTimer = null;
      if (disposed || TERMINAL_STATUSES.has(record.status) || record.tracking !== 'valid') return;
      if (!records.has(record.requestId)) return;
      scheduleRefresh(record);
      emitIndicator(record);
    }, refreshMs);
  }

  function supervised() {
    try {
      return supervisionAvailable() !== false;
    } catch {
      return false;
    }
  }

  // Exactly one alert attempt per request. The latch is persisted before the
  // endpoint is called, so a crash after submission but before recording
  // recovers as may-be-missing — never as sent, never retried.
  async function attemptAlert(record) {
    if (disposed || TERMINAL_STATUSES.has(record.status)) return;
    if (record.alert !== 'none') return;

    if (!supervised()) {
      record.alert = 'skipped-no-supervision';
      if (record.status === 'unresolved') record.status = 'unconfirmed';
      record.tracking = 'lost';
      cancelRefresh(record);
      removeValid(record);
      persistOrDiagnose('alert-skip-persist-failed', record);
      diagnose({ event: 'alert-skipped-no-supervision', requestId: record.requestId, chatId: record.chatId });
      return;
    }

    record.alert = 'submitting';
    // Persist the latch before submitting. If this write fails, sending must
    // not proceed on an unlatched record: without the latch a crash could
    // produce a duplicate after restart.
    try {
      persist();
    } catch (error) {
      record.alert = 'failed';
      diagnose({
        event: 'alert-latch-failed',
        requestId: record.requestId,
        chatId: record.chatId,
        error: errorText(error),
      });
      return;
    }
    diagnose({ event: 'alert-attempt', requestId: record.requestId, chatId: record.chatId });

    let outcome;
    try {
      const result = await sendAlert(record.chatId, ALERT_TEXT);
      // The sink contract: resolving is a confirmed send, rejecting is a
      // failure, and resolving { uncertain: true } is an ambiguous response
      // that must be recorded honestly as may-be-missing.
      outcome = result && typeof result === 'object' && result.uncertain === true
        ? 'may-be-missing'
        : 'sent';
    } catch {
      outcome = 'failed';
    }

    record.alert = outcome;
    persistOrDiagnose('alert-outcome-persist-failed', record);
    diagnose({ event: `alert-${outcome}`, requestId: record.requestId, chatId: record.chatId });
  }

  function scheduleAlert(record) {
    record.alertTimer = schedule(() => {
      record.alertTimer = null;
      void attemptAlert(record);
    }, alertAfterMs);
  }

  // Restart recovery: timers never resume and nothing is replayed. A record
  // left in `submitting` may have its alert already sent by the endpoint, so
  // it recovers as may-be-missing — explicitly not as sent.
  function loadPersisted() {
    if (!statePath) return;
    const stored = readStoredRequests(statePath);
    if (!stored) return;
    let recovered = false;
    for (const entry of stored) {
      if (!entry || typeof entry.requestId !== 'string' || typeof entry.chatId !== 'string') continue;
      const record = {
        requestId: entry.requestId,
        chatId: entry.chatId,
        acceptedAt: typeof entry.acceptedAt === 'number' ? entry.acceptedAt : 0,
        status: typeof entry.status === 'string' ? entry.status : 'unconfirmed',
        tracking: typeof entry.tracking === 'string' ? entry.tracking : 'lost',
        alert: typeof entry.alert === 'string' ? entry.alert : 'none',
        refreshTimer: null,
        alertTimer: null,
      };
      if (record.alert === 'submitting') {
        record.alert = 'may-be-missing';
        recovered = true;
      }
      if (TERMINAL_STATUSES.has(record.status)) {
        record.tracking = 'ended';
      } else {
        if (record.status === 'unresolved') record.status = 'unconfirmed';
        record.tracking = 'lost';
      }
      records.set(record.requestId, record);
    }
    if (recovered && records.size > 0) persistOrDiagnose('recovery-persist-failed');
  }

  loadPersisted();

  function track(requestId, chatId) {
    if (typeof requestId !== 'string' || !requestId.trim()) throw new TypeError('requestId is required');
    if (typeof chatId !== 'string' || !chatId.trim()) throw new TypeError('chatId is required');
    if (disposed) return null;
    const existing = records.get(requestId);
    if (existing) return snapshot(existing);

    const record = {
      requestId,
      chatId,
      acceptedAt: now(),
      status: 'unresolved',
      tracking: 'valid',
      alert: 'none',
      refreshTimer: null,
      alertTimer: null,
    };
    records.set(requestId, record);
    addValid(record);
    persistOrDiagnose('track-persist-failed', record);
    emitIndicator(record);
    scheduleRefresh(record);
    scheduleAlert(record);
    return snapshot(record);
  }

  // Bound terminal evidence only. Unknown ids, already-terminal records and
  // invalid outcomes change nothing — in particular they can never stop or
  // complete a different request in the same chat.
  function confirm(requestId, outcome) {
    if (disposed) return false;
    const record = records.get(requestId);
    if (!record) {
      diagnose({ event: 'foreign-terminal-ignored', requestId: typeof requestId === 'string' ? requestId : null });
      return false;
    }
    if (!TERMINAL_STATUSES.has(outcome)) {
      diagnose({ event: 'invalid-terminal-ignored', requestId: record.requestId, chatId: record.chatId });
      return false;
    }
    if (TERMINAL_STATUSES.has(record.status)) return false;
    record.status = outcome;
    record.tracking = 'ended';
    cancelRefresh(record);
    cancelAlertTimer(record);
    removeValid(record);
    persistOrDiagnose('terminal-persist-failed', record);
    diagnose({ event: 'terminal-confirmed', requestId: record.requestId, chatId: record.chatId, outcome });
    return true;
  }

  // Ownership/supervision binding lost. Refreshing stops for this request
  // only; the outcome stays unconfirmed and is never upgraded without bound
  // evidence. The delayed-alert timer is kept: at ten minutes an alert is
  // attempted only if supervision is available then (see attemptAlert).
  function loseTracking(requestId) {
    if (disposed) return false;
    const record = records.get(requestId);
    if (!record || TERMINAL_STATUSES.has(record.status) || record.tracking !== 'valid') return false;
    record.tracking = 'lost';
    record.status = 'unconfirmed';
    cancelRefresh(record);
    removeValid(record);
    persistOrDiagnose('tracking-lost-persist-failed', record);
    diagnose({ event: 'tracking-lost', requestId: record.requestId, chatId: record.chatId });
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const record of records.values()) {
      cancelRefresh(record);
      cancelAlertTimer(record);
    }
    validByChat.clear();
  }

  function request(requestId) {
    const record = records.get(requestId);
    return record ? snapshot(record) : null;
  }

  function pending() {
    return [...records.values()]
      .filter((record) => !TERMINAL_STATUSES.has(record.status))
      .map(snapshot);
  }

  function chats() {
    const result = {};
    for (const [chatId, set] of validByChat) result[chatId] = [...set];
    return result;
  }

  return { track, confirm, loseTracking, dispose, request, pending, chats };
}
