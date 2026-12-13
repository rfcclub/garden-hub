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
import { mkdtempSync, writeFileSync, appendFileSync, openSync, writeSync, closeSync, symlinkSync } from 'node:fs';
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
