// ghub-sessions - read-only session list for the dashboard (slice 1).
//
// One existing read source (the append-only JSONL event log) sits behind a
// neutral adapter interface, so a harness-backed source can be added later
// without changing the projection or the HTTP route. This module observes
// sessions; it never starts, stops, answers or resumes one.
//
// Every state carries its provenance: which source reported it, when that was
// observed, and whether the observation is complete. A missing or stale
// source, or a record without a session identifier, yields unknown or an
// incomplete list. It never becomes `done`, and it never becomes a trusted
// empty list.
//
// No prompt, transcript, payload, personal path or credential crosses this
// boundary. The projection copies only the allowlisted fields below, hashes
// the source's own session identifier and neutralises unknown labels.

import { createHash } from 'node:crypto';
import { readEvents } from './ghub-log.mjs';

export const SESSION_STATES = ['working', 'waiting', 'done', 'stopped', 'unknown'];
export const NEUTRAL_HARNESS = 'Other harness';

const SOURCE_ID = 'event-log';
const MAX_SESSIONS = 200;
const DEFAULT_STALE_SECONDS = 900;
// A record stamped further ahead than this is not an observation of the past.
const FUTURE_SKEW_MS = 60_000;
const HARNESS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Event-log record type -> state. Only a record that states an outcome may
// report it; an unrecognised type contributes no state of its own.
const REPORTED_STATES = new Map([
  ['SESSION_STARTED', 'working'],
  ['HEARTBEAT', 'working'],
  ['TASK_CLAIMED', 'working'],
  ['TASK_COMPLETED', 'working'],
  ['BLOCKER_REPORTED', 'waiting'],
  ['SESSION_ENDED', 'done'],
]);
// Types that describe a session without changing its state.
const NEUTRAL_TYPES = new Set(['INSIGHT_PROPOSED', 'HANDOFF_WRITTEN']);

/**
 * The stable, namespaced session identifier. The source's own identifier is
 * hashed so that it cannot cross the boundary, and the digest keeps the same
 * session on the same ID across reads.
 */
export function sessionIdFor(source, sessionId) {
  return `${source}:${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)}`;
}

/**
 * A neutral session source. `read()` resolves to the records this source can
 * see plus the time it looked; a rejection means the source is disconnected.
 * The event log is one implementation of this interface, not the interface.
 */
export function createEventLogSessionSource({ dir, read = readEvents } = {}) {
  return {
    id: SOURCE_ID,
    read() {
      return { observedAt: new Date().toISOString(), records: read(dir) };
    },
  };
}

