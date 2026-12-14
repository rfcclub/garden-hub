import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActivityTracker } from './ghub-activity-indicator.mjs';

// A manual scheduler: timers fire only when advance() moves simulated time.
// now() reads the same simulated clock, so refresh/alert timing is exact and
// no test ever sleeps on the wall clock.
function manualClock(startMs = 0) {
  let current = startMs;
  let seq = 0;
  const timers = new Map(); // id -> { at, seq, fn }
  const scheduler = {
    setTimeout(fn, ms) {
      seq += 1;
      const id = seq;
      timers.set(id, { at: current + ms, seq: id, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  return {
    scheduler,
    now: () => current,
    advance(ms) {
      const target = current + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) {
          if (t.at > target) continue;
          if (!next || t.at < next.t.at || (t.at === next.t.at && t.seq < next.t.seq)) {
            next = { id, t };
          }
        }
        if (!next) break;
        timers.delete(next.id);
        current = next.t.at;
        next.t.fn();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

// A fake messaging endpoint. It only records what the chat would have received.
// `alertOutcome`: 'sent' (resolve), 'failed' (throw), 'uncertain' (resolve { uncertain: true }).
function fakeEndpoint({ alertOutcome = 'sent', indicatorOutcome = 'ok' } = {}) {
  const indicators = [];
  const alerts = [];
  let clockNow = () => 0;
  return {
    indicators,
    alerts,
    setClock(fn) {
      clockNow = fn;
    },
    sendIndicator: async (chatId, request) => {
      indicators.push({ chatId, requestId: request.requestId, at: clockNow() });
      if (indicatorOutcome === 'failed') throw new Error('indicator transport unavailable');
    },
    sendAlert: async (chatId, text) => {
      alerts.push({ chatId, text, at: clockNow() });
      if (alertOutcome === 'failed') throw new Error('alert transport rejected');
      if (alertOutcome === 'uncertain') return { uncertain: true };
      return { delivered: true };
    },
  };
}

function tracker({
  clock = manualClock(),
  endpoint = fakeEndpoint(),
  supervision = () => true,
  stateRoot,
  extra = {},
} = {}) {
  endpoint.setClock(clock.now);
  const diagnostics = [];
  const instance = createActivityTracker({
    sendIndicator: endpoint.sendIndicator,
    sendAlert: endpoint.sendAlert,
    now: clock.now,
    scheduler: clock.scheduler,
    supervisionAvailable: supervision,
    stateRoot,
    onDiagnostic: (event) => diagnostics.push(event),
    ...extra,
  });
  return { instance, clock, endpoint, diagnostics };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('ACT-001: indicator refreshes about every four seconds while tracked', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  await flush();
  assert.equal(endpoint.indicators.length, 1, 'initial indicator on acceptance');
  assert.deepEqual(
    endpoint.indicators.map((i) => [i.chatId, i.requestId, i.at]),
    [['chat-1', 'req-1', 0]],
  );

  clock.advance(4_000);
  await flush();
  assert.equal(endpoint.indicators.length, 2, 'first refresh at ~4s');
  assert.equal(endpoint.indicators[1].at, 4_000);

  clock.advance(8_000);
  await flush();
  assert.equal(endpoint.indicators.length, 4, 'refreshes continue at ~4s intervals');
  assert.deepEqual(endpoint.indicators.map((i) => i.at), [0, 4_000, 8_000, 12_000]);
  instance.dispose();
});

test('ACT-002: indicator alone never proves execution', async () => {
  const { instance, clock } = tracker();
  instance.track('req-1', 'chat-1');
  clock.advance(60_000);
  await flush();
  const record = instance.request('req-1');
  assert.equal(record.status, 'unresolved');
  assert.notEqual(record.status, 'completed');
  instance.dispose();
});

test('ACT-003: bound terminal outcomes stop only that request and suppress its alert', async () => {
  for (const outcome of ['completed', 'failed', 'cancelled']) {
    const { instance, clock, endpoint } = tracker();
    instance.track('req-1', 'chat-1');
    clock.advance(8_000);
    await flush();
    const before = endpoint.indicators.length;
    instance.confirm('req-1', outcome);
    assert.equal(instance.request('req-1').status, outcome);
    clock.advance(600_000);
    await flush();
    assert.equal(endpoint.indicators.length, before, `${outcome}: no refresh after terminal`);
    assert.equal(endpoint.alerts.length, 0, `${outcome}: no alert after terminal`);
    instance.dispose();
  }
});

test('ACT-004: foreign terminal events and terminal-looking text do not complete a request', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  instance.confirm('req-other', 'completed');
  // A message whose text looks terminal is not bound evidence (the tracker
  // never reads message text; it has no text input at all).
  instance.confirm(undefined, 'completed');
  clock.advance(12_000);
  await flush();
  assert.equal(instance.request('req-1').status, 'unresolved');
  assert.ok(endpoint.indicators.length >= 3, 'refresh continued despite foreign events');
  instance.dispose();
});

test('ACT-005: two requests in one chat — first completion does not stop the second', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-a', 'chat-1');
  instance.track('req-b', 'chat-1');
  clock.advance(8_000);
  await flush();
  instance.confirm('req-a', 'completed');
  const countAfterA = endpoint.indicators.length;

  clock.advance(12_000);
  await flush();
  const after = endpoint.indicators.slice(countAfterA);
  assert.ok(after.length >= 2, 'req-b refresh continues after req-a completed');
  assert.ok(after.every((i) => i.requestId === 'req-b'), 'only req-b refreshes');
  assert.equal(instance.request('req-a').status, 'completed');
  assert.equal(instance.request('req-b').status, 'unresolved');

  // A late terminal event for A still cannot stop or complete B.
  instance.confirm('req-a', 'failed');
  clock.advance(8_000);
  await flush();
  assert.equal(instance.request('req-b').status, 'unresolved');
  assert.equal(instance.request('req-a').status, 'completed', 'first bound terminal stands');
  instance.dispose();
});

test('ACT-006: lost ownership stops refresh for that request only, outcome unconfirmed', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  instance.track('req-2', 'chat-1');
  clock.advance(8_000);
  await flush();
  instance.loseTracking('req-1');
  assert.equal(instance.request('req-1').status, 'unconfirmed');
  assert.equal(instance.request('req-1').tracking, 'lost');

  const before = endpoint.indicators.length;
  clock.advance(12_000);
  await flush();
  const after = endpoint.indicators.slice(before);
  assert.ok(after.length >= 1, 'sibling still refreshes');
  assert.ok(after.every((i) => i.requestId === 'req-2'), 'no refresh for lost request');
  instance.dispose();
});

test('ACT-007: unconfirmed outcome is never upgraded without bound evidence, nothing replayed', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  instance.loseTracking('req-1');
  instance.confirm('req-other', 'completed');
  clock.advance(60_000);
  await flush();
  assert.equal(instance.request('req-1').status, 'unconfirmed');
  assert.equal(endpoint.alerts.length, 0, 'no early alert, no replay');
  instance.dispose();
});

test('ACT-008: exactly one alert at ten minutes — none early, none duplicate', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  clock.advance(599_999);
  await flush();
  assert.equal(endpoint.alerts.length, 0, 'no early alert');
  clock.advance(1);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'one alert at 10:00');
  assert.equal(endpoint.alerts[0].at, 600_000);
  assert.equal(endpoint.alerts[0].chatId, 'chat-1');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'no duplicate alert');
  assert.equal(instance.request('req-1').alert, 'sent');
  instance.dispose();
});

