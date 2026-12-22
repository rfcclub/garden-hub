// Bounded tail read behind /api/sessions (issue #67).
// Run: node --test tools/ghub-log-tail.test.mjs
//
// The reader has two promises worth pinning: a request must not cost the age
// of the log, and a windowed answer must say it is a window. The first is
// tested by corrupting bytes the reader already consumed (a re-read would see
// them, an incremental read cannot), not by timing, so the test does not
// weaken on a fast or a slow machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, rmSync, utimesSync, mkdtempSync, writeFileSync, appendFileSync, openSync, writeSync, closeSync, symlinkSync, unlinkSync, statSync, lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createEventLogTailReader, readEventsDetailed } from './ghub-log.mjs';
import { createEventLogSessionSource, projectSessions, readSessions } from './ghub-sessions.mjs';

function event({ type = 'HEARTBEAT', ts, instance_id = 's-1', payload = {} } = {}) {
  return {
    event_id: randomUUID(),
    ts,
    type,
    agent_id: 'agent-one',
    payload,
    ...(instance_id === undefined ? {} : { instance_id }),
  };
}

function store(name, events, stamp = '2026-12') {
  const dir = mkdtempSync(join(tmpdir(), `ght-${name}-`));
  writeFileSync(join(dir, `events-${stamp}.jsonl`), events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
  return dir;
}

test('TAIL-1: a log that fits the window reads the same records as the whole read', () => {
  const events = [1, 2, 3, 4, 5].map((n) => event({ ts: `2026-12-0${n}T00:00:00.000Z`, instance_id: `s-${n}` }));
  const dir = store('whole', events);
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  const answer = reader.read();
  assert.equal(answer.windowed, false);
  assert.deepEqual(answer.records, readEventsDetailed(dir).records);
  assert.equal(answer.unreadable, 0);
});

test('TAIL-2: after the first read only appended bytes are read', () => {
  const events = [1, 2, 3, 4, 5].map((n) => event({ ts: `2026-12-0${n}T00:00:00.000Z`, instance_id: `s-${n}` }));
  const dir = store('append', events);
  const file = join(dir, 'events-2026-12.jsonl');
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  assert.equal(reader.read().records.length, 5);

  // Corrupt the first bytes already consumed. They keep their length, so the
  // size is unchanged and the append below is the only change the reader sees.
  // A reader that re-read the file would report this line unreadable.
  const fd = openSync(file, 'r+');
  try { writeSync(fd, Buffer.from('{"not":"a valid event"}'.padEnd(10, ' ').slice(0, 10)), 0, 10, 0); }
  finally { closeSync(fd); }

  appendFileSync(file, JSON.stringify(event({ ts: '2026-12-06T00:00:00.000Z', instance_id: 's-6' })) + '\n');
  const after = reader.read();
  assert.equal(after.unreadable, 0, 'a consumed line must not be re-read');
  assert.equal(after.records.length, 6);
  assert.equal(after.records.at(-1).instance_id, 's-6');
  assert.equal(after.windowed, false);
});

test('TAIL-3: a history longer than the window reports a window and keeps the newest records', () => {
  const events = [];
  for (let n = 0; n < 400; n++) events.push(event({ ts: '2026-12-01T00:00:00.000Z', instance_id: `s-${n % 20}` }));
  const dir = store('window', events);
  const reader = createEventLogTailReader(dir, { maxBytes: 8192 });
  const answer = reader.read();
  assert.equal(answer.windowed, true, 'unread bytes must be reported, not absorbed');
  assert.ok(answer.records.length > 0 && answer.records.length < 400);
  // The newest record is the one a list of sessions actually needs.
  assert.equal(answer.records.at(-1).instance_id, 's-19');
  assert.equal(answer.unreadable, 0);
  // Every returned line is a whole record: a window that starts mid-line must
  // not produce a truncated one.
  for (const record of answer.records) {
    assert.match(record.event_id, /^[0-9a-f-]{36}$/);
    assert.equal(typeof record.ts, 'string');
  }
});

test('TAIL-4: the same answer is returned while the log does not change', () => {
  const events = [1, 2, 3].map((n) => event({ ts: `2026-12-0${n}T00:00:00.000Z` }));
  const dir = store('idem', events);
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  const first = reader.read();
  const second = reader.read();
  assert.deepEqual(second.records, first.records);
  assert.equal(second.windowed, first.windowed);
});

test('TAIL-5: a truncated or replaced file is re-read instead of served from the cache', () => {
  const dir = store('rewrite', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'old' })]);
  const file = join(dir, 'events-2026-12.jsonl');
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  assert.equal(reader.read().records.length, 1);
  writeFileSync(file, [event({ ts: '2026-12-02T00:00:00.000Z', instance_id: 'new' }), event({ ts: '2026-12-03T00:00:00.000Z', instance_id: 'newer' })]
    .map((ev) => JSON.stringify(ev)).join('\n') + '\n');
  const after = reader.read();
  assert.deepEqual(after.records.map((ev) => ev.instance_id), ['new', 'newer']);
});

