import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, renameSync, symlinkSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readActivityLogs, summarizeActivity } from './ghub-agent-signal-log.mjs';

const T0 = 1_800_000_000_000;
const rec = (o) => JSON.stringify({ v: 1, observed_at: T0, ...o }) + '\n';
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-log-'));
  const live = join(dir, 'activity.jsonl');
  const src = (paths = [live]) => ({ id: 'harness-a', producer_id: 'host-local', agent_id: 'eve-cli-1@mac', paths });
  return { dir, live, src, read: (o = {}) => readActivityLogs({ sources: [src(o.paths)], now: () => T0 + 1000, ...o }) };
}

test('LOG-1: fixture lines become observations with provenance and original time', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, rec({ event_id: 'a1', session_id: 's1', kind: 'issue_accepted', repo: 'o/r', issue: 216, order_id: 'ord_1', attempt: 1, observed_at: T0 - 5000 })
    + rec({ event_id: 'a2', session_id: 's1', kind: 'available', observed_at: T0 - 1000 }));
  const res = await read();
  assert.equal(res.complete, true);
  assert.deepEqual(res.observations.map((o) => o.kind), ['issue_accepted', 'available']);
  const o = res.observations[0];
  assert.equal(o.producer_id, 'host-local');
  assert.equal(o.session_id, 's1');
  assert.equal(o.order_id, 'ord_1');
  assert.equal(o.observed_at, T0 - 5000);
  assert.equal(summarizeActivity(res).sessions[0].state, 'idle');
  rmSync(dir, { recursive: true });
});

test('LOG-2: fields the log cannot establish are unknown, not invented', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, rec({ kind: 'resumed' }));
  const [o] = (await read()).observations;
  assert.equal(o.session_id, null);
  assert.equal(o.order_id, null);
  assert.equal(o.seq, null);
  rmSync(dir, { recursive: true });
});

test('LOG-3: duplicate reads and rotation overlap yield each event once', async () => {
  const { dir, live, read } = setup();
  const old = `${live}.1`;
  const shared = rec({ event_id: 'a1', session_id: 's1', kind: 'session_started', observed_at: T0 - 3000 });
  writeFileSync(old, shared);
  renameSync(old, old); // no-op, keeps the rotated name explicit
  writeFileSync(live, shared + rec({ event_id: 'a2', session_id: 's1', kind: 'waiting_input', observed_at: T0 - 1000 }));
  const first = await read({ paths: [old, live] });
  const second = await read({ paths: [old, live] });
  assert.deepEqual(first.observations.map((o) => o.event_id), ['a1', 'a2']);
  assert.deepEqual(second.observations, first.observations);
  rmSync(dir, { recursive: true });
});

test('LOG-4: rotation with the rotated file gone marks coverage incomplete and keeps live records', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, rec({ event_id: 'a1', session_id: 's1', kind: 'resumed', observed_at: T0 - 100 }));
  const res = await read({ paths: [`${live}.1`, live] });
  assert.equal(res.observations.length, 1);
  assert.equal(res.complete, false);
  assert.equal(res.coverage[0].status, 'incomplete');
  rmSync(dir, { recursive: true });
});

test('LOG-5: a partial final line is ignored and picked up once complete', async () => {
  const { dir, live, read } = setup();
  const full = rec({ event_id: 'a2', session_id: 's1', kind: 'completed', observed_at: T0 - 50 });
  writeFileSync(live, rec({ event_id: 'a1', session_id: 's1', kind: 'resumed', observed_at: T0 - 100 }) + full.slice(0, 20));
  const partial = await read();
  assert.equal(partial.observations.length, 1);
  assert.equal(partial.coverage[0].status, 'incomplete');
  appendFileSync(live, full.slice(20));
  const done = await read();
  assert.deepEqual(done.observations.map((o) => o.event_id), ['a1', 'a2']);
  assert.equal(done.complete, true);
  rmSync(dir, { recursive: true });
});

