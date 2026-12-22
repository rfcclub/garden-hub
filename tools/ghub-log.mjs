#!/usr/bin/env node
// ghub-log - event log CLI for Garden Hub
// Zero-dependency Node. Store: JSONL append-only, one file per month (events-YYYY-MM.jsonl).
//
// Commands:
//   ghub-log emit --type <TYPE> --agent <id> [--payload '<json>'] [--ts <ISO>]
//                 [--runtime <r>] [--room <r>] [--project <p>] [--evidence <e>] [--confidence <n>]
//   ghub-log tail [--type <TYPE>] [--agent <id>] [--since <ISO>] [--limit <n>]
//
// Schema v1 - required: event_id, ts, type, agent_id, payload
//             optional: instance_id, runtime, room, project, evidence, confidence
// Event types v1:
//   SESSION_STARTED, SESSION_ENDED, HEARTBEAT, TASK_CLAIMED, TASK_COMPLETED,
//   BLOCKER_REPORTED, INSIGHT_PROPOSED, HANDOFF_WRITTEN

import { randomUUID } from 'node:crypto';
import { openSync, writeSync, readSync, fstatSync, lstatSync, realpathSync, readdirSync, mkdirSync, closeSync, constants as fsConstants } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVENT_TYPES = [
  'SESSION_STARTED',
  'SESSION_ENDED',
  'HEARTBEAT',
  'TASK_CLAIMED',
  'TASK_COMPLETED',
  'BLOCKER_REPORTED',
  'INSIGHT_PROPOSED',
  'HANDOFF_WRITTEN',
];

const OPTIONAL_FIELDS = ['instance_id', 'runtime', 'room', 'project', 'evidence', 'confidence'];

export function storeDir() {
  return process.env.GHUB_EVENTS_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'events');
}

// --- the ceiling on one event line ---
//
// One ceiling, defined once here and read by the writer, the pre-flight check
// and every reader, so that a record one of them accepts is a record all of
// them accept. It is 4096 bytes of the serialized UTF-8 JSON line, the
// terminating newline not counted: a 4096-byte line is a record, a 4097-byte
// line is not. The count is a byte count, never a character count - one
// character can be three bytes, so a character count would keep lines the
// readers then drop.
export const MAX_EVENT_LINE_BYTES = 4096;

// The one serializer the ceiling is measured with. One stringify and one byte
// count from the same call: the size that is checked cannot differ from the
// bytes that are written.
export function serializeEvent(ev) {
  const line = JSON.stringify(ev);
  return { line, bytes: Buffer.byteLength(line, 'utf8') };
}

// The rejection names the serialized size and the limit and never the payload:
// the payload is what was refused, and an error lands in logs the record never
// reached.
function tooLargeMessage(bytes) {
  return `event too large: serialized line is ${bytes} bytes (limit ${MAX_EVENT_LINE_BYTES})`;
}

// --- validation ---

// Returns an error string, or null when valid.
export function validateEvent(ev) {
  if (!ev || typeof ev !== 'object') return 'event must be an object';
  if (typeof ev.event_id !== 'string' || !/^[0-9a-f-]{36}$/.test(ev.event_id)) return 'event_id must be a uuid';
  if (typeof ev.ts !== 'string' || isNaN(Date.parse(ev.ts))) return 'ts must be a parseable ISO-8601 string';
  if (!EVENT_TYPES.includes(ev.type)) return `type "${ev.type}" is not in the enum (${EVENT_TYPES.join(', ')})`;
  if (typeof ev.agent_id !== 'string' || ev.agent_id.trim() === '') return 'agent_id must be a non-empty string';
  if (ev.payload === null || typeof ev.payload !== 'object' || Array.isArray(ev.payload)) {
    return 'payload must be an object';
  }
  for (const k of OPTIONAL_FIELDS) {
    if (k in ev && ev[k] === undefined) continue;
    if (k in ev && (typeof ev[k] !== 'string' && typeof ev[k] !== 'number')) return `${k} must be a string or a number`;
  }
  return null;
}

// Build a full event: event_id and ts are generated when not supplied.
export function buildEvent({ type, agent, agent_id, payload, ts, ...optional }) {
  const ev = {
    event_id: randomUUID(),
    ts: ts || new Date().toISOString(),
    type,
    agent_id: agent_id || agent,
    payload,
  };
  for (const k of OPTIONAL_FIELDS) {
    if (optional[k] !== undefined && optional[k] !== null && optional[k] !== '') ev[k] = optional[k];
  }
  return ev;
}

// --- append (atomic: one writeSync of one line through O_APPEND) ---

function monthFile(dir, ts) {
  const month = ts.slice(0, 7); // "2026-10"
  return join(dir, `events-${month}.jsonl`);
}