test('ACT-009: confirmed-terminal request gets no alert (covered with ACT-003 timings)', async () => {
  const { instance, clock, endpoint } = tracker();
  instance.track('req-1', 'chat-1');
  clock.advance(599_000);
  await flush();
  instance.confirm('req-1', 'completed');
  clock.advance(120_000);
  await flush();
  assert.equal(endpoint.alerts.length, 0);
  instance.dispose();
});

test('ACT-010: alert text is uncertainty-honest, content-free, with no recovery command', async () => {
  const { instance, clock, endpoint } = tracker();
  // The tracker API takes ids only — there is no message-content input to leak.
  instance.track('req-1', 'chat-1');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1);
  const { text } = endpoint.alerts[0];
  assert.match(text, /unconfirmed/i, 'alert reports uncertainty');
  assert.doesNotMatch(text, /✓|completed successfully|reply delivered/i, 'alert must not claim success');
  assert.doesNotMatch(text, /\/(retry|resend|restart|new)\b|try (again|running)|run the|execute /i, 'no unavailable recovery command');
  instance.dispose();
});

test('ACT-011: no supervision at 10 minutes — no alert attempted, nothing claimed sent', async () => {
  let supervised = false;
  const { instance, clock, endpoint } = tracker({ supervision: () => supervised });
  instance.track('req-1', 'chat-1');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 0, 'no alert without supervision');
  assert.notEqual(instance.request('req-1').alert, 'sent');
  assert.equal(instance.request('req-1').status, 'unconfirmed');

  // Restoring supervision later must not retroactively fire the missed alert.
  supervised = true;
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 0, 'missed alert is skipped, never claimed or replayed late');
  instance.dispose();
});

