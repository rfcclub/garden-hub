// ghub-log contract tests - issue #72, change event-log-contract-72.
// Run: node --test tools/ghub-log-contract.test.mjs
//
// Scenarios EVL-001..EVL-019 of
// openspec/changes/event-log-contract-72/specs/event-log-contract-72/spec.md:
// one definition of a valid record, shared by the writer, the pre-flight check
// and every reader. The ceiling is 4096 bytes on the serialized UTF-8 line,
// the newline delimiter not counted, defined once as MAX_EVENT_LINE_BYTES.
//
// The contract the scenarios pin down (names the surfaces must carry):
//   log.MAX_EVENT_LINE_BYTES          4096, the one shared ceiling
//   log.preflightEvent(ev)            null, or the message appendEvent throws
//   readEventsDetailed(dir, {maxTotalBytes})
//       -> { records, unreadable, dropped: {invalid, oversized, truncated},
//            incomplete_reasons }
//   pageEvents(...)                   -> { events, cursor, scannedBytes,
//                                         dropped, incomplete_reasons }
//   /api/events                       -> { ..., dropped, incomplete_reasons }
//   ghub-log tail                     -> validated records on stdout, the
//                                        count and the reason on stderr

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, statSync, lstatSync, symlinkSync, mkdirSync, unlinkSync, utimesSync, lutimesSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as log from './ghub-log.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { createEventLogSessionSource, readSessions } from './ghub-sessions.mjs';

const LOG_PATH = fileURLToPath(new URL('./ghub-log.mjs', import.meta.url));
const TS = '2026-12-15T12:00:00.000Z';
const MONTH_FILE = 'events-2026-12.jsonl';
const CEILING = 4096;
// One character, three UTF-8 bytes: a character count and a byte count differ.
const THREE_BYTE_CHAR = '\u1EBF';

const storeDir = () => mkdtempSync(join(tmpdir(), 'ghub-evl-'));

const lineBytes = (ev) => Buffer.byteLength(JSON.stringify(ev), 'utf8');

// An event whose serialized line is exactly `bytes` UTF-8 bytes without its newline.
function eventWithBytes(bytes, { type = 'HEARTBEAT', instance_id, marker = '' } = {}) {
  const ev = log.buildEvent({
    type,
    agent: 'agent-a',
    ts: TS,
    ...(instance_id ? { instance_id } : {}),
    payload: { text: '' },
  });
  const envelope = lineBytes(ev);
  const room = bytes - envelope;
  assert.ok(room >= marker.length, `the envelope alone is ${envelope} bytes`);
  ev.payload.text = marker + 'x'.repeat(room - marker.length);
  assert.equal(lineBytes(ev), bytes);
  return ev;
}

// The same boundary reached with 3-byte characters: fewer characters than bytes.
function multibyteEvent(bytes) {
  const ev = log.buildEvent({ type: 'HEARTBEAT', agent: 'agent-a', ts: TS, payload: { text: '' } });
  const room = bytes - lineBytes(ev);
  const pad = room % 3;
  ev.payload.text = 'x'.repeat(pad) + THREE_BYTE_CHAR.repeat((room - pad) / 3);
  assert.equal(lineBytes(ev), bytes);
  assert.ok([...ev.payload.text].length < bytes, 'a character count is not a byte count');
  return ev;
}

function validEvent() {
  return log.buildEvent({ type: 'HEARTBEAT', agent: 'agent-a', ts: TS, payload: { text: 'ok' } });
}

// The schema-invalid line measured on the issue: valid JSON, no validatable field.
const INVALID_LINE = JSON.stringify({
  event_id: 'x',
  ts: 'nope',
  type: 'NOT_A_TYPE',
  agent_id: '',
  payload: {},
});

function rawStore(lines) {
  const dir = storeDir();
  writeFileSync(join(dir, MONTH_FILE), lines.map((line) => line + '\n').join(''));
  return dir;
}

// One valid record, one schema-invalid line, one oversized record.
function mixedStore() {
  const valid = validEvent();
  const oversized = JSON.stringify(eventWithBytes(CEILING + 1));
  return { valid, oversized, dir: rawStore([JSON.stringify(valid), INVALID_LINE, oversized]) };
}

// A surface that withholds records says why. A missing field is a failure,
// not an empty answer, so the shape is asserted before the reason is read.
function reasonsOf(result) {
  assert.ok(
    Array.isArray(result.incomplete_reasons),
    'the result carries incomplete_reasons instead of certifying completeness',
  );
  return result.incomplete_reasons;
}