// The two rules an event has to satisfy to be appended, decided in one place so
// the pre-flight check and the write cannot give different answers. Returns
// either { error } or the serialization the writer then puts on the line.
function prepareEvent(ev) {
  const err = validateEvent(ev);
  if (err) return { error: `invalid event: ${err}` };
  const serialized = serializeEvent(ev);
  if (serialized.bytes > MAX_EVENT_LINE_BYTES) return { error: tooLargeMessage(serialized.bytes) };
  return serialized;
}

// Pre-flight for a caller whose own effect must not be committed first: null
// when the event may be appended, otherwise the exact message appendEvent
// throws. It is a convenience, not a guarantee: appendEvent checks on its own,
// so a skipped pre-flight or a mutation after one is still refused.
export function preflightEvent(ev) {
  return prepareEvent(ev).error ?? null;
}

export function appendEvent(dir, ev) {
  const prepared = prepareEvent(ev);
  // Rejected before any directory or file is created: nothing is written.
  if (prepared.error) throw new Error(prepared.error);
  mkdirSync(dir, { recursive: true });
  const file = monthFile(dir, ev.ts);
  const fd = openSync(file, 'a'); // O_APPEND: each writeSync is one atomic append
  try {
    writeSyncAll(fd, prepared.line + '\n');
  } finally {
    closeSync(fd);
  }
  return file;
}

function writeSyncAll(fd, str) {
  const buf = Buffer.from(str, 'utf8');
  let written = 0;
  while (written < buf.length) {
    written += writeSync(fd, buf, written);
  }
}

// --- read / tail ---

// How many bytes of records the detailed read may hold. A bound of its own,
// separate from the per-record ceiling: the detailed reader keeps whole
// records in memory, so a per-record ceiling does nothing for its peak, and
// the age of the store must not decide how much memory a read costs. It is
// spent on the newest records, so `readEvents`, `tailEvents` and the CLI tail
// go on returning the newest events, as they did before there was a bound.
//
// Measured on a 5.3 MiB store (20k events, 271-275-byte lines, Node v26.5.0):
// the whole store was 20000 records held in 6.6 MiB of heap; the bound keeps
// the newest 3813 in 1.3 MiB. It is a memory bound, not a time bound: the
// reader still parses and schema-checks every record, and that check is most
// of what it costs (38.7 ms to parse that store, 70.0 ms to parse and
// validate it, in the same run; 70-90 ms for the whole bounded read against
// 39-47 ms for the parse-only read it replaces). 1 MiB is the sessions window
// of #67, chosen by measurement there.
export const MAX_DETAILED_READ_BYTES = 1024 * 1024;
// The detailed reader reads in chunks of this size, so its memory is decided
// by the bound and the per-record ceiling, never by the size of one file.
const DETAILED_READ_CHUNK_BYTES = 64 * 1024;

// `unreadable` is every record the read did not return, whatever the cause,
// and `dropped` says what each cause cost. A result is complete only when both
// are empty, so no caller can certify a read it did not finish. A log-named
// entry that is not a regular file counts in `dropped.not_regular`: it was
// not read, so whatever it held was not returned, and a read that skipped it
// must not present itself as the whole store.
//
// `overBound` is the one case that withholds nothing: the bound cannot be
// honoured because the newest record alone is larger than it, so the record is
// kept whole and the read says the bound was passed. `dropped.truncated` stays
// the count of records the bound withheld and is not inflated by a record the
// caller received.
function detailedResult(records, dropped, overBound = false) {
  const unreadable = dropped.invalid + dropped.oversized + dropped.truncated + dropped.not_regular;
  const incomplete_reasons = [];
  if (dropped.invalid > 0) incomplete_reasons.push('invalid-record');
  if (dropped.oversized > 0) incomplete_reasons.push('oversized-record');
  if (dropped.truncated > 0 || overBound) incomplete_reasons.push('truncated');
  if (dropped.not_regular > 0) incomplete_reasons.push('not-regular-file');
  return { records, unreadable, dropped, incomplete_reasons, overBound };
}

// Open a log for reading without following a link, and prove it is a regular
// file before a byte is read. Three checks answer three different cases:
//
//  - lstat before the open refuses a link, a directory or a device by name,
//    whether or not the link's target is itself a legitimate log;
//  - lstat followed by open is still a race - the name can be swapped for a
//    link in between - so O_NOFOLLOW makes the open itself refuse the link;
//  - the fstat proves what was opened is a regular file, which is the check
//    that holds when the name was swapped for something a plain open can reach
//    without a link (a directory opens read-only on both targets).
//
// `{ fd }` is a log that may be read. `{ status: 'missing' }` is a name that
// was gone by the time the reader got to it: nothing was skipped, so nothing
// was omitted. `{ status: 'not-regular' }` is a log-named entry that is not a
// regular file: deliberately not read, and the caller has to say so. Any other
// failure to open a regular file is an error of the read and is thrown - a
// file that exists and cannot be opened is not quietly counted as an omission.
function openLogFile(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'missing' };
    throw err;
  }
  if (!st.isFile()) return { status: 'not-regular' };
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'missing' };
    if (err.code === 'ELOOP') return { status: 'not-regular' }; // the name became a link
    throw err;
  }
  let regular;
  try {
    regular = fstatSync(fd).isFile();
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  if (!regular) {
    closeSync(fd);
    return { status: 'not-regular' };
  }
  return { fd };
}

