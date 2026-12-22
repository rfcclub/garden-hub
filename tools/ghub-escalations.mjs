// ghub-escalations - read-only escalation projection for Garden Hub (#171).
//
// Reads escalation panel evidence strictly via read-only { id, read() } adapters.
// Never mutates or deletes escalation records and never touches runtime
// EscalationSystem.list() directly. When evidence is missing, errored, or partial,
// totals stay unknown (null) rather than guessing or pretending the queue is empty.

import { readFile, stat } from 'node:fs/promises';

export const TIMEOUT_MS = 3_000;
export const MAX_ESCALATION_BYTES = 2 * 1024 * 1024;
export const MAX_ESCALATION_ITEMS = 500;

const RESOLVED_OUTCOMES = new Set([
  'resolved',
  'owner-resolved',
  'owner_resolved',
]);

const OWNER_PENDING_OUTCOMES = new Set([
  'owner-pending',
  'owner_pending',
  'pending-owner',
  'pending_owner',
  'awaiting-owner',
  'awaiting_owner',
  'needs-owner',
  'needs_owner',
]);

function pickString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function pickId(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasAnyValue(obj) {
  return Object.values(obj).some((v) => v !== null && v !== undefined && (!Array.isArray(v) || v.length > 0));
}

function clonePlain(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clonePlain(v);
    }
    return out;
  }
  return String(value);
}

export function classifyEscalationOutcome(rawOutcome) {
  let token = rawOutcome;
  if (isPlainObject(rawOutcome)) {
    token = rawOutcome.status ?? rawOutcome.outcome ?? rawOutcome.kind ?? rawOutcome.state ?? null;
  }
  if (typeof token !== 'string') return 'unknown';
  const normalized = token.trim().toLowerCase();
  if (RESOLVED_OUTCOMES.has(normalized)) return 'resolved';
  if (OWNER_PENDING_OUTCOMES.has(normalized)) return 'owner-pending';
  return 'unknown';
}

function normalizeSourceItem(record) {
  const raw = record.source_item ?? record.sourceItem ?? record.item ?? null;
  if (typeof raw === 'string') {
    const s = pickString(raw);
    return s ? { label: s } : null;
  }
  if (isPlainObject(raw)) {
    const out = clonePlain(raw);
    return hasAnyValue(out) ? out : null;
  }
  const fallback = {
    repository: pickString(record.repository ?? record.repo),
    issue: typeof record.issue === 'number' && Number.isInteger(record.issue) ? record.issue : null,
    pull_request: typeof record.pull_request === 'number' && Number.isInteger(record.pull_request) ? record.pull_request : null,
    title: pickString(record.title),
    url: pickString(record.url),
    ref: pickString(record.ref),
    label: pickString(record.label),
  };
  return hasAnyValue(fallback) ? fallback : null;
}

function normalizePanel(record) {
  if (typeof record.panel === 'string') {
    const summary = pickString(record.panel);
    return summary ? { summary } : null;
  }
  if (isPlainObject(record.panel)) {
    const out = clonePlain(record.panel);
    return hasAnyValue(out) ? out : null;
  }
  const fallback = {
    members: Array.isArray(record.members) ? clonePlain(record.members) : null,
    votes: Array.isArray(record.votes) || isPlainObject(record.votes) ? clonePlain(record.votes) : null,
    quorum: record.quorum !== undefined ? clonePlain(record.quorum) : null,
    verdict: pickString(record.verdict),
    summary: pickString(record.panel_summary ?? record.panelSummary),
    decided_at: pickString(record.decided_at ?? record.decidedAt),
  };
  return hasAnyValue(fallback) ? fallback : null;
}

function normalizeContext(record) {
  if (typeof record.context === 'string') {
    const summary = pickString(record.context);
    return summary ? { summary } : null;
  }
  if (isPlainObject(record.context)) {
    const out = clonePlain(record.context);
    return hasAnyValue(out) ? out : null;
  }
  const fallback = {
    question: pickString(record.question),
    reason: pickString(record.reason),
    summary: pickString(record.summary),
    details: pickString(record.details),
    notes: pickString(record.notes),
    options: Array.isArray(record.options) ? clonePlain(record.options) : null,
  };
  return hasAnyValue(fallback) ? fallback : null;
}