test('LOG-6: malformed records and extra fields are skipped, valid ones stay, coverage is incomplete', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, 'not json\n' + rec({ event_id: 'b1', kind: 'resumed', text: 'hello from chat' })
    + rec({ event_id: 'b2', kind: 'nope' }) + '[1]\n' + rec({ event_id: 'b3', session_id: 's1', kind: 'resumed' }));
  const res = await read();
  assert.deepEqual(res.observations.map((o) => o.event_id), ['b3']);
  assert.equal(res.coverage[0].files[0].malformed, 4);
  assert.equal(res.coverage[0].status, 'incomplete');
  rmSync(dir, { recursive: true });
});

test('LOG-7: bounds cap bytes and records and mark the read truncated', async () => {
  const { dir, live, read } = setup();
  let text = '';
  for (let i = 1; i <= 50; i += 1) text += rec({ event_id: `c${i}`, session_id: 's1', kind: 'resumed', observed_at: T0 - 1000 + i });
  writeFileSync(live, text);
  const byRecords = await read({ maxRecords: 5 });
  assert.deepEqual(byRecords.observations.map((o) => o.event_id), ['c46', 'c47', 'c48', 'c49', 'c50']);
  assert.equal(byRecords.complete, false);
  const byBytes = await read({ maxBytes: 400 });
  assert.ok(byBytes.observations.length < 50 && byBytes.observations.at(-1).event_id === 'c50');
  assert.equal(byBytes.coverage[0].files[0].status, 'truncated');
  rmSync(dir, { recursive: true });
});

test('LOG-8: missing, unreadable and unauthorized sources are errors, never idle or zero activity', async () => {
  const { dir, live, src } = setup();
  writeFileSync(join(dir, 'target.jsonl'), rec({ session_id: 's1', kind: 'available' }));
  symlinkSync(join(dir, 'target.jsonl'), live);
  for (const paths of [[join(dir, 'gone.jsonl')], [live], ['relative.jsonl'], [dir]]) {
    const res = await readActivityLogs({ sources: [src(paths)], now: () => T0 });
    assert.equal(res.coverage[0].status, 'error');
    assert.deepEqual(res.observations, []);
    const sum = summarizeActivity(res);
    assert.equal(sum.state, 'unknown');
    assert.equal(sum.coverage, 'incomplete');
    assert.deepEqual(sum.unknown_sources, ['harness-a']);
  }
  rmSync(dir, { recursive: true });
});

test('LOG-9: stale data is flagged from observation time, not file time; empty is not idle', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, rec({ event_id: 'd1', session_id: 's1', kind: 'available', observed_at: T0 - 3_600_000 }));
  const stale = await read();
  assert.equal(stale.coverage[0].status, 'stale');
  assert.equal(stale.observations.length, 1);
  writeFileSync(live, '');
  const empty = await read();
  assert.equal(empty.coverage[0].status, 'stale');
  assert.equal(summarizeActivity(empty).state, 'unknown');
  rmSync(dir, { recursive: true });
});

test('LOG-10: reading never changes the source file', async () => {
  const { dir, live, read } = setup();
  writeFileSync(live, rec({ event_id: 'e1', session_id: 's1', kind: 'resumed' }));
  const before = [readFileSync(live, 'utf8'), statSync(live).mtimeMs];
  await read();
  assert.deepEqual([readFileSync(live, 'utf8'), statSync(live).mtimeMs], before);
  rmSync(dir, { recursive: true });
});

test('LOG-11: a valid record larger than the direct-report size limit is kept', async () => {
  const { dir, live, read } = setup();
  const id = (c) => c.repeat(128);
  const line = rec({ event_id: id('a'), session_id: id('b'), kind: 'issue_accepted', repo: `${'r'.repeat(100)}/${'r'.repeat(100)}`, issue: 216, order_id: id('c'), attempt: 1, actor: id('d'), pr_author: id('e'), head_sha: 'a'.repeat(64), merge_sha: 'b'.repeat(64) });
  assert.ok(Buffer.byteLength(line) > 1024);
  writeFileSync(live, line);
  const res = await read();
  assert.equal(res.observations.length, 1);
  assert.equal(res.complete, true);
  rmSync(dir, { recursive: true });
});