// --- EVL-001..003: one ceiling, measured in bytes, delimiter outside it -----

test('EVL-001: an ASCII line at the ceiling is accepted and one byte more is rejected', () => {
  const accepted = storeDir();
  log.appendEvent(accepted, eventWithBytes(CEILING));
  const tail = log.createEventLogTailReader(accepted).read();
  assert.equal(tail.records.length, 1);
  assert.equal(tail.unreadable, 0);
  assert.equal(log.pageEvents(accepted).events.length, 1);
  const detailed = log.readEventsDetailed(accepted);
  assert.equal(detailed.records.length, 1);
  assert.equal(detailed.unreadable, 0);

  const rejected = storeDir();
  assert.throws(() => log.appendEvent(rejected, eventWithBytes(CEILING + 1)), /\b4097\b/);
  assert.deepEqual(readdirSync(rejected), [], 'a rejected event writes nothing');

  // A record that is already in the store is counted, never repaired.
  const historical = rawStore([JSON.stringify(eventWithBytes(CEILING + 1))]);
  const historicalTail = log.createEventLogTailReader(historical).read();
  assert.equal(historicalTail.records.length, 0);
  assert.ok(historicalTail.unreadable > 0);
  const historicalPage = log.pageEvents(historical);
  assert.equal(historicalPage.events.length, 0);
  assert.ok(historicalPage.dropped > 0);
  const historicalDetailed = log.readEventsDetailed(historical);
  assert.equal(historicalDetailed.records.length, 0);
  assert.ok(historicalDetailed.unreadable > 0);
});

test('EVL-002: a multi-byte payload reaches the ceiling by bytes, not characters', () => {
  const accepted = storeDir();
  log.appendEvent(accepted, multibyteEvent(CEILING));
  assert.equal(log.pageEvents(accepted).events.length, 1);
  assert.equal(log.createEventLogTailReader(accepted).read().records.length, 1);

  const over = multibyteEvent(CEILING + 3); // exactly one 3-byte character more
  assert.ok([...over.payload.text].length < CEILING);
  const rejected = storeDir();
  assert.throws(() => log.appendEvent(rejected, over), (error) => {
    assert.match(error.message, /\b4099\b/, 'the message names the serialized size');
    assert.match(error.message, /\b4096\b/, 'the message names the limit');
    return true;
  });
  assert.deepEqual(readdirSync(rejected), []);
});

test('EVL-003: the newline delimiter is outside the ceiling', () => {
  assert.equal(log.MAX_EVENT_LINE_BYTES, CEILING, 'the ceiling is defined once and exported');
  const dir = storeDir();
  log.appendEvent(dir, eventWithBytes(CEILING));
  const onDisk = readFileSync(join(dir, MONTH_FILE));
  assert.equal(onDisk.length, CEILING + 1, 'the terminating newline is a 4097th byte on disk');
  assert.equal(onDisk[CEILING], 0x0a);
  assert.equal(log.createEventLogTailReader(dir).read().records.length, 1);
  assert.equal(log.pageEvents(dir).events.length, 1);
  assert.equal(log.readEventsDetailed(dir).records.length, 1);
  // One byte past the ceiling of the line, not of the line plus its delimiter.
  assert.throws(() => log.appendEvent(storeDir(), eventWithBytes(CEILING + 1)), /\b4097\b/);
});

// --- EVL-004..006: rejection at write time, before the caller's own effect --

test('EVL-004: append rejects an over-limit event and writes no bytes', () => {
  const dir = join(storeDir(), 'nested');
  const ev = eventWithBytes(CEILING + 1, { marker: 'MARKER-004' });
  assert.throws(() => log.appendEvent(dir, ev), (error) => {
    assert.match(error.message, /\b4097\b/, 'the message names the serialized size');
    assert.match(error.message, /\b4096\b/, 'the message names the limit');
    assert.equal(error.message.includes('MARKER-004'), false, 'the payload is not echoed');
    return true;
  });
  assert.equal(existsSync(dir), false, 'a rejected event creates no directory and no file');
});