// Read one monthly file in bounded chunks and hand every complete line to
// `onLine` as text plus its byte length, or say `onOversized` when the line
// passed the ceiling. Returns 'ok' for a file it read, or the status
// `openLogFile` refused it with. A line that sits inside one chunk is handed
// on straight from that chunk, so the common case copies nothing; only a line that
// straddles a chunk boundary is assembled, in one buffer reused for the whole
// file. A line past `maxLineBytes` is not buffered at all: its bytes are
// discarded and it is reported once, at its delimiter, so one huge line cannot
// decide the reader's memory. A trailing fragment without a delimiter still
// ends a line, which is what readEventsDetailed has always done with one, and
// empty lines are skipped.
function scanLines(path, maxLineBytes, onLine, onOversized) {
  const opened = openLogFile(path);
  if (opened.status) return opened.status;
  const fd = opened.fd;
  try {
    const chunk = Buffer.allocUnsafe(DETAILED_READ_CHUNK_BYTES);
    const lineBuf = Buffer.allocUnsafe(maxLineBytes + 1);
    let length = 0; // bytes of the current line already carried over
    let oversized = false;
    const endLine = () => {
      if (oversized) onOversized();
      else if (length > 0) onLine(lineBuf.toString('utf8', 0, length), length);
      length = 0;
      oversized = false;
    };
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      const filled = chunk.subarray(0, n);
      let from = 0;
      while (from < n) {
        const at = filled.indexOf(NEWLINE, from);
        const to = at === -1 ? n : at;
        // A whole line inside this chunk: hand it on without a copy.
        const inChunk = at !== -1 && to > from && length === 0 && !oversized && to - from <= maxLineBytes;
        if (to > from && !inChunk && !oversized) {
          const take = to - from;
          if (length + take > maxLineBytes) {
            oversized = true;
            length = 0;
          } else {
            filled.copy(lineBuf, length, from, to);
            length += take;
          }
        }
        if (at === -1) break;
        if (inChunk) onLine(filled.toString('utf8', from, to), to - from);
        else endLine();
        from = at + 1;
      }
    }
    endLine();
  } finally {
    closeSync(fd);
  }
  return 'ok';
}

// The detailed read: every monthly file, records in the order they were
// written, with the same schema check and the same per-record ceiling the
// bounded readers apply. A record one of them rejects is not returned here
// either - it is counted, with its cause - and `incomplete_reasons` carries
// the same reason words the sessions page uses, so a partial read cannot be
// presented as the whole history.
//
// The total it may hold is its own bound (`maxTotalBytes`), spent on the
// newest records: a record too old to fit is counted in `dropped.truncated`
// instead of being kept, so memory stops following the size of the store
// while a tail stays a tail. At least the newest record is kept, so a bound
// smaller than one record still returns something - and says the bound was
// passed, because a read that holds more than its bound allowed cannot report
// itself complete. No line it rejects is rewritten, truncated or deleted.
//
// A log-named entry that is not a regular file is not read either (see
// openLogFile): it is counted in `dropped.not_regular` and named in
// `incomplete_reasons`, so a skipped entry is never presented as a whole read.
export function readEventsDetailed(dir, { maxTotalBytes = MAX_DETAILED_READ_BYTES } = {}) {
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1) throw new Error('invalid maxTotalBytes');
  const dropped = { invalid: 0, oversized: 0, truncated: 0, not_regular: 0 };
  let files;
  try {
    files = readdirSync(dir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return detailedResult([], dropped); // store does not exist yet
  }
  // The window of records the read holds: kept[head..] are the newest ones.
  // Bytes are measured the way the ceiling measures a line - the serialized
  // bytes, the newline delimiter not counted.
  const kept = [];
  let head = 0;
  let held = 0;
  // True once the records held pass the bound and cannot be trimmed to fit:
  // the newest record alone is larger than `maxTotalBytes`.
  let overBound = false;
  const considerLine = (text, bytes) => {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      dropped.invalid += 1;
      return;
    }
    if (validateEvent(parsed) !== null) { dropped.invalid += 1; return; }
    kept.push({ record: parsed, bytes });
    held += bytes;
    // A record too old for the bound is dropped from the front and counted,
    // never silently lost. The newest record always stays, so a bound below
    // one record's size still answers with that record and a truncation.
    while (held > maxTotalBytes && kept.length - head > 1) {
      held -= kept[head].bytes;
      kept[head] = null; // release it: the window no longer holds it
      head += 1;
      dropped.truncated += 1;
    }
    // Still over the bound with one record left: the bound is smaller than
    // the newest record, so it cannot be honoured. The record stays whole and
    // the read says the bound was passed, instead of reporting a complete
    // read that held more than the bound allowed.
    if (held > maxTotalBytes) overBound = true;
    // The dropped prefix is released as it grows, so the bookkeeping follows
    // the window and not the store.
    if (head > 4096 && head * 2 >= kept.length) {
      kept.splice(0, head);
      head = 0;
    }
  };
  const considerOversized = () => { dropped.oversized += 1; };
  for (const f of files) {
    // A name that was gone by the time it was opened is not an omission; one
    // that is not a regular file is, and is counted.
    if (scanLines(join(dir, f), MAX_EVENT_LINE_BYTES, considerLine, considerOversized) === 'not-regular') {
      dropped.not_regular += 1;
    }
  }
  return detailedResult(kept.slice(head).map((item) => item.record), dropped, overBound);
}

