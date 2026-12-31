// Read-only transcript of one authorized harness session (focus view).
//
// Two host-supplied inputs, both read-only:
//   mapping(sessionId) -> key | null   the authorized session mapping. null
//                                      means no authorization for that id.
//   source.read({ key, limit }) -> { key, observedAt, entries, truncated?,
//                                    complete? }
// The source never sees the public session id, only the key the mapping
// granted. An answer for a different key, or a mapping that changed while
// the read ran, is dropped: a worker that moved to a new session never shows
// the old transcript under the new id.
//
// States: ok, empty (source available, fresh, complete), stale, truncated
// (with a reason), unavailable, not-available. Only ok and empty may be shown
// as a trusted transcript; empty is never claimed for anything else.

export const TRANSCRIPT_DEFAULT_LIMIT = 50;
export const TRANSCRIPT_MAX_LIMIT = 200;
export const TRANSCRIPT_ENTRY_CHARS = 4000;
const DEFAULT_STALE_SECONDS = 900;
const FUTURE_SKEW_MS = 60_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const ROLES = new Set(['user', 'assistant', 'tool', 'system']);
const TRUNCATION_REASONS = new Set(['older-entries-omitted', 'source-window', 'entry-text-capped', 'source-incomplete']);
const REDACTED = '[redacted]';

// Credentials and host-local paths never leave the adapter.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|AKIA|ASIA|AIza)[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\b(?:Set-)?Cookie\s*:[^\r\n]+/gi,
  /(["']?)\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|credential|authorization)[A-Za-z0-9_.-]*)\1\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi,
];
const PATH_PATTERNS = [
  /\b[A-Za-z]:\\(?:[^\s\\"'<>|]+\\?)+/g,
  /(?:^|(?<=[\s("'=:]))~(?:\/[^\s"')<>]*)?/g,
  /(?:^|(?<=[\s("'=:`]))\/(?:Users|home|root|var|private|tmp|etc|opt|usr|mnt|srv|Volumes|workspace|workspaces)(?:\/[^\s"')<>`]*)?/g,
];

export function redactTranscriptText(text) {
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, quote, name) => {
      if (typeof quote !== 'string' || typeof name !== 'string') return REDACTED;
      return quote ? `${quote}${name}${quote}:${quote}${REDACTED}${quote}` : `${name}=${REDACTED}`;
    });
  }
  for (const pattern of PATH_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

export function parseTranscriptLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return TRANSCRIPT_DEFAULT_LIMIT;
  if (!/^[0-9]{1,4}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= TRANSCRIPT_MAX_LIMIT ? value : null;
}

export function validTranscriptSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

function shell(sessionId, state, extra = {}) {
  return {
    source: state === 'unavailable' ? 'unavailable' : state === 'not-available' ? 'not-available' : 'available',
    state, session_id: sessionId, observed_at: null, entries: [],
    truncated: false, truncated_reason: null, incomplete_reasons: [], ...extra,
  };
}

export function transcriptHttpStatus(result) {
  return result.state === 'unavailable' ? 503 : result.state === 'not-available' ? 404 : 200;
}

export function cleanEntry(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.text !== 'string') return null;
  let text = redactTranscriptText(entry.text);
  let capped = false;
  if (text.length > TRANSCRIPT_ENTRY_CHARS) { text = text.slice(0, TRANSCRIPT_ENTRY_CHARS); capped = true; }
  const ms = typeof entry.ts === 'string' ? Date.parse(entry.ts) : NaN;
  return {
    entry: {
      ts: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
      role: ROLES.has(entry.role) ? entry.role : 'other',
      text,
    },
    capped,
  };
}

export async function readTranscript({
  transcriptSource, mapping, sessionId, limit = TRANSCRIPT_DEFAULT_LIMIT, now, staleAfterSeconds,
} = {}) {
  if (!validTranscriptSessionId(sessionId)) return shell(null, 'not-available', { incomplete_reasons: ['invalid-session-id'] });
  if (!transcriptSource || typeof transcriptSource.read !== 'function') {
    return shell(sessionId, 'unavailable', { incomplete_reasons: ['source-unavailable'] });
  }
  // A missing or failing mapping source fails closed: nothing is read.
  if (typeof mapping !== 'function') return shell(sessionId, 'unavailable', { incomplete_reasons: ['mapping-unavailable'] });
  const resolve = async () => {
    const key = await mapping(sessionId);
    if (key === null || key === undefined) return null;
    if (typeof key !== 'string' || key === '') throw new TypeError('bad mapping');
    return key;
  };
  let key;
  try { key = await resolve(); } catch { return shell(sessionId, 'unavailable', { incomplete_reasons: ['mapping-unavailable'] }); }
  if (key === null) return shell(sessionId, 'not-available', { incomplete_reasons: ['no-authorized-mapping'] });

  let answer;
  try { answer = await transcriptSource.read({ key, limit }); } catch { answer = undefined; }
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.entries)) {
    return shell(sessionId, 'unavailable', { incomplete_reasons: ['source-unavailable'] });
  }
  // The answer must be for the key granted, and the grant must still stand.
  let again;
  try { again = await resolve(); } catch { again = undefined; }
  if (answer.key !== key || again !== key) {
    return shell(sessionId, 'unavailable', { incomplete_reasons: ['session-changed'] });
  }

  const cleaned = [];
  let capped = false;
  for (const raw of answer.entries) {
    const item = cleanEntry(raw);
    if (!item) continue;
    cleaned.push(item.entry);
    capped ||= item.capped;
  }
  const invalid = answer.entries.length - cleaned.length;
  const tail = cleaned.slice(-limit);

  const observedMs = typeof answer.observedAt === 'string' ? Date.parse(answer.observedAt) : NaN;
  const current = nowMs(now);
  const staleMs = (Number.isSafeInteger(staleAfterSeconds) && staleAfterSeconds > 0 ? staleAfterSeconds : DEFAULT_STALE_SECONDS) * 1000;
  const reasons = [];
  if (!Number.isFinite(observedMs) || observedMs > current + FUTURE_SKEW_MS) reasons.push('observation-time-unknown');
  else if (current - observedMs > staleMs) reasons.push('stale');
  if (invalid > 0) reasons.push('entries-withheld');

  let truncatedReason = null;
  if (typeof answer.truncated === 'string' && TRUNCATION_REASONS.has(answer.truncated)) truncatedReason = answer.truncated;
  else if (answer.truncated === true) truncatedReason = 'source-window';
  else if (answer.complete === false) truncatedReason = 'source-incomplete';
  if (!truncatedReason && cleaned.length > tail.length) truncatedReason = 'older-entries-omitted';
  if (!truncatedReason && capped) truncatedReason = 'entry-text-capped';

  const base = {
    session_id: sessionId,
    observed_at: Number.isFinite(observedMs) ? new Date(observedMs).toISOString() : null,
    entries: tail,
    truncated: truncatedReason !== null,
    truncated_reason: truncatedReason,
  };
  if (reasons.includes('observation-time-unknown') || reasons.includes('stale')) {
    return shell(sessionId, 'stale', { ...base, incomplete_reasons: reasons });
  }
  if (truncatedReason || invalid > 0) {
    return shell(sessionId, 'truncated', {
      ...base, truncated: true, truncated_reason: truncatedReason ?? 'entries-withheld', incomplete_reasons: reasons,
    });
  }
  return shell(sessionId, tail.length ? 'ok' : 'empty', base);
}