export function normalizeEscalationRecord(record, sourceId, clock = () => new Date()) {
  if (!isPlainObject(record)) return { ok: false, reason: 'invalid-record' };
  const rawOutcome = record.outcome ?? record.outcome_status ?? record.outcomeStatus ?? record.resolution ?? null;
  const outcome = classifyEscalationOutcome(rawOutcome);
  const outcomeSummary = pickString(
    record.outcome_summary
      ?? record.outcomeSummary
      ?? (isPlainObject(rawOutcome) ? rawOutcome.summary ?? rawOutcome.reason : null)
      ?? record.resolution_summary,
  );
  return {
    ok: true,
    item: {
      id: pickId(record.id ?? record.escalation_id ?? record.escalationId),
      source: sourceId,
      source_item: normalizeSourceItem(record),
      outcome,
      outcome_raw: rawOutcome === null || rawOutcome === undefined ? null : clonePlain(rawOutcome),
      outcome_summary: outcomeSummary,
      panel: normalizePanel(record),
      context: normalizeContext(record),
      created_at: pickString(record.created_at ?? record.createdAt),
      updated_at: pickString(record.updated_at ?? record.updatedAt),
      observed_at: pickString(record.observed_at ?? record.observedAt) ?? clock().toISOString(),
    },
  };
}

function errorReason(error) {
  if (!error) return 'source-error';
  if (typeof error === 'string') return error;
  if (typeof error.code === 'string' && error.code) return error.code;
  if (typeof error.message === 'string' && error.message) return error.message;
  return 'source-error';
}

function dedup(values) {
  return [...new Set(values)];
}

export function createEscalationFileSource({
  id = 'escalation-file',
  path,
  maxBytes = MAX_ESCALATION_BYTES,
} = {}) {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new TypeError('createEscalationFileSource requires a file path');
  }
  return {
    id,
    async read() {
      const info = await stat(path);
      if (info.size > maxBytes) {
        return { available: false, reason: 'file-too-large' };
      }
      const raw = await readFile(path, 'utf8');
      if (raw.trim() === '') return { items: [], complete: true };
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return { items: parsed, complete: true };
        if (isPlainObject(parsed)) {
          if (parsed.available === false || parsed.error) {
            return {
              available: false,
              reason: pickString(parsed.reason ?? parsed.error) ?? 'source-unavailable',
            };
          }
          const list = Array.isArray(parsed.items)
            ? parsed.items
            : (Array.isArray(parsed.escalations) ? parsed.escalations : null);
          if (!list) return { available: false, reason: 'invalid-payload' };
          return {
            items: list,
            complete: parsed.complete !== false && parsed.truncated !== true,
            truncated: parsed.truncated === true,
            reason: pickString(parsed.reason),
            incomplete_reasons: Array.isArray(parsed.incomplete_reasons) ? parsed.incomplete_reasons : [],
          };
        }
        return { available: false, reason: 'invalid-payload' };
      } catch {
        const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const items = [];
        let invalidLines = 0;
        for (const line of lines) {
          try {
            items.push(JSON.parse(line));
          } catch {
            invalidLines += 1;
          }
        }
        if (items.length === 0) return { available: false, reason: 'invalid-json' };
        return {
          items,
          complete: invalidLines === 0,
          incomplete_reasons: invalidLines > 0 ? ['invalid-json-line'] : [],
        };
      }
    },
  };
}