export function readEvents(dir) {
  return readEventsDetailed(dir).records;
}

// --- bounded tail read ---
//
// Reading a whole history inside one request cannot stay cheap: the cost
// follows the age of the log, not the size of the answer. This reader keeps a
// bounded window of the newest records per monthly file and, after the first
// sight of a file, reads only the bytes appended since. The cost of a read
// then follows the new bytes. When bytes before the window were never read it
// reports `windowed`, so a caller can say the answer came from a window
// instead of claiming completeness over the whole store.
//
// A file that is rewritten, truncated or replaced is re-read from its window
// start. Anything that is not a regular file (a link, a device) is not read:
// the store holds log files, and a planted link must not become a read.

const LOG_NAME = /^events-\d{4}-\d{2}\.jsonl$/;
const NEWLINE = 0x0a;
// How many already-consumed bytes are re-read to prove the file was appended
// to rather than rewritten. A rewrite that happens to be longer is the one
// case a size alone cannot tell from an append.
const PROBE_BYTES = 64;

function probeOf(buf, endIndex, absoluteStart) {
  const from = Math.max(0, endIndex - PROBE_BYTES);
  return { from: absoluteStart + from, hex: buf.subarray(from, endIndex).toString('hex') };
}

function readRange(fd, start, end) {
  const length = end - start;
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const n = readSync(fd, buf, filled, length - filled, start + filled);
    if (n <= 0) throw new Error('event file changed while reading');
    filled += n;
  }
  return buf;
}

// Parse the complete lines in `buf`. A trailing fragment without a newline is
// not a record yet (a writer may still be appending it) and is left unread.
// The line is measured without its delimiter, like the writer measures it.
function parseLines(buf, { maxLineBytes, from = 0 }) {
  const records = [];
  let unreadable = 0;
  let lineStart = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== NEWLINE) continue;
    const line = buf.subarray(lineStart, i);
    lineStart = i + 1;
    if (line.length === 0) continue;
    if (line.length > maxLineBytes) { unreadable += 1; continue; }
    try {
      const parsed = JSON.parse(line.toString('utf8'));
      if (validateEvent(parsed) === null) records.push({ record: parsed, bytes: line.length + 1 });
      else unreadable += 1;
    } catch {
      unreadable += 1;
    }
  }
  return { records, unreadable, consumed: from + lineStart };
}