test('TAIL-6: a corrupt line is counted, and a non-regular file in the store is not read', () => {
  const dir = store('corrupt', [event({ ts: '2026-12-01T00:00:00.000Z' })]);
  appendFileSync(join(dir, 'events-2026-12.jsonl'), 'not json at all\n');
  symlinkSync('/dev/zero', join(dir, 'events-2026-11.jsonl'));
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  const answer = reader.read();
  assert.equal(answer.unreadable, 1);
  assert.equal(answer.records.length, 1);
});

test('TAIL-7: a windowed page says why it is not complete', () => {
  const events = [];
  for (let n = 0; n < 200; n++) events.push(event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'active' }));
  // A session whose only record is old enough to fall before the window.
  events.unshift(event({ type: 'SESSION_ENDED', ts: '2026-12-01T00:00:00.000Z', instance_id: 'idle' }));
  const dir = store('page', events);
  const source = createEventLogSessionSource({ dir, windowBytes: 4096 });
  const page = projectSessions({
    records: source.read().records,
    observedAt: new Date().toISOString(),
    now: new Date('2026-12-01T00:00:30.000Z'),
    windowed: source.read().windowed,
  });
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('windowed-read'));
});

test('TAIL-8: readSessions carries the window through the adapter', async () => {
  const events = [];
  for (let n = 0; n < 200; n++) events.push(event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'active' }));
  const dir = store('adapter', events);
  const source = createEventLogSessionSource({ dir, windowBytes: 4096 });
  const page = await readSessions({ sessionSource: source, now: new Date('2026-12-01T00:00:30.000Z') });
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('windowed-read'));
  assert.ok(page.sessions.length > 0);
});

test('TAIL-9: a link to a regular file is not read, and dropping it is not silent', () => {
  // stat() follows the link, so isFile() is true for a link to a regular file;
  // lstat() is the check that cannot be fooled. A link planted in the store
  // must not become a read, even when its target is a legitimate log.
  const outside = store('link-target', [1, 2, 3].map((n) =>
    event({ ts: `2026-12-0${n}T00:00:00.000Z`, instance_id: `other-${n}` })));
  const dir = store('link', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'real' })]);
  symlinkSync(join(outside, 'events-2026-12.jsonl'), join(dir, 'events-2026-11.jsonl'));
  assert.equal(statSync(join(dir, 'events-2026-11.jsonl')).isFile(), true, 'stat follows the link');
  assert.equal(lstatSync(join(dir, 'events-2026-11.jsonl')).isFile(), false, 'lstat does not');

  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  const first = reader.read();
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].instance_id, 'real');

  // The same must hold when the link replaces a file the reader already read:
  // the cached entry has to go, and the read must not throw.
  const dir2 = store('link-cached', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'kept' })]);
  writeFileSync(join(dir2, 'events-2026-11.jsonl'),
    [1, 2].map((n) => JSON.stringify(event({ ts: `2026-11-0${n}T00:00:00.000Z`, instance_id: `old-${n}` }))).join('\n') + '\n');
  const reader2 = createEventLogTailReader(dir2, { maxBytes: 1024 * 1024 });
  assert.equal(reader2.read().records.length, 3);
  unlinkSync(join(dir2, 'events-2026-11.jsonl'));
  symlinkSync(join(outside, 'events-2026-12.jsonl'), join(dir2, 'events-2026-11.jsonl'));
  const after = reader2.read();
  assert.deepEqual(after.records.map((r) => r.instance_id), ['kept']);
  // The title promised the drop is not silent; without this assertion it was.
  assert.equal(after.windowed, true, 'the replaced log was dropped without a word');
});

test('TAIL-10: an append larger than the window is not read whole', () => {
  // The append path allocates the delta before it trims, so an unbounded delta
  // is an unbounded allocation. Past the cap the reader must fall back to the
  // bounded tail: the discriminator is the unreadable counter, which is not
  // trimmed and therefore reports how many bytes were actually parsed.
  const cap = 64 * 1024;
  const dir = store('bigappend', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'warm' })]);
  const reader = createEventLogTailReader(dir, { maxBytes: cap });
  assert.equal(reader.read().records.length, 1);

  const garbage = 'x'.repeat(60);
  const lines = 100000; // ~6 MB, far past the 64 KiB cap
  appendFileSync(join(dir, 'events-2026-12.jsonl'), (garbage + '\n').repeat(lines));
  const answer = reader.read();
  assert.ok(answer.unreadable > 0);
  assert.ok(answer.unreadable < lines / 10,
    `parsed ${answer.unreadable} lines: the whole ${lines}-line append was read, not the window`);
  assert.equal(answer.windowed, true);

  // A control: an append that fits the cap is still read incrementally, so the
  // bound did not turn the cheap path off.
  const dir2 = store('smallappend', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'warm' })]);
  const reader2 = createEventLogTailReader(dir2, { maxBytes: cap });
  assert.equal(reader2.read().records.length, 1);
  appendFileSync(join(dir2, 'events-2026-12.jsonl'),
    JSON.stringify(event({ ts: '2026-12-02T00:00:00.000Z', instance_id: 'appended' })) + '\n');
  const small = reader2.read();
  assert.equal(small.records.length, 2);
  assert.equal(small.windowed, false);
});

