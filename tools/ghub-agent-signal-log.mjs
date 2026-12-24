import { createHash } from 'node:crypto';
import { open, lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { KINDS, validateSignal, SIGNAL_VERSION } from './ghub-agent-signals.mjs';

// Read-only structured log fallback for harnesses that cannot report directly (#216).
// Format "ghub-activity-jsonl/1": one JSON object per line, newline terminated, using the
// field names of the #215 signal contract. Required: `kind`, `observed_at`. Optional:
// `v`, `event_id`, `session_id`, `seq`, `order_id` + `attempt`, `repo`, `issue`, `pr`,
// `head_sha`, `merge_sha`, `actor`, `pr_author`, `label`. Any other field rejects that
// record, so chat text and raw tool output are never ingested. `producer_id` and `agent_id`
// come from the operator's source config, never from the log.
//
// Only configured sources are read, with an absolute path, as a regular file (no symlink),
// never written, and at most `maxBytes` from the end and `maxRecords` records per source.
// Nothing here uses process presence or file modification time. A source that cannot be
// read yields a coverage entry with an error status and no observations: it is never
// reported as idle or as zero activity.

export const LOG_FORMAT = 'ghub-activity-jsonl/1';
export const DEFAULT_MAX_BYTES = 64 * 1024;
export const DEFAULT_MAX_RECORDS = 200;
export const DEFAULT_STALE_MS = 10 * 60_000;
const MAX_LINE_BYTES = 2048;
const SKEW_MS = 5 * 60_000;

/**
 * sources: [{ id, producer_id, agent_id, paths: [oldest ... newest] }]. List rotated files
 * before the live one; a rotated file that is gone marks coverage incomplete.
 * Returns { observations, coverage, complete }.
 */
export async function readActivityLogs({
  sources = [], maxBytes = DEFAULT_MAX_BYTES, maxRecords = DEFAULT_MAX_RECORDS,
  staleMs = DEFAULT_STALE_MS, now = () => Date.now(),
} = {}) {
  const observations = [];
  const coverage = [];
  const at = now();
  for (const src of sources) {
    const seen = new Set();
    const cov = { source: src.id, producer_id: src.producer_id, files: [], status: 'ok', reasons: [] };
    const found = [];
    let budget = maxRecords;
    for (const path of [...(src.paths ?? [])].reverse()) { // newest file first, so the cap drops the oldest
      const file = { path, status: 'ok' };
      cov.files.push(file);
      const res = await readFileTail(path, maxBytes);
      if (res.error) { file.status = res.error; continue; }
      if (res.truncated) file.status = 'truncated';
      if (res.partial) file.partial_final_line = true;
      let malformed = 0;
      const recs = [];
      for (const line of res.lines) {
        const rec = parseRecord(line, src);
        if (rec) recs.push(rec); else malformed += 1;
      }
      if (malformed) file.malformed = malformed;
      for (const rec of recs.reverse()) {
        if (seen.has(rec.event_id)) continue; // rotation overlap or repeated read
        seen.add(rec.event_id);
        if (budget <= 0) { file.status = 'truncated'; continue; }
        budget -= 1;
        found.push(rec);
      }
    }
    for (const f of cov.files) {
      if (f.status !== 'ok') cov.reasons.push(`${f.status}: file ${cov.files.indexOf(f) + 1} of ${cov.files.length}`);
      if (f.malformed) cov.reasons.push('malformed records skipped');
      if (f.partial_final_line) cov.reasons.push('partial final line ignored');
    }
    const readable = cov.files.some((f) => !['missing', 'unreadable', 'unauthorized'].includes(f.status));
    if (!readable) cov.status = 'error';
    else if (cov.reasons.length) cov.status = 'incomplete';
    const newest = found.reduce((m, r) => Math.max(m, r.observed_at), 0);
    if (readable && found.length && at - newest > staleMs) { cov.status = cov.status === 'ok' ? 'stale' : cov.status; cov.reasons.push('newest record is stale'); }
    if (readable && !found.length && cov.status === 'ok') { cov.status = 'stale'; cov.reasons.push('no valid records'); }
    observations.push(...found.reverse());
    coverage.push(cov);
  }
  return { observations, coverage, complete: coverage.every((c) => c.status === 'ok') };
}

/** Latest observation per session, with coverage. Unreadable coverage yields state 'unknown', never 'idle'. */
export function summarizeActivity({ observations, coverage }) {
  const latest = new Map();
  for (const o of observations) {
    if (!o.state) continue; // heartbeat-kind records do not change state
    const key = `${o.producer_id}\u0000${o.session_id ?? `unknown:${o.source}`}`;
    const cur = latest.get(key);
    if (!cur || o.observed_at >= cur.observed_at) latest.set(key, o);
  }
  const sessions = [...latest.values()];
  const failed = coverage.filter((c) => c.status === 'error').map((c) => c.source);
  return {
    sessions,
    coverage: coverage.every((c) => c.status === 'ok') ? 'complete' : 'incomplete',
    unknown_sources: failed,
    state: sessions.length ? undefined : 'unknown',
  };
}

async function readFileTail(path, maxBytes) {
  if (typeof path !== 'string' || !isAbsolute(path)) return { error: 'unauthorized' };
  let handle;
  try {
    const st = await lstat(path);
    if (!st.isFile()) return { error: 'unauthorized' }; // symlinks and directories are refused
    handle = await open(path, 'r');
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, start + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    let text = buf.subarray(0, got).toString('utf8');
    const truncated = start > 0;
    if (truncated) { const nl = text.indexOf('\n'); text = nl < 0 ? '' : text.slice(nl + 1); } // first line may be cut
    const partial = text.length > 0 && !text.endsWith('\n');
    if (partial) text = text.slice(0, text.lastIndexOf('\n') + 1); // writer may still be mid-line
    return { lines: text.split('\n').filter((l) => l.length), truncated, partial };
  } catch (err) {
    return { error: err?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const RECORD_FIELDS = ['v', 'event_id', 'session_id', 'seq', 'order_id', 'attempt', 'repo', 'issue', 'pr',
  'head_sha', 'merge_sha', 'actor', 'pr_author', 'kind', 'label', 'observed_at'];

function parseRecord(line, src) {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return null;
  let raw;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Object.keys(raw).some((k) => !RECORD_FIELDS.includes(k))) return null;
  const hasSession = raw.session_id !== undefined;
  const candidate = {
    ...raw, v: raw.v ?? SIGNAL_VERSION, producer_id: src.producer_id, agent_id: src.agent_id,
    event_id: raw.event_id ?? 'x', session_id: hasSession ? raw.session_id : 'unknown', seq: raw.seq ?? 1,
  };
  if (validateSignal(candidate, { enforceSize: false }) !== null) return null;
  const kind = KINDS[raw.kind];
  const eventId = raw.event_id ?? `h-${createHash('sha256').update(`${src.id}\n${line}`).digest('hex').slice(0, 24)}`;
  return {
    source: src.id,
    producer_id: src.producer_id,
    agent_id: src.agent_id,
    event_id: eventId,
    session_id: hasSession ? raw.session_id : null,
    order_id: raw.order_id ?? null,
    attempt: raw.attempt ?? null,
    seq: raw.seq ?? null,
    kind: raw.kind,
    state: kind.state,
    activity: raw.label ?? kind.activity,
    observed_at: raw.observed_at, // original time, never rewritten
    clock_skew: raw.observed_at > Date.now() + SKEW_MS,
    repo: raw.repo ?? null, issue: raw.issue ?? null, pr: raw.pr ?? null,
    origin: 'log',
  };
}