test('ACT-012: tracking lost before 10 minutes — late alert only if safely known + supervision available', async () => {
  // Lost tracking + supervision available + record safely known -> one alert allowed.
  const a = tracker();
  a.instance.track('req-1', 'chat-1');
  a.clock.advance(8_000);
  await flush();
  a.instance.loseTracking('req-1');
  a.clock.advance(592_000);
  await flush();
  assert.equal(a.endpoint.alerts.length, 1, 'safely-known unresolved record may alert once');
  assert.equal(a.instance.request('req-1').status, 'unconfirmed');
  a.instance.dispose();

  // Lost tracking + no supervision at 10 minutes -> no alert.
  const b = tracker({ supervision: () => false });
  b.instance.track('req-1', 'chat-1');
  b.instance.loseTracking('req-1');
  b.clock.advance(600_000);
  await flush();
  assert.equal(b.endpoint.alerts.length, 0);
  assert.notEqual(b.instance.request('req-1').alert, 'sent');
  b.instance.dispose();
});

test('ACT-013: failed alert is recorded once and never retried', async () => {
  const { instance, clock, endpoint } = tracker({
    endpoint: fakeEndpoint({ alertOutcome: 'failed' }),
  });
  instance.track('req-1', 'chat-1');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'exactly one attempt');
  assert.equal(instance.request('req-1').alert, 'failed');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'failed alert is never retried');
  instance.dispose();
});

test('ACT-014: ambiguous alert response is may-be-missing and never retried', async () => {
  const { instance, clock, endpoint } = tracker({
    endpoint: fakeEndpoint({ alertOutcome: 'uncertain' }),
  });
  instance.track('req-1', 'chat-1');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1);
  assert.equal(instance.request('req-1').alert, 'may-be-missing');
  assert.notEqual(instance.request('req-1').alert, 'sent');
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'ambiguous alert is never retried');
  instance.dispose();
});