function recordInstant(record) {
  const parsed = typeof record?.ts === 'string' ? Date.parse(record.ts) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOrNull(instant) {
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

// The injected clock may be a Date, a number of milliseconds or a function.
function clockMillis(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * Order records for one session so that an out-of-order write cannot regress
 * the state: earlier instants first, and equal instants by their stable event
 * id. Records without a usable instant cannot be placed and are dropped.
 */
function orderedByTime(records) {
  return records
    .map((record) => ({ record, at: recordInstant(record) }))
    .filter((entry) => entry.at !== null)
    .sort((a, b) => (a.at === b.at
      ? String(a.record.event_id).localeCompare(String(b.record.event_id))
      : a.at - b.at));
}

// Reduce one session's records to a single state. `observedAt` is the instant
// of the last record that could be applied.
function reduceSession(records, nowMs) {
  let state = 'unknown';
  let kind = 'observed';
  let observedAt = null;
  for (const { record, at } of orderedByTime(records)) {
    if (at > nowMs + FUTURE_SKEW_MS) continue;
    if (REPORTED_STATES.has(record.type)) {
      state = REPORTED_STATES.get(record.type);
      kind = 'reported';
      observedAt = at;
    } else if (NEUTRAL_TYPES.has(record.type) && (observedAt === null || at > observedAt)) {
      observedAt = at;
    }
  }
  return { state, kind, observedAt };
}

function harnessLabel(value, harnesses) {
  if (typeof value !== 'string' || !HARNESS_PATTERN.test(value)) return NEUTRAL_HARNESS;
  if (!harnesses) return NEUTRAL_HARNESS;
  return harnesses.get(value.toLowerCase()) ?? NEUTRAL_HARNESS;
}

/**
 * Project session records into the list the dashboard reads.
 *
 * `harnesses` is an optional Map of lowercased configured harness names to the
 * label they are displayed as. Without an entry a harness stays neutral.
 */
export function projectSessions({
  adapterId = SOURCE_ID,
  records,
  observedAt,
  now = new Date(),
  staleAfterSeconds = DEFAULT_STALE_SECONDS,
  harnesses = null,
  limit = MAX_SESSIONS,
} = {}) {
  const clock = clockMillis(now);
  const observedMs = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  const reasons = [];

  const bySession = new Map();
  const unidentified = [];
  let unusable = 0;
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object' || recordInstant(record) === null) {
      unusable += 1;
      continue;
    }
    const sessionId = record.instance_id;
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      // A record that cannot name its session cannot be attributed to one, so
      // it is never folded into another session's state.
      unidentified.push(record);
      continue;
    }
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push(record);
  }
  if (unidentified.length > 0) reasons.push('missing-session-id');
  if (unusable > 0) reasons.push('unusable-record');

  const staleAfterMs = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0
    ? staleAfterSeconds * 1000
    : DEFAULT_STALE_SECONDS * 1000;

  const ids = [...bySession.keys()].sort();
  const truncated = ids.length > limit;
  if (truncated) reasons.push('truncated');

  const sessions = ids.slice(0, limit).map((sessionId) => {
    const group = bySession.get(sessionId);
    const { state, kind, observedAt: sessionObservedAt } = reduceSession(group, clock);
    const stale = sessionObservedAt === null || clock - sessionObservedAt > staleAfterMs;
    const latest = orderedByTime(group).at(-1)?.record;
    const reason = sessionObservedAt === null ? 'observation-time-unknown'
      : stale ? 'stale'
        : null;
    return {
      id: sessionIdFor(adapterId, sessionId),
      harness: harnessLabel(latest?.runtime, harnesses),
      // The event log carries no workspace label, so none is invented here.
      workspace: null,
      // A state that could not be confirmed as recent is unknown, never done.
      state: stale ? 'unknown' : state,
      observed_at: isoOrNull(sessionObservedAt),
      stale,
      provenance: {
        source: adapterId,
        kind,
        observed_at: isoOrNull(sessionObservedAt),
        complete: reason === null,
        reason,
      },
    };
  });

  if (unidentified.length > 0) {
    const observed = Math.max(...unidentified.map(recordInstant));
    sessions.push({
      id: null,
      harness: harnessLabel(orderedByTime(unidentified).at(-1)?.record?.runtime, harnesses),
      workspace: null,
      state: 'unknown',
      observed_at: isoOrNull(observed),
      stale: false,
      provenance: {
        source: adapterId,
        kind: 'observed',
        observed_at: isoOrNull(observed),
        complete: false,
        reason: 'missing-session-id',
      },
    });
  }

  // The source as a whole is stale when its newest applicable record is old.
  const instants = (Array.isArray(records) ? records : [])
    .map(recordInstant)
    .filter((instant) => instant !== null && instant <= clock + FUTURE_SKEW_MS);
  const latestInstant = instants.length > 0 ? Math.max(...instants) : null;
  const pageStale = latestInstant === null || clock - latestInstant > staleAfterMs;
  if (pageStale) reasons.push('stale');

  let source = 'available';
  if (!Number.isFinite(observedMs)) {
    source = 'unknown';
    reasons.push('observation-time-unknown');
  } else if (pageStale) {
    source = 'stale';
  }

  const complete = source === 'available' &&
    sessions.length > 0 &&
    sessions.every((session) => session.provenance.complete) &&
    reasons.length === 0;

  return {
    source,
    adapter: adapterId,
    observed_at: isoOrNull(observedMs),
    complete,
    incomplete_reasons: complete ? [] : [...new Set(reasons)],
    sessions,
    unsupported: unsupportedCapabilities(),
  };
}

/**
 * Unavailable is not an empty list: a source that could not be read reports no
 * sessions and no trusted completeness.
 */
export function unavailableSessions(observedAt = new Date().toISOString()) {
  const observedMs = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  return {
    source: 'unavailable',
    adapter: null,
    observed_at: isoOrNull(observedMs),
    complete: false,
    incomplete_reasons: ['source-unavailable'],
    sessions: [],
    unsupported: unsupportedCapabilities(),
  };
}

/**
 * Read the session list through the neutral adapter. A rejection, a malformed
 * answer or a throw inside the projection all report the source unavailable.
 */
export async function readSessions({ sessionSource, now = new Date(), staleAfterSeconds, harnesses } = {}) {
  const observedAt = new Date().toISOString();
  if (!sessionSource || typeof sessionSource.read !== 'function') {
    return unavailableSessions(observedAt);
  }
  let answer;
  try {
    answer = await sessionSource.read();
  } catch {
    return unavailableSessions(observedAt);
  }
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.records)) {
    return unavailableSessions(observedAt);
  }
  try {
    const projected = projectSessions({
      adapterId: typeof sessionSource.id === 'string' ? sessionSource.id : SOURCE_ID,
      records: answer.records,
      observedAt: typeof answer.observedAt === 'string' ? answer.observedAt : observedAt,
      now,
      staleAfterSeconds,
      harnesses,
    });
    return { ...projected, adapter: typeof sessionSource.id === 'string' ? sessionSource.id : SOURCE_ID };
  } catch {
    return unavailableSessions(observedAt);
  }
}

// --- capability disclosure ------------------------------------------------

// Slice 1 is read-only. Every later capability is reported as unsupported
// rather than hidden, and none of these is backed by a route yet.
export function unsupportedCapabilities() {
  return [
    { id: 'answer', label: 'Answer a question or permission prompt' },
    { id: 'interrupt', label: 'Interrupt and resume a session' },
    { id: 'changes', label: 'Changed files and diffs' },
    { id: 'terminal', label: 'Terminal attach' },
  ].map((entry) => ({ ...entry, status: 'unsupported' }));
}