export function createEscalationHttpSource({
  id = 'escalation-http',
  url,
  headers = {},
  fetchFn = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
  maxBytes = MAX_ESCALATION_BYTES,
} = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new TypeError('createEscalationHttpSource requires a valid URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new TypeError('createEscalationHttpSource only supports http or https URLs');
  }
  return {
    id,
    async read() {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(parsedUrl.toString(), {
          method: 'GET',
          headers: { accept: 'application/json', ...headers },
          signal: controller.signal,
        });
        if (!res.ok) return { available: false, reason: `http-${res.status}` };
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
          return { available: false, reason: 'payload-too-large' };
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { available: false, reason: 'invalid-json' };
        }
        if (Array.isArray(parsed)) return { items: parsed, complete: true };
        if (!isPlainObject(parsed)) return { available: false, reason: 'invalid-payload' };
        if (parsed.available === false || parsed.error) {
          return {
            available: false,
            reason: pickString(parsed.reason ?? parsed.error) ?? 'source-unavailable',
          };
        }
        const list = Array.isArray(parsed.items)
          ? parsed.items
          : (Array.isArray(parsed.escalations) ? parsed.escalations : null);
        if (!list) return { available: false, reason: 'invalid-payload' };
        return {
          items: list,
          complete: parsed.complete !== false && parsed.truncated !== true,
          truncated: parsed.truncated === true,
          reason: pickString(parsed.reason),
          incomplete_reasons: Array.isArray(parsed.incomplete_reasons) ? parsed.incomplete_reasons : [],
        };
      } catch (error) {
        return { available: false, reason: error?.name === 'AbortError' ? 'timeout' : errorReason(error) };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function compareItemsDesc(a, b) {
  const ta = Date.parse(a.updated_at || a.created_at || '');
  const tb = Date.parse(b.updated_at || b.created_at || '');
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1;
  if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

export async function readEscalations({
  sources = [],
  now,
  limit = MAX_ESCALATION_ITEMS,
} = {}) {
  const clock = typeof now === 'function' ? now : () => new Date();
  const observed_at = clock().toISOString();
  const activeSources = Array.isArray(sources)
    ? sources.filter((source) => source && typeof source.read === 'function')
    : [];

  if (activeSources.length === 0) {
    return {
      available: false,
      complete: false,
      incomplete_reasons: ['no-source-configured'],
      unavailable: [],
      sources: [],
      items: [],
      resolved: null,
      ownerPending: null,
      unclassified: null,
      observed_at,
    };
  }

  const settled = await Promise.allSettled(
    activeSources.map(async (source, idx) => {
      const id = pickString(source.id) ?? `source-${idx}`;
      const payload = await source.read();
      return { id, payload };
    }),
  );

  const items = [];
  const unavailable = [];
  const incompleteReasons = [];
  const succeededSources = [];
  let anySucceeded = false;
  let allComplete = true;

  for (let i = 0; i < settled.length; i += 1) {
    const fallbackId = pickString(activeSources[i].id) ?? `source-${i}`;
    const entry = settled[i];
    if (entry.status === 'rejected') {
      allComplete = false;
      unavailable.push({ source: fallbackId, reason: errorReason(entry.reason) });
      incompleteReasons.push(`source-unavailable:${fallbackId}`);
      continue;
    }

    const { id, payload } = entry.value;
    if (payload == null || (isPlainObject(payload) && (payload.available === false || payload.error))) {
      allComplete = false;
      const reason = isPlainObject(payload)
        ? (pickString(payload.reason ?? payload.error) ?? 'source-unavailable')
        : 'empty-response';
      unavailable.push({ source: id, reason });
      incompleteReasons.push(`source-unavailable:${id}`);
      continue;
    }

    const rawItems = Array.isArray(payload)
      ? payload
      : (isPlainObject(payload) && Array.isArray(payload.items)
        ? payload.items
        : (isPlainObject(payload) && Array.isArray(payload.escalations) ? payload.escalations : null));

    if (!rawItems) {
      allComplete = false;
      unavailable.push({ source: id, reason: 'invalid-payload' });
      incompleteReasons.push(`source-unavailable:${id}`);
      continue;
    }

    anySucceeded = true;
    succeededSources.push(id);

    if (isPlainObject(payload)) {
      if (payload.complete === false || payload.truncated === true) {
        allComplete = false;
        incompleteReasons.push(
          pickString(payload.reason)
            ?? (payload.truncated === true ? `truncated:${id}` : `source-partial:${id}`),
        );
      }
      if (Array.isArray(payload.incomplete_reasons)) {
        for (const r of payload.incomplete_reasons) {
          if (typeof r === 'string' && r.trim() !== '') {
            allComplete = false;
            incompleteReasons.push(r.trim());
          }
        }
      }
    }

    for (const rawItem of rawItems) {
      const normalized = normalizeEscalationRecord(rawItem, id, clock);
      if (!normalized.ok) {
        allComplete = false;
        incompleteReasons.push(`invalid-record:${id}`);
        continue;
      }
      items.push(normalized.item);
    }
  }

  items.sort(compareItemsDesc);

  const maxItems = Number.isInteger(limit) && limit > 0 ? limit : MAX_ESCALATION_ITEMS;
  if (items.length > maxItems) {
    items.length = maxItems;
    allComplete = false;
    incompleteReasons.push('truncated');
  }

  const available = anySucceeded;
  const complete = anySucceeded && allComplete;

  let resolved = null;
  let ownerPending = null;
  let unclassified = null;
  if (complete) {
    resolved = 0;
    ownerPending = 0;
    unclassified = 0;
    for (const item of items) {
      if (item.outcome === 'resolved') resolved += 1;
      else if (item.outcome === 'owner-pending') ownerPending += 1;
      else unclassified += 1;
    }
  }

  return {
    available,
    complete,
    incomplete_reasons: dedup(incompleteReasons),
    unavailable,
    sources: dedup(succeededSources),
    items,
    resolved,
    ownerPending,
    unclassified,
    observed_at,
  };
}