test('ACT-015: crash after alert submit before record recovers as may-be-missing', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'ghub-activity-'));
  // First instance: alert endpoint hangs forever, simulating a crash after
  // submission but before any result could be recorded.
  const clock1 = manualClock();
  const hanging = fakeEndpoint();
  hanging.setClock(clock1.now);
  let submitSeen = 0;
  const first = createActivityTracker({
    sendIndicator: hanging.sendIndicator,
    sendAlert: async (chatId, text) => {
      submitSeen += 1;
      hanging.alerts.push({ chatId, text, at: clock1.now() });
      return new Promise(() => {}); // never settles: process "crashes" here
    },
    now: clock1.now,
    scheduler: clock1.scheduler,
    supervisionAvailable: () => true,
    stateRoot,
    onDiagnostic: () => {},
  });
  first.track('req-1', 'chat-1');
  clock1.advance(600_000);
  await flush();
  assert.equal(submitSeen, 1, 'alert was submitted');
  // The persisted marker must already exist before the endpoint call returns.
  const persisted = JSON.parse(readFileSync(join(stateRoot, 'activity-indicator.json'), 'utf8'));
  const stored = persisted.requests.find((r) => r.requestId === 'req-1');
  assert.equal(stored.alert, 'submitting', 'latch persisted before submit completes');

  // Restart: a new instance over the same state. The in-flight alert is
  // may-be-missing — never sent, never retried, no exactly-once claim.
  const secondEndpoint = fakeEndpoint();
  const second = tracker({ stateRoot, endpoint: secondEndpoint });
  const recovered = second.instance.request('req-1');
  assert.equal(recovered.alert, 'may-be-missing');
  assert.notEqual(recovered.alert, 'sent');
  assert.equal(recovered.status, 'unconfirmed');
  second.clock.advance(600_000);
  await flush();
  assert.equal(secondEndpoint.alerts.length, 0, 'no new alert attempt after restart');
  second.instance.dispose();
});

test('ACT-016: restart marks unresolved unconfirmed, resumes nothing, replays nothing', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'ghub-activity-'));
  const first = tracker({ stateRoot });
  first.instance.track('req-1', 'chat-1');
  first.instance.track('req-2', 'chat-1');
  first.instance.confirm('req-2', 'completed');
  first.clock.advance(8_000);
  await flush();
  first.instance.dispose();

  const secondEndpoint = fakeEndpoint();
  const second = tracker({ stateRoot, endpoint: secondEndpoint });
  assert.equal(second.instance.request('req-1').status, 'unconfirmed');
  assert.equal(second.instance.request('req-2').status, 'completed', 'recorded terminal survives');
  const indicatorsBefore = secondEndpoint.indicators.length;
  second.clock.advance(60_000);
  await flush();
  assert.equal(secondEndpoint.indicators.length, indicatorsBefore, 'no refresh resumes after restart');
  assert.equal(secondEndpoint.alerts.length, 0, 'no alert replay after restart');
  second.instance.dispose();
});

test('ACT-017: no leaked timers after terminal, loss, transport error, or dispose', async () => {
  // Terminal + sibling disposed.
  const a = tracker();
  a.instance.track('req-1', 'chat-1');
  a.instance.track('req-2', 'chat-1');
  a.instance.confirm('req-1', 'completed');
  a.instance.loseTracking('req-2');
  a.clock.advance(60_000);
  await flush();
  a.instance.dispose();
  assert.equal(a.clock.pending(), 0, 'no timers leak after dispose');

  // Dispose mid-flight.
  const b = tracker();
  b.instance.track('req-1', 'chat-1');
  b.clock.advance(8_000);
  await flush();
  b.instance.dispose();
  assert.equal(b.clock.pending(), 0);
  const indicatorsAtDispose = b.endpoint.indicators.length;
  b.clock.advance(600_000);
  await flush();
  assert.equal(b.endpoint.indicators.length, indicatorsAtDispose, 'nothing fires after dispose');
  assert.equal(b.endpoint.alerts.length, 0);

  // Transport error on indicator: contained, chain stops for that request.
  const c = tracker({ endpoint: fakeEndpoint({ indicatorOutcome: 'failed' }) });
  c.instance.track('req-1', 'chat-1');
  await flush();
  c.clock.advance(60_000);
  await flush();
  c.instance.dispose();
  assert.equal(c.clock.pending(), 0, 'no timers leak after transport error');
});