export function createEventLogTailReader(dir, { maxBytes = 4 * 1024 * 1024, maxLineBytes = MAX_EVENT_LINE_BYTES } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('invalid maxBytes');
  if (!Number.isInteger(maxLineBytes) || maxLineBytes < 1) throw new Error('invalid maxLineBytes');
  // file -> { dev, ino, size, mtimeMs, consumedTo, windowFrom, records: [{record, bytes}], unreadable, dropped, probe }
  const cache = new Map();
  // The flattened answer is rebuilt only when an entry changed, so a request
  // over an unchanged store pays one stat per file and nothing else. Without
  // this the copy of the window, not the read, becomes the cost of a request.
  let view = null;

  // Bytes retained per file are kept on the entry, never recomputed: summing
  // the window on every request would make the reader's own bookkeeping the
  // cost it was written to remove.
  const bytesOfRecords = (records) => records.reduce((total, item) => total + item.bytes, 0);

  // Keep at most `cap` bytes of the newest records for one file.
  const trimTo = (entry, cap) => {
    if (entry.bytes > cap) {
      while (entry.bytes > cap && entry.records.length > 0) {
        entry.bytes -= entry.records.shift().bytes;
        entry.dropped = true;
      }
      return true;
    }
    return false;
  };

  return {
    read() {
      const observedAt = new Date().toISOString();
      let names;
      try {
        names = readdirSync(dir).filter((f) => LOG_NAME.test(f));
      } catch {
        return { observedAt, records: [], unreadable: 0, windowed: false };
      }
      names.sort();
      // Two kinds of change: a tail append, which the cached view absorbs by
      // pushing at its end, and a structural change (a new, rewritten, trimmed
      // or vanished file), which forces a rebuild. An append is the common
      // case, so it must not cost the window.
      let structural = view === null;
      const appended = [];
      let appendedUnreadable = 0;
      for (const name of cache.keys()) {
        if (!names.includes(name)) { cache.delete(name); structural = true; }
      }

      // The window budget is spent newest first: the newest month file is what
      // a list of sessions is about, and there is one budget, not one per
      // file, so the memory a reader holds does not grow with the history.
      let budget = maxBytes;
      let windowed = false;
      let omitted = false;
      const kept = [];
      for (let i = names.length - 1; i >= 0; i--) {
        const name = names[i];
        const path = join(dir, name);
        let stat;
        // lstat, not stat: stat follows a link, so isFile() would be true for a
        // planted link to a regular file and the link would be read. A link is
        // not a log, whether or not its target is one.
        try { stat = lstatSync(path, { bigint: true }); } catch (err) {
          // A log that vanished between readdir and lstat is gone, not omitted:
          // nothing was skipped. A log that exists and cannot be inspected is
          // skipped, and a read that skips a file has to say so.
          if (err.code !== 'ENOENT') omitted = true;
          if (cache.delete(name)) structural = true;
          continue;
        }
        if (!stat.isFile()) {
          // A log-named entry that is not a regular file (a planted link, a
          // device) is deliberately not read. Dropping it without a flag would
          // let the page present an incomplete list as complete.
          omitted = true;
          if (cache.delete(name)) structural = true;
          continue;
        }
        const size = Number(stat.size);
        const mtimeMs = Number(stat.mtimeNs / 1000000n);
        if (budget <= 0) {
          // No budget left: this file's history is outside the window.
          if (size > 0) { windowed = true; omitted = true; }
          if (cache.delete(name)) structural = true;
          continue;
        }
        const cap = Math.min(budget, maxBytes);
        // Atomic rotation can preserve both size and modification time.
        const { dev, ino } = stat;
        const previous = cache.get(name);
        const cached = previous?.dev === dev && previous.ino === ino ? previous : undefined;

        // Unchanged since the last read: the entry stands as it is.
        if (cached && size === cached.size && mtimeMs === cached.mtimeMs) {
          if (trimTo(cached, cap)) structural = true;
          if (cached.windowFrom > 0 || cached.dropped) windowed = true;
          budget -= cached.bytes;
          kept.push(name);
          continue;
        }

        // lstat followed by open is still a race: the name can be swapped for a
        // link in between. O_NOFOLLOW makes the open itself refuse a link.
        let fd;
        try {
          fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        } catch (err) {
          if (err.code !== 'ENOENT') omitted = true;
          if (cache.delete(name)) structural = true;
          continue;
        }
        try {
          const fstat = fstatSync(fd);
          if (!fstat.isFile()) {
            omitted = true;
            if (cache.delete(name)) structural = true;
            continue;
          }

          let rewritten = !cached || size < cached.consumedTo ||
            (size === cached.size && mtimeMs !== cached.mtimeMs);
          // Any size change is probed, not only growth. A file can shrink to a
          // size still at or past consumedTo when a trailing partial line was
          // truncated; the prefix the reader already holds may have been
          // rewritten in that same edit, and size alone cannot tell an append
          // from a rewrite.
          if (!rewritten && size !== cached.size) {
            // Append-only is an assumption, so it is checked: the bytes already
            // consumed must still be there. A rewrite that grew is re-read.
            const probe = cached.probe;
            if (!probe || probe.hex.length === 0) rewritten = true;
            else {
              try {
                const length = probe.hex.length / 2;
                const seen = readRange(fd, probe.from, probe.from + length);
                if (seen.toString('hex') !== probe.hex) rewritten = true;
              } catch {
                rewritten = true;
              }
            }
          }

          // An append is read only if it fits the window this file may hold.
          // readRange allocates the whole delta before trimTo runs, so one
          // large append would allocate history-sized memory and defeat the
          // bound. Past the cap the append is not read at all: the file falls
          // through to the bounded tail path below, which reads the newest cap
          // bytes and reports windowed.
          if (!rewritten && size - cached.consumedTo > cap) rewritten = true;

          if (rewritten) {
            // First sight, truncation or replacement: read the bounded tail.
            const windowFrom = Math.max(0, size - cap);
            const buf = readRange(fd, windowFrom, size);
            let body = buf;
            let skip = 0;
            if (windowFrom > 0) {
              // A window that starts mid-line discards the partial first line.
              const firstNewline = buf.indexOf(NEWLINE);
              if (firstNewline === -1) {
                cache.set(name, {
                  dev, ino, size, mtimeMs, consumedTo: size, windowFrom, records: [],
                  bytes: 0, unreadable: 0, dropped: false, probe: { from: size, hex: '' },
                });
                structural = true;
                windowed = true;
                continue;
              }
              skip = firstNewline + 1;
              body = buf.subarray(skip);
            }
            const parsed = parseLines(body, { maxLineBytes, from: windowFrom + skip });
            const bodyStart = windowFrom + skip;
            const entry = {
              dev, ino, size, mtimeMs, consumedTo: parsed.consumed, windowFrom,
              records: parsed.records, unreadable: parsed.unreadable, dropped: false,
              bytes: bytesOfRecords(parsed.records),
              probe: probeOf(body, parsed.consumed - bodyStart, bodyStart),
            };
            trimTo(entry, cap);
            cache.set(name, entry);
            structural = true;
            if (windowFrom > 0 || entry.dropped) windowed = true;
            budget -= entry.bytes;
            kept.push(name);
            continue;
          }

          // Append: read only what arrived, from the last consumed line.
          if (size > cached.consumedTo) {
            const buf = readRange(fd, cached.consumedTo, size);
            const parsed = parseLines(buf, { maxLineBytes, from: cached.consumedTo });
            // Only the newest file can grow in the common case, and its records
            // sit at the end of the view, so the append is pushed there.
            if (!structural && i === names.length - 1) {
              for (const item of parsed.records) appended.push(item.record);
              appendedUnreadable += parsed.unreadable;
            } else if (parsed.records.length > 0 || parsed.unreadable > 0) {
              structural = true;
            }
            cached.records.push(...parsed.records);
            cached.bytes += bytesOfRecords(parsed.records);
            cached.unreadable += parsed.unreadable;
            if (parsed.consumed > cached.consumedTo) {
              cached.probe = probeOf(buf, parsed.consumed - cached.consumedTo, cached.consumedTo);
            }
            cached.consumedTo = parsed.consumed;
          }
          cached.size = size;
          cached.mtimeMs = mtimeMs;
          if (trimTo(cached, cap)) structural = true;
          if (cached.windowFrom > 0 || cached.dropped) windowed = true;
          budget -= cached.bytes;
          kept.push(name);
        } finally {
          closeSync(fd);
        }
      }

      if (structural || view === null) {
        const records = [];
        let unreadable = 0;
        const byName = kept.slice().sort();
        for (const name of byName) {
          const entry = cache.get(name);
          if (!entry) continue;
          for (const item of entry.records) records.push(item.record);
          unreadable += entry.unreadable;
        }
        view = { records, unreadable };
      } else if (appended.length > 0 || appendedUnreadable > 0) {
        for (const record of appended) view.records.push(record);
        view.unreadable += appendedUnreadable;
      }
      return { observedAt, records: view.records, unreadable: view.unreadable, windowed: windowed || omitted };
    },
  };
}