test('EVL-005: pre-flight and append agree, including a mutation between them', () => {
  assert.equal(typeof log.preflightEvent, 'function', 'ghub-log exports the pre-flight check');

  const accepted = storeDir();
  const atLimit = eventWithBytes(CEILING);
  assert.equal(log.preflightEvent(atLimit), null, 'the pre-flight accepts a line at the ceiling');
  log.appendEvent(accepted, atLimit);
  assert.equal(log.readEventsDetailed(accepted).records.length, 1);

  const over = eventWithBytes(CEILING + 1);
  const verdict = log.preflightEvent(over);
  assert.equal(typeof verdict, 'string', 'the pre-flight refuses an over-limit event');
  const rejected = storeDir();
  let thrown;
  try {
    log.appendEvent(rejected, over);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'append refuses what the pre-flight refuses');
  assert.equal(thrown.message, verdict, 'pre-flight and append give the same answer');
  assert.deepEqual(readdirSync(rejected), []);

  // A caller can mutate the object after a passing pre-flight.
  const mutated = eventWithBytes(CEILING);
  assert.equal(log.preflightEvent(mutated), null);
  mutated.payload.text += 'x';
  const afterMutation = storeDir();
  assert.throws(() => log.appendEvent(afterMutation, mutated), /\b4097\b/);
  assert.deepEqual(readdirSync(afterMutation), []);
});

test('EVL-006: the rejection message never carries the payload', () => {
  const marker = 'pay-load-marker-do-not-echo-72';
  const ev = log.buildEvent({
    type: 'INSIGHT_PROPOSED',
    agent: 'agent-a',
    ts: TS,
    payload: { text: marker + 'x'.repeat(CEILING) },
  });
  const size = lineBytes(ev);
  assert.ok(size > CEILING);
  assert.throws(() => log.appendEvent(storeDir(), ev), (error) => {
    assert.ok(error.message.includes(String(size)), 'the message names the serialized size');
    assert.match(error.message, /\b4096\b/, 'the message names the limit');
    assert.equal(error.message.includes(marker), false, 'the refused payload is not put in logs');
    return true;
  });
});

// --- EVL-007..008: the readers agree, and the CLI stops certifying ---------

test('EVL-007: three read paths agree on a mixed store', () => {
  const { valid, dir } = mixedStore();

  const tail = log.createEventLogTailReader(dir).read();
  assert.equal(tail.records.length, 1);
  assert.equal(tail.records[0].event_id, valid.event_id);
  assert.equal(tail.unreadable, 2);

  const page = log.pageEvents(dir);
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].event_id, valid.event_id);
  assert.equal(page.dropped, 2, 'the paged path counts what it did not return');
  assert.ok(reasonsOf(page).includes('oversized-record'));
  assert.ok(reasonsOf(page).includes('invalid-record'));

  const detailed = log.readEventsDetailed(dir);
  assert.equal(detailed.records.length, 1);
  assert.equal(detailed.records[0].event_id, valid.event_id);
  assert.equal(detailed.unreadable, 2, 'the detailed path counts what it did not return');
  assert.equal(detailed.dropped.oversized, 1);
  assert.equal(detailed.dropped.invalid, 1);
});