test('ACT-018: indicator/alert failure never breaks normal reply delivery', async () => {
  const replies = [];
  const deliverReply = (value) => replies.push(value);
  const { instance, clock } = tracker({
    endpoint: fakeEndpoint({ alertOutcome: 'failed', indicatorOutcome: 'failed' }),
  });
  assert.doesNotThrow(() => instance.track('req-1', 'chat-1'));
  clock.advance(600_000);
  await flush();
  // The normal reply path is a separate callback owned by the adapter; the
  // tracker failing its sinks must not throw into it.
  assert.doesNotThrow(() => deliverReply({ text: 'normal reply' }));
  assert.deepEqual(replies, [{ text: 'normal reply' }]);
  assert.notEqual(instance.request('req-1').alert, 'sent');
  instance.dispose();
});

test('validation: constructor and ids are strict, duplicate track is a no-op', async () => {
  assert.throws(() => createActivityTracker({}), /sendIndicator/);
  assert.throws(() => createActivityTracker({ sendIndicator: async () => {} }), /sendAlert/);

  const { instance, clock, endpoint } = tracker();
  assert.throws(() => instance.track('', 'chat-1'), /requestId/);
  assert.throws(() => instance.track('req-1', ''), /chatId/);
  instance.track('req-1', 'chat-1');
  instance.track('req-1', 'chat-1'); // duplicate: no-op, acceptedAt/alert latch unchanged
  clock.advance(600_000);
  await flush();
  assert.equal(endpoint.alerts.length, 1, 'duplicate track does not duplicate the alert');
  instance.dispose();
});

test('persistence: state file is private and content-free', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'ghub-activity-'));
  const { instance } = tracker({ stateRoot });
  instance.track('req-1', 'chat-1');
  await flush();
  const path = join(stateRoot, 'activity-indicator.json');
  assert.ok(existsSync(path));
  const raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /message|body|text/i, 'no message content is persisted');
  instance.dispose();
});

test('persistence: an unwritable state root never blocks tracking, refresh or alert', async () => {
  // A regular file where the state directory should be makes every write fail
  // (ENOTDIR), so persistence is exercised as a best-effort side effect.
  const stateRoot = join(mkdtempSync(join(tmpdir(), 'ghub-activity-')), 'not-a-directory');
  writeFileSync(stateRoot, 'not a directory');
  const { instance, clock, endpoint, diagnostics } = tracker({ stateRoot });

  assert.doesNotThrow(() => instance.track('req-1', 'chat-1'), 'a failed write never escapes track');
  await flush();
  assert.equal(endpoint.indicators.length, 1, 'indicator still emitted after a failed write');
  assert.equal(instance.request('req-1').tracking, 'valid');
  assert.equal(diagnostics[0].event, 'track-persist-failed');
  assert.equal(diagnostics[0].persistence, 'write-failed');

  clock.advance(4_000);
  await flush();
  assert.equal(endpoint.indicators.length, 2, 'refresh timer scheduled despite the failed write');

  instance.track('req-2', 'chat-1');
  instance.track('req-3', 'chat-1');
  assert.doesNotThrow(() => instance.confirm('req-2', 'completed'));
  assert.doesNotThrow(() => instance.loseTracking('req-3'));
  assert.equal(instance.request('req-2').status, 'completed');
  assert.equal(instance.request('req-3').tracking, 'lost');

  clock.advance(600_000);
  await flush();
  // The alert latch cannot be written, so no alert is submitted on an
  // unlatched record (a crash there could duplicate it on restart); the
  // failure is recorded honestly rather than claimed as sent.
  assert.equal(endpoint.alerts.length, 0, 'no alert is submitted without a persisted latch');
  assert.equal(instance.request('req-1').alert, 'failed');
  assert.notEqual(instance.request('req-1').alert, 'sent');
  assert.ok(diagnostics.some((event) => event.event === 'alert-latch-failed'));
  instance.dispose();
  assert.equal(clock.pending(), 0, 'no timers leak');
});