// The filters a tail applies to the records a read returned. Kept apart from
// the read so the CLI can read the detailed result once: the records it prints
// and the count of what the read withheld then come from the same call, never
// from a second read that could see a different store.
function tailOf(events, { type, agent, since, limit = 20 }) {
  if (type) events = events.filter((e) => e.type === type);
  if (agent) events = events.filter((e) => e.agent_id === agent);
  if (since) {
    const sinceMs = Date.parse(since);
    if (isNaN(sinceMs)) throw new Error('--since must be ISO-8601');
    events = events.filter((e) => Date.parse(e.ts) >= sinceMs);
  }
  return events.slice(-limit);
}

export function tailEvents(dir, options = {}) {
  return tailOf(readEvents(dir), options);
}

// A page says what it withheld. `dropped` counts the records of the scanned
// range it does not return and `incomplete_reasons` names each cause that
// occurred, in the words the sessions page already uses where the cause is
// the same:
//
//   oversized-record  the line is past MAX_EVENT_LINE_BYTES
//   invalid-record    the line does not parse, or fails validateEvent
//   unfinished-write  the last line has no delimiter yet (a write in flight)
//   page-cut-short    the byte budget could not hold the record, so the rest
//                     of it is discarded instead of being scanned again
//   not-regular-file  a log-named entry that is not a regular file (a link, a
//                     device, a directory) was not read
//
// A drop is counted once, at the point the record's fate is settled, and the
// cursor carries the cause of the line it cut in half: a cause on the cursor
// means that record has already been counted, so a record read across a page
// boundary counts once over the sequence and not once per page.
const PAGE_DROP_REASONS = {
  oversized: 'oversized-record',
  invalid: 'invalid-record',
  unfinished: 'unfinished-write',
  'cut-short': 'page-cut-short',
  'not-regular': 'not-regular-file',
};
// Fixed order, so a page over the same range always names the same reasons in
// the same sequence.
const PAGE_DROP_CAUSES = ['oversized', 'invalid', 'unfinished', 'cut-short', 'not-regular'];
// The causes a cursor may carry: exactly the ones a page can be stopped in the
// middle of. An invalid record is only ever counted once it is complete, so a
// cursor naming that cause did not come from this reader and is refused; so is
// `not-regular`, which is a whole entry this reader never stops inside.
const PAGE_SKIP_CAUSES = new Set(['oversized', 'unfinished', 'cut-short']);