test('TAIL-11: a shrink that keeps the consumed prefix is probed, not served stale', () => {
  // size < consumedTo is caught, but a file that shrank to a size still at or
  // past consumedTo is not: that is exactly what truncating a trailing partial
  // line leaves behind. The prefix the reader holds can have been rewritten in
  // that same edit, and size alone cannot tell an append from a rewrite.
  const shortA = JSON.stringify(event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'AAA' }));
  const shortB = JSON.stringify(event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'B' }));
  assert.equal(shortB.length, shortA.length - 2, 'the replacement record is shorter, as the test assumes');

  const dir = mkdtempSync(join(tmpdir(), 'ght-shrink-'));
  const file = join(dir, 'events-2026-12.jsonl');
  // A complete line plus a record in flight: consumedTo < size.
  writeFileSync(file, shortA + '\n' + '{"x');
  const reader = createEventLogTailReader(dir, { maxBytes: 1024 * 1024 });
  const first = reader.read();
  assert.deepEqual(first.records.map((r) => r.instance_id), ['AAA']);

  // Rewritten in place to a different record of a shorter total size, still at
  // or past the old consumedTo. Nothing here is an append.
  // The new total is exactly the old consumedTo: a size the old code treats as
  // neither growth nor truncation.
  writeFileSync(file, shortB + '\n' + '{"');
  assert.equal(Buffer.byteLength(shortB) + 1 + 2, Buffer.byteLength(shortA) + 1);
  const second = reader.read();
  assert.deepEqual(second.records.map((r) => r.instance_id), ['B'],
    'the reader served the record it had cached from the replaced content');
});

test('TAIL-12: a log skipped because it is not a readable file makes the answer incomplete', () => {
  // Omitting a log-named entry is allowed; omitting it silently is not. A page
  // that cannot say it left something out is claiming completeness it lacks.
  const cold = store('omit-cold', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'only' })]);
  symlinkSync('/dev/zero', join(cold, 'events-2026-11.jsonl'));
  const coldReader = createEventLogTailReader(cold, { maxBytes: 1024 * 1024 });
  const coldAnswer = coldReader.read();
  assert.deepEqual(coldAnswer.records.map((r) => r.instance_id), ['only']);
  assert.equal(coldAnswer.windowed, true, 'a skipped non-regular file was not reported');

  // A directory with a log name is skipped too, and has to be reported.
  const asDir = store('omit-dir', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'only' })]);
  mkdirSync(join(asDir, 'events-2026-11.jsonl'));
  assert.equal(createEventLogTailReader(asDir, { maxBytes: 1024 * 1024 }).read().windowed, true);

  // Control: a log that is simply gone is not an omission. If this reports a
  // window, the flag has stopped meaning anything.
  const gone = store('omit-gone', [event({ ts: '2026-12-01T00:00:00.000Z', instance_id: 'kept' })]);
  const goneReader = createEventLogTailReader(gone, { maxBytes: 1024 * 1024 });
  assert.equal(goneReader.read().windowed, false);
  unlinkSync(join(gone, 'events-2026-12.jsonl'));
  assert.equal(goneReader.read().windowed, false, 'a deleted log was reported as omitted');
});

test('ROT-216: atomic replacement refreshes sessions', async (t) => {
  const ts = '2026-12-01T12:00:00Z';
  const dir = store('rotation', [event({ ts, instance_id: 'old' })]);
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'events-2026-12.jsonl');
  const stamp = Date.parse(ts) / 1000;
  utimesSync(path, stamp, stamp);
  const source = createEventLogSessionSource({ dir, now: () => new Date(ts) });
  const ids = async (sessionSource) => {
    const page = await readSessions({ sessionSource, now: new Date(ts) });
    assert.equal(page.complete, true);
    assert.equal(page.sessions.length, 1);
    return page.sessions.map((row) => row.id);
  };
  const before = await ids(source);
  writeFileSync(path + '.new', JSON.stringify(event({ ts, instance_id: 'new' })) + '\n');
  utimesSync(path + '.new', stamp, stamp);
  renameSync(path + '.new', path);
  const expected = await ids(createEventLogSessionSource({ dir, now: () => new Date(ts) }));
  assert.notDeepEqual(expected, before);
  assert.deepEqual(await ids(source), expected);
});
