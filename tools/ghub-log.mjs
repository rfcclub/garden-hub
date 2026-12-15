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
import { openSync, writeSync, readSync, fstatSync, statSync, lstatSync, realpathSync, readdirSync, readFileSync, mkdirSync, closeSync, constants as fsConstants } from 'node:fs';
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

export function readEventsDetailed(dir) {
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return { records: [], unreadable: 0 }; // store does not exist yet
  }
  const records = [];
  let unreadable = 0;
  for (const f of files) {
    const content = readFileSync(join(dir, f), 'utf8');
    for (const line of content.split('\n')) {
      if (!line) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // Corrupt line: skipped on read (append-only: it cannot be repaired),
        // but counted so callers can surface it instead of claiming completeness.
        unreadable += 1;
      }
    }
  }
  return { records, unreadable };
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
  // file -> { size, mtimeMs, consumedTo, windowFrom, records: [{record, bytes}], unreadable, dropped, probe }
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
        const cached = cache.get(name);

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
                  size, mtimeMs, consumedTo: size, windowFrom, records: [],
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
              size, mtimeMs, consumedTo: parsed.consumed, windowFrom,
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

export function tailEvents(dir, { type, agent, since, limit = 20 } = {}) {
  let events = readEvents(dir);
  if (type) events = events.filter((e) => e.type === type);
  if (agent) events = events.filter((e) => e.agent_id === agent);
  if (since) {
    const sinceMs = Date.parse(since);
    if (isNaN(sinceMs)) throw new Error('--since must be ISO-8601');
    events = events.filter((e) => Date.parse(e.ts) >= sinceMs);
  }
  return events.slice(-limit);
}

// Read bounded pages from recently modified monthly files, newest records
// first within each file. The cursor is a file/byte position, never content.
export function pageEvents(dir, { limit = 50, cursor = null, maxBytes = 65536, chunkBytes = 4096, maxLineBytes = MAX_EVENT_LINE_BYTES } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(maxBytes) || maxBytes < 1 ||
      !Number.isInteger(chunkBytes) || chunkBytes < 1 ||
      !Number.isInteger(maxLineBytes) || maxLineBytes < 1) throw new Error('invalid page options');
  const files = readdirSync(dir)
    .filter(f => /^events-\d{4}-\d{2}\.jsonl$/.test(f))
    .map(file => ({ file, modified: statSync(join(dir, file), { bigint: true }).mtimeNs }))
    .sort((a, b) => a.modified === b.modified ? b.file.localeCompare(a.file) : a.modified > b.modified ? -1 : 1)
    .map(({ file }) => file);
  let position = null;
  if (cursor) {
    try { position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
    catch { throw new Error('invalid cursor'); }
    if (!position || !files.includes(position.file) || !Number.isSafeInteger(position.offset) ||
        position.offset < 0 || (position.skip !== undefined && typeof position.skip !== 'boolean')) throw new Error('invalid cursor');
  }
  const encode = (file, offset, skip = false) => Buffer.from(JSON.stringify({ file, offset, skip })).toString('base64url');
  let scannedBytes = 0;
  const events = [];
  const startIndex = position ? files.indexOf(position.file) : 0;
  for (let fi = startIndex; fi < files.length; fi++) {
    const file = files[fi];
    const fd = openSync(join(dir, file), 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) continue;
      let pos = position && fi === startIndex ? position.offset : stat.size;
      if (pos > stat.size) throw new Error('invalid cursor');
      let skip = Boolean(position && fi === startIndex && position.skip);
      // Every ordinary cursor points just after a line delimiter. At a file
      // boundary it can also point at an unterminated tail, which must be
      // discarded exactly as it would be on the first page.
      let firstByte = !skip;
      let bytes = [];
      let lineEnd = pos;
      const takeLine = () => {
        if (!skip && bytes.length) {
          try {
            const parsed = JSON.parse(Buffer.from(bytes.reverse()).toString('utf8'));
            if (!validateEvent(parsed)) events.push(parsed);
          } catch { /* A malformed record cannot stop the rest of a page. */ }
        }
        bytes = [];
        skip = false;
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
            if (byte !== 10) skip = true;
          }
          if (byte === 10) {
            if (bytes.length || skip) takeLine();
            lineEnd = pos + 1;
            if (events.length >= limit) return { events, cursor: encode(file, pos + 1), scannedBytes };
          } else if (!skip) {
            bytes.push(byte);
            if (bytes.length > maxLineBytes) { bytes = []; skip = true; }
          }
        }
      }
      if (pos === 0) {
        takeLine();
        if (events.length >= limit && fi + 1 < files.length) {
          const next = files[fi + 1];
          const nextFd = openSync(join(dir, next), 'r');
          try { return { events, cursor: encode(next, fstatSync(nextFd).size), scannedBytes }; }
          finally { closeSync(nextFd); }
        }
      } else {
        // Retry a short partial line at its boundary on the next page. If it
        // cannot fit in the budget, skip it incrementally to guarantee progress.
        const retry = !skip && lineEnd - pos < maxBytes;
        return { events, cursor: encode(file, retry ? lineEnd : pos, !retry && (skip || bytes.length > 0)), scannedBytes };
      }
      position = null;
    } finally {
      closeSync(fd);
    }
    if (scannedBytes >= maxBytes && fi + 1 < files.length) {
      const next = files[fi + 1];
      const nextFd = openSync(join(dir, next), 'r');
      try { return { events, cursor: encode(next, fstatSync(nextFd).size), scannedBytes }; }
      finally { closeSync(nextFd); }
    }
  }
  return { events, cursor: null, scannedBytes };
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
    const events = tailEvents(dir, {
      type: args.type,
      agent: args.agent,
      since: args.since,
      limit: args.limit ? parseInt(args.limit, 10) : 20,
    });
    for (const e of events) console.log(JSON.stringify(e));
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