// Read bounded pages from recently modified monthly files, newest records
// first within each file. The cursor is a file/byte position, never content.
export function pageEvents(dir, { limit = 50, cursor = null, maxBytes = 65536, chunkBytes = 4096, maxLineBytes = MAX_EVENT_LINE_BYTES } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(maxBytes) || maxBytes < 1 ||
      !Number.isInteger(chunkBytes) || chunkBytes < 1 ||
      !Number.isInteger(maxLineBytes) || maxLineBytes < 1) throw new Error('invalid page options');
  // lstat, not stat: stat follows a link, so a link planted with a log name
  // would be listed at its target's size and mtime and then read. What is not
  // a regular file keeps its place in the order - the page that reaches it
  // counts it and steps over it - but it is never opened.
  const listing = [];
  for (const file of readdirSync(dir).filter((f) => LOG_NAME.test(f))) {
    let st;
    try {
      st = lstatSync(join(dir, file), { bigint: true });
    } catch (err) {
      // Gone between readdir and lstat: nothing was skipped.
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    listing.push({ file, modified: st.mtimeNs, regular: st.isFile(), size: Number(st.size) });
  }
  listing.sort((a, b) => a.modified === b.modified ? b.file.localeCompare(a.file) : a.modified > b.modified ? -1 : 1);
  const files = listing.map(({ file }) => file);
  let position = null;
  // The line the cursor cut in half: `cause` names why it is not a record and
  // `pending` says whether its count still has to be made. A cause written by
  // this reader is always already counted; a cursor from an older build
  // carries `skip: true`, which counted nothing.
  let carried = null;
  if (cursor) {
    try { position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
    catch { throw new Error('invalid cursor'); }
    if (!position || !files.includes(position.file) || !Number.isSafeInteger(position.offset) ||
        position.offset < 0) throw new Error('invalid cursor');
    if (position.skip !== undefined && position.skip !== false) {
      // An older cursor only knew a boolean: the page stopped inside a line
      // and never said why. That is what page-cut-short names, and it counted
      // nothing, so this page counts the record once.
      if (position.skip === true) carried = { cause: 'cut-short', pending: true };
      else if (PAGE_SKIP_CAUSES.has(position.skip)) carried = { cause: position.skip, pending: false };
      else throw new Error('invalid cursor');
    }
  }
  const encode = (file, offset, cause = null) =>
    Buffer.from(JSON.stringify({ file, offset, skip: cause ?? false })).toString('base64url');
  let scannedBytes = 0;
  const events = [];
  const dropped = {};
  for (const cause of PAGE_DROP_CAUSES) dropped[cause] = 0;
  const drop = (cause) => { dropped[cause] += 1; };
  // The cursor after file `fi`: the next regular log in the listing, at the
  // size the listing saw. A log-named entry that is not a regular file is
  // never a cursor target - an offset in a file nobody read means nothing -
  // so the page that steps over it counts it, and counts it only when the
  // cursor carrying that step is really returned: when there is no further
  // regular log the loop goes on to visit the remaining entries and counts
  // them itself. Either way an entry is counted once and once only.
  const cursorAfter = (fi) => {
    let stepped = 0;
    for (let j = fi + 1; j < listing.length; j++) {
      if (!listing[j].regular) { stepped += 1; continue; }
      for (let k = 0; k < stepped; k += 1) drop('not-regular');
      return encode(listing[j].file, listing[j].size);
    }
    return null;
  };
  // The answer of this page: what it returns, where the next one starts, how
  // much of the range it read, and what it did not return.
  const page = (next) => ({
    events,
    cursor: next,
    scannedBytes,
    dropped: PAGE_DROP_CAUSES.reduce((total, cause) => total + dropped[cause], 0),
    incomplete_reasons: PAGE_DROP_CAUSES
      .filter((cause) => dropped[cause] > 0)
      .map((cause) => PAGE_DROP_REASONS[cause]),
  });
  const startIndex = position ? files.indexOf(position.file) : 0;
  for (let fi = startIndex; fi < files.length; fi++) {
    const file = files[fi];
    if (!listing[fi].regular) {
      // A log-named entry that is not a regular file (a planted link, a
      // device, a directory) is deliberately not read. Dropping it without a
      // count would let the page present an incomplete list as complete.
      drop('not-regular');
      continue;
    }
    // lstat followed by open is still a race: the name can be swapped for a
    // link in between. O_NOFOLLOW makes the open itself refuse a link, and the
    // fstat below proves the file that was opened is a regular one.
    let fd;
    try {
      fd = openSync(join(dir, file), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if (err.code === 'ENOENT') continue; // gone: nothing was skipped
      if (err.code === 'ELOOP') { drop('not-regular'); continue; }
      throw err;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) { drop('not-regular'); continue; }
      let pos = position && fi === startIndex ? position.offset : stat.size;
      if (pos > stat.size) throw new Error('invalid cursor');
      // `cause` is set while the page discards the bytes of one record it will
      // not return; `pending` is whether that record still has to be counted.
      let cause = position && fi === startIndex && carried ? carried.cause : null;
      let pending = position && fi === startIndex && carried ? carried.pending : false;
      // Every ordinary cursor points just after a line delimiter. At a file
      // boundary it can also point at an unterminated tail, which must be
      // discarded exactly as it would be on the first page.
      let firstByte = cause === null;
      let bytes = [];
      let lineEnd = pos;
      const takeLine = () => {
        if (cause !== null) {
          // The record's first byte is reached, so it is settled: it is one
          // this page does not return, and it counts here unless a page
          // already counted it.
          if (pending) drop(cause);
        } else if (bytes.length) {
          try {
            const parsed = JSON.parse(Buffer.from(bytes.reverse()).toString('utf8'));
            if (validateEvent(parsed) === null) events.push(parsed);
            else drop('invalid');
          } catch { drop('invalid'); /* A malformed record cannot stop the rest of a page. */ }
        }
        bytes = [];
        cause = null;
        pending = false;
      };
      while (pos > 0 && scannedBytes < maxBytes && events.length < limit) {
        const n = Math.min(pos, chunkBytes, maxBytes - scannedBytes);
        const block = Buffer.allocUnsafe(n);
        const read = readSync(fd, block, 0, n, pos - n);
        if (read !== n) throw new Error('event file changed while reading');
        scannedBytes += n;
        for (let i = n - 1; i >= 0; i--) {
          const byte = block[i];
          pos--;
          if (firstByte) {
            firstByte = false;
            // A record not yet terminated by a newline may still be in flight.
            if (byte !== NEWLINE) { cause = 'unfinished'; pending = true; }
          }
          if (byte === NEWLINE) {
            if (bytes.length || cause !== null) takeLine();
            lineEnd = pos + 1;
            if (events.length >= limit) return page(encode(file, pos + 1));
          } else if (cause === null) {
            bytes.push(byte);
            if (bytes.length > maxLineBytes) { bytes = []; cause = 'oversized'; pending = true; }
          }
        }
      }
      if (pos === 0) {
        takeLine();
        if (events.length >= limit) {
          const next = cursorAfter(fi);
          if (next) return page(next);
        }
      } else {
        // Retry a short partial line at its boundary on the next page. If it
        // cannot fit in the budget, the next page discards the rest of it, so
        // the record is dropped here and the cursor carries the cause - which
        // is also what tells the next page not to count it again.
        const retry = cause === null && lineEnd - pos < maxBytes;
        if (!retry) {
          if (cause === null) { cause = 'cut-short'; pending = true; }
          if (pending) drop(cause);
          return page(encode(file, pos, cause));
        }
        return page(encode(file, lineEnd));
      }
      position = null;
    } finally {
      closeSync(fd);
    }
    if (scannedBytes >= maxBytes) {
      const next = cursorAfter(fi);
      if (next) return page(next);
    }
  }
  return page(null);
}

// --- CLI ---

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function die(msg) {
  console.error(`ghub-log: ${msg}`);
  process.exit(1);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const dir = storeDir();

  if (cmd === 'emit') {
    let payload;
    if (args.payload !== undefined) {
      try {
        payload = JSON.parse(args.payload);
      } catch {
        die('--payload must be valid JSON');
      }
    } else {
      payload = {};
    }
    const ev = buildEvent({
      type: args.type,
      agent: args.agent,
      payload,
      ts: args.ts,
      instance_id: args['instance-id'],
      runtime: args.runtime,
      room: args.room,
      project: args.project,
      evidence: args.evidence,
      confidence: args.confidence,
    });
    // The pre-flight is the same rule and the same serializer the write uses,
    // so the CLI refuses an over-limit event here instead of writing a record
    // no reader will return.
    const refusal = preflightEvent(ev);
    if (refusal) die(refusal);
    const file = appendEvent(dir, ev);
    console.log(ev.event_id);
    if (process.env.GHUB_QUIET !== '1') console.error(`→ ${basename(file)}`);
    return;
  }

  if (cmd === 'tail') {
    // Only validated records reach stdout, and what the read withheld is said
    // on stderr: printing the readable subset and nothing else would certify a
    // read that dropped part of the range. The warning is not the progress
    // chatter GHUB_QUIET silences - it reports a fact about the store - and
    // the exit code stays 0, because a store with a bad record is a fact to
    // report, not a failure of the command.
    const detailed = readEventsDetailed(dir);
    const events = tailOf(detailed.records, {
      type: args.type,
      agent: args.agent,
      since: args.since,
      limit: args.limit ? parseInt(args.limit, 10) : 20,
    });
    for (const e of events) console.log(JSON.stringify(e));
    if (detailed.unreadable > 0) {
      console.error(
        `ghub-log: ${detailed.unreadable} record(s) withheld from the tail: ` +
        `${detailed.incomplete_reasons.join(', ')}`,
      );
    }
    return;
  }

  die(`unknown command: "${cmd || ''}". Use: emit | tail`);
}

// Run the CLI only when invoked directly (not when imported by a test).
// Compare realpaths so a symlinked invocation also works.
function isMainInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainInvocation()) main();