test('EVL-008: the CLI tail reports the count instead of printing unvalidated lines', () => {
  const { valid, dir } = mixedStore();
  const run = spawnSync(process.execPath, [LOG_PATH, 'tail'], {
    encoding: 'utf8',
    env: { ...process.env, GHUB_EVENTS_DIR: dir, GHUB_QUIET: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  const printed = run.stdout.split('\n').filter(Boolean);
  assert.equal(printed.length, 1, 'only validated records reach stdout');
  assert.equal(JSON.parse(printed[0]).event_id, valid.event_id);
  assert.ok(run.stderr.trim().length > 0, 'the CLI does not certify completeness silently');
  assert.match(run.stderr, /\b2\b/, 'the count of withheld records');
  assert.match(run.stderr, /oversized/i);
});

// --- EVL-009..013: the paged path reports a loss and its reason ------------

test('EVL-009: a dropped record in the range is reported with its reason', () => {
  const { dir } = mixedStore();
  const page = log.pageEvents(dir, { limit: 50, maxBytes: 65536 });
  assert.equal(page.events.length, 1);
  assert.equal(page.dropped, 2);
  assert.ok(reasonsOf(page).includes('oversized-record'));
  assert.ok(reasonsOf(page).includes('invalid-record'));
  assert.equal(page.scannedBytes, statSync(join(dir, MONTH_FILE)).size, 'the byte budget still covers the range');
});

test('EVL-010: unfinished trailing write and oversized record stay distinguishable', () => {
  const unfinishedDir = storeDir();
  writeFileSync(
    join(unfinishedDir, MONTH_FILE),
    JSON.stringify(validEvent()) + '\n' + JSON.stringify(validEvent()), // no terminating newline
  );
  const unfinished = log.pageEvents(unfinishedDir);
  assert.equal(unfinished.events.length, 1);
  assert.ok(reasonsOf(unfinished).includes('unfinished-write'));
  assert.equal(reasonsOf(unfinished).includes('oversized-record'), false);

  const oversizedDir = rawStore([JSON.stringify(eventWithBytes(CEILING + 1))]);
  const oversized = log.pageEvents(oversizedDir);
  assert.equal(oversized.events.length, 0);
  assert.ok(reasonsOf(oversized).includes('oversized-record'));
  assert.equal(reasonsOf(oversized).includes('unfinished-write'), false);
});

test('EVL-011: a record that spans a page boundary is counted once', () => {
  const valid = validEvent();
  const dir = rawStore([JSON.stringify(valid), JSON.stringify(eventWithBytes(CEILING + 1))]);
  let cursor = null;
  let events = 0;
  let dropped = 0;
  let pages = 0;
  do {
    const page = log.pageEvents(dir, { maxBytes: 2048, chunkBytes: 512, cursor });
    assert.ok(Number.isSafeInteger(page.dropped) && page.dropped >= 0, 'every page says how many it dropped');
    dropped += page.dropped;
    events += page.events.length;
    cursor = page.cursor;
    pages += 1;
    assert.ok(pages <= 20, 'the page sequence must terminate');
  } while (cursor);
  assert.ok(pages > 1, 'the record really was read across a page boundary');
  assert.equal(events, 1);
  assert.equal(dropped, 1, 'the spanning record counts once over the sequence, not once per page');
});

test('EVL-012: a page cut short is not indistinguishable from an empty range', () => {
  const dir = rawStore([JSON.stringify(validEvent())]);
  const page = log.pageEvents(dir, { maxBytes: 16, chunkBytes: 16 });
  assert.equal(page.events.length, 0);
  assert.ok(page.dropped > 0, 'a page that could not hold one record says so');
  assert.ok(reasonsOf(page).includes('page-cut-short'), 'and names the cause');
});

test('EVL-013: the events endpoint reports the loss it scanned', async () => {
  const { dir } = mixedStore();
  const server = createDashboardServer({ eventsDir: dir });
  const socketPath = join(storeDir(), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try {
    const res = await new Promise((resolve, reject) => {
      const req = request({ socketPath, path: '/api/events', headers: { host: '127.0.0.1:7000' } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 200);
    const page = JSON.parse(res.body);
    assert.equal(page.source, 'available');
    assert.equal(page.events.length, 1);
    assert.equal(page.dropped, 2, 'the endpoint carries the dropped count next to events and next');
    assert.ok(reasonsOf(page).includes('oversized-record'));
    assert.ok(reasonsOf(page).includes('invalid-record'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- EVL-014..015: a total-bytes bound for the detailed read path ----------

test('EVL-014: the total bound stops the detailed read and says so', () => {
  const dir = storeDir();
  const total = 200;
  for (let i = 0; i < total; i += 1) log.appendEvent(dir, eventWithBytes(512));
  assert.equal(log.readEventsDetailed(dir).records.length, total, 'the default bound holds this store');

  const bounded = log.readEventsDetailed(dir, { maxTotalBytes: 4096 });
  assert.ok(bounded.records.length > 0 && bounded.records.length < total, 'the bound stops the read');
  assert.ok(reasonsOf(bounded).includes('truncated'), 'and marks the result incomplete');
  assert.equal(
    bounded.records.length + bounded.dropped.truncated,
    total,
    'the number of records it did not read is reported, not silently dropped',
  );
});

test('EVL-015: a per-record oversize is not reported as a total-bound truncation', () => {
  const { dir } = mixedStore();
  const detailed = log.readEventsDetailed(dir, { maxTotalBytes: 1024 * 1024 });
  assert.equal(detailed.records.length, 1);
  assert.equal(detailed.dropped.oversized, 1);
  assert.equal(detailed.dropped.invalid, 1);
  assert.equal(detailed.dropped.truncated, 0);
  assert.equal(reasonsOf(detailed).includes('truncated'), false);
  assert.ok(reasonsOf(detailed).includes('oversized-record'));
});

// --- EVL-016..018: historical records are counted, never repaired ----------

test('EVL-016: the source file is unchanged after a read', () => {
  const { dir } = mixedStore();
  const file = join(dir, MONTH_FILE);
  const before = readFileSync(file);

  const detailed = log.readEventsDetailed(dir);
  log.readEvents(dir);
  log.createEventLogTailReader(dir).read();
  log.pageEvents(dir);
  log.tailEvents(dir);
  const cli = spawnSync(process.execPath, [LOG_PATH, 'tail'], {
    encoding: 'utf8',
    env: { ...process.env, GHUB_EVENTS_DIR: dir, GHUB_QUIET: '1' },
  });
  assert.equal(cli.status, 0, cli.stderr);

  assert.equal(detailed.unreadable, 2, 'the store really did hold dropped records');
  assert.ok(readFileSync(file).equals(before), 'no read rewrites, truncates or deletes the store');
});

test('EVL-017: a session whose only record was dropped has no row', async () => {
  const dropped = eventWithBytes(CEILING + 1, { type: 'SESSION_STARTED', instance_id: 'session-dropped-only' });
  const dir = rawStore([JSON.stringify(dropped)]);
  const page = await readSessions({
    sessionSource: createEventLogSessionSource({ dir }),
    now: Date.parse(TS),
    staleAfterSeconds: 900,
  });
  assert.deepEqual(page.sessions, [], 'no session is invented from a dropped record');
  assert.equal(page.complete, false);
  assert.ok(reasonsOf(page).includes('unreadable-record'), 'the loss is named at page level');
});

test('EVL-018: a dropped line with no validatable session id is not turned into a row', async () => {
  const dropped = JSON.stringify({
    event_id: 'x',
    ts: 'nope',
    type: 'SESSION_STARTED',
    agent_id: '',
    instance_id: '',
    payload: {},
  });
  const dir = rawStore([dropped]);
  const page = await readSessions({
    sessionSource: createEventLogSessionSource({ dir }),
    now: Date.parse(TS),
    staleAfterSeconds: 900,
  });
  assert.deepEqual(page.sessions, [], 'no `unknown` row is synthesised from an unusable record');
  assert.equal(page.complete, false);
  assert.ok(reasonsOf(page).includes('unreadable-record'), 'the page-level reason names the loss');
});

// --- EVL-019: no unvalidated surface is presented as confirmed events ------

test('EVL-019: readEvents no longer returns records the bounded readers reject', () => {
  const { valid, dir } = mixedStore();
  assert.deepEqual(log.readEvents(dir).map((event) => event.event_id), [valid.event_id]);
  assert.deepEqual(log.tailEvents(dir).map((event) => event.event_id), [valid.event_id]);
  const detailed = log.readEventsDetailed(dir);
  assert.equal(detailed.unreadable, 2, 'the count is available from the detailed reader');
});

// --- EVL-020..022: a bound that cannot hold one record, and no reader
// follows a link -----------------------------------------------------------

test('EVL-020: a bound smaller than one record still marks the read incomplete', () => {
  const dir = storeDir();
  const ev = eventWithBytes(512);
  log.appendEvent(dir, ev);
  const bytes = lineBytes(ev);

  // The bound cannot be honoured: the newest record alone is larger than it.
  // The record is still returned whole - a tail stays a tail - and the read
  // says the bound was passed instead of reporting a complete read that held
  // more than the bound allowed.
  const over = log.readEventsDetailed(dir, { maxTotalBytes: bytes - 1 });
  assert.deepEqual(over.records.map((record) => record.event_id), [ev.event_id], 'the newest record is kept whole');
  assert.equal(over.overBound, true, 'the read says the record it kept alone passed the bound');
  assert.ok(reasonsOf(over).includes('truncated'), 'reaching the bound marks the result incomplete');
  assert.equal(over.dropped.truncated, 0, 'nothing was withheld, so the count is not inflated');

  // Control: a bound that holds the record is not called over-bound, so the
  // marker means the bound was passed and not merely reached.
  const fits = log.readEventsDetailed(dir, { maxTotalBytes: bytes });
  assert.equal(fits.overBound, false);
  assert.equal(reasonsOf(fits).includes('truncated'), false);
  assert.deepEqual(fits.records.map((record) => record.event_id), [ev.event_id]);
});

test('EVL-021: the detailed reader does not follow a link or read a non-regular file', () => {
  // stat() follows the link, so isFile() is true for a link whose target is a
  // legitimate log; lstat() is the check that cannot be fooled.
  const outside = rawStore([JSON.stringify(validEvent())]);
  const mine = validEvent();
  const dir = rawStore([JSON.stringify(mine)]);
  const link = join(dir, 'events-2026-11.jsonl');
  symlinkSync(join(outside, MONTH_FILE), link);
  mkdirSync(join(dir, 'events-2026-10.jsonl')); // a directory with a log name
  assert.equal(statSync(link).isFile(), true, 'stat follows the link');
  assert.equal(lstatSync(link).isFile(), false, 'lstat does not');

  const detailed = log.readEventsDetailed(dir);
  assert.deepEqual(detailed.records.map((record) => record.event_id), [mine.event_id], 'the link was not read');
  assert.equal(detailed.dropped.not_regular, 2, 'both entries are reported, not silently skipped');
  assert.ok(detailed.unreadable > 0, 'a caller checking only unreadable cannot certify this read');
  assert.ok(reasonsOf(detailed).includes('not-regular-file'));
  // readEvents and tailEvents are the same read.
  assert.deepEqual(log.readEvents(dir).map((record) => record.event_id), [mine.event_id]);
  assert.deepEqual(log.tailEvents(dir).map((record) => record.event_id), [mine.event_id]);

  // A log read a moment ago and then replaced by a link is not read either:
  // the check is on the name, not on anything cached from the earlier read.
  unlinkSync(join(dir, MONTH_FILE));
  symlinkSync(join(outside, MONTH_FILE), join(dir, MONTH_FILE));
  assert.deepEqual(log.readEventsDetailed(dir).records, [], 'the swapped link was read');

  // Control: a log that is simply gone is not an omission. If this reports a
  // skipped entry, the count has stopped meaning anything.
  const gone = rawStore([JSON.stringify(validEvent())]);
  unlinkSync(join(gone, MONTH_FILE));
  const empty = log.readEventsDetailed(gone);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.dropped.not_regular, 0);
  assert.deepEqual(reasonsOf(empty), []);
});

test('EVL-022: the paged reader does not follow a link or read a non-regular file', () => {
  const outside = rawStore([JSON.stringify(validEvent())]);
  const mine = validEvent();
  const dir = rawStore([JSON.stringify(mine)]);
  symlinkSync(join(outside, MONTH_FILE), join(dir, 'events-2026-11.jsonl'));
  mkdirSync(join(dir, 'events-2026-10.jsonl'));

  const page = log.pageEvents(dir);
  assert.deepEqual(page.events.map((event) => event.event_id), [mine.event_id], 'the link was not read');
  assert.equal(page.dropped, 2, 'both entries are reported in the dropped count');
  assert.ok(reasonsOf(page).includes('not-regular-file'));
  assert.equal(page.cursor, null, 'the page sequence terminates');

  // The same across a page boundary: a log the sequence has not read yet is
  // swapped for a link between two pages, and the page that reaches it must
  // neither read the link nor leave the entry out of its count.
  const swapped = storeDir();
  const first = validEvent();
  const second = validEvent();
  writeFileSync(join(swapped, 'events-2026-12.jsonl'), JSON.stringify(first) + '\n');
  writeFileSync(join(swapped, 'events-2026-11.jsonl'), JSON.stringify(second) + '\n');
  utimesSync(join(swapped, 'events-2026-12.jsonl'), new Date('2026-12-15T12:00:00Z'), new Date('2026-12-15T12:00:00Z'));
  utimesSync(join(swapped, 'events-2026-11.jsonl'), new Date('2026-11-15T12:00:00Z'), new Date('2026-11-15T12:00:00Z'));

  const head = log.pageEvents(swapped, { limit: 1 });
  assert.deepEqual(head.events.map((event) => event.event_id), [first.event_id]);
  assert.ok(head.cursor, 'there is a second page to read');
  unlinkSync(join(swapped, 'events-2026-11.jsonl'));
  symlinkSync(join(outside, MONTH_FILE), join(swapped, 'events-2026-11.jsonl'));
  // The link is stamped with the mtime of the log it replaced, so the cursor
  // still points at that name: the page that reaches it is the one that has to
  // refuse it.
  lutimesSync(join(swapped, 'events-2026-11.jsonl'), new Date('2026-11-15T12:00:00Z'), new Date('2026-11-15T12:00:00Z'));

  const tail = log.pageEvents(swapped, { limit: 1, cursor: head.cursor });
  assert.deepEqual(tail.events, [], 'the swapped link was read');
  assert.equal(tail.dropped, 1, 'the entry was left out of the count');
  assert.ok(reasonsOf(tail).includes('not-regular-file'));
  assert.equal(tail.cursor, null, 'the page sequence terminates');
});
