// Session control-plane slice 1: the read-only session list behind the
// authenticated session route.
// Run: node --test tools/ghub-sessions.test.mjs
//
// The tests speak HTTP over a Unix socket in a temporary directory so they
// never need a TCP port, matching the existing dashboard tests. Every case
// states the honest provenance it expects: a missing identifier, a stale
// source or a disconnected source is unknown or incomplete, never a
// trustworthy list and never a session shown as done.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createDashboardServer } from './ghub-dashboard.mjs';

const TOKEN = 'fixture-session-token';
const AGENT = 'agent-one';
const HOUR_MS = 3600 * 1000;

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghs-${name}-`));
}

function event({ type, agent = AGENT, ts, instance_id, runtime, payload = {} }) {
  return {
    event_id: randomUUID(),
    ts,
    type,
    agent_id: agent,
    payload,
    ...(instance_id === undefined ? {} : { instance_id }),
    ...(runtime === undefined ? {} : { runtime }),
  };
}

function eventsDir(events) {
  const dir = tmpdirFor('events');
  const stamp = events.length ? events[0].ts.slice(0, 7) : '2026-12';
  writeFileSync(join(dir, `events-${stamp}.jsonl`), events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
  return dir;
}

async function start(options) {
  const server = createDashboardServer(options);
  const socketPath = join(tmpdirFor('sock'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function get(socketPath, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: '127.0.0.1:7000', ...headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(options, fn) {
  const running = await start(options);
  try {
    return await fn(running);
  } finally {
    await running.close();
  }
}

function authorized(token = TOKEN) {
  return { authorization: `Bearer ${token}` };
}

// --- fixtures -------------------------------------------------------------

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

// Two sessions of the same agent: one still working, one already finished.
const TWO_SESSIONS = [
  event({ type: 'SESSION_STARTED', ts: iso(-50 * 60_000), instance_id: 'run-a', runtime: 'harness-a' }),
  event({ type: 'HEARTBEAT', ts: iso(-40 * 60_000), instance_id: 'run-a', runtime: 'harness-a' }),
  event({ type: 'SESSION_STARTED', ts: iso(-30 * 60_000), instance_id: 'run-b', runtime: 'harness-a' }),
  event({ type: 'SESSION_ENDED', ts: iso(-20 * 60_000), instance_id: 'run-b', runtime: 'harness-a' }),
];

function options(dir, extra = {}) {
  return {
    eventsDir: dir,
    sessionToken: TOKEN,
    now: () => NOW,
    // The fixtures are minutes old, so the default staleness window would make
    // every session unknown; the stale case below sets its own threshold.
    sessionStaleAfterSeconds: 7200,
    config: { harnesses: ['harness-a'] },
    ...extra,
  };
}

async function sessions(running, token = TOKEN) {
  const response = await get(running.socketPath, '/api/sessions', { headers: authorized(token) });
  // An unavailable source is 503 (see SESSION-5/SESSION-20); every other
  // projection outcome is a 200 with its own provenance.
  assert.ok(response.status === 200 || response.status === 503,
    `status ${response.status}: ${response.body}`);
  return JSON.parse(response.body);
}

// --- projection tests -----------------------------------------------------

test('SESSION-1: two sessions of the same agent are distinct and stable', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.equal(page.source, 'available');
    assert.equal(page.complete, true);
    assert.deepEqual(page.incomplete_reasons, []);
    assert.equal(page.sessions.length, 2);
    const ids = page.sessions.map((session) => session.id);
    assert.equal(new Set(ids).size, 2, 'session ids must be distinct');
    for (const id of ids) {
      assert.equal(typeof id, 'string');
      assert.ok(id.startsWith('event-log:'), `id is namespaced by its source, got ${id}`);
    }
    const byState = Object.fromEntries(page.sessions.map((session) => [session.state, session]));
    assert.deepEqual(Object.keys(byState).sort(), ['done', 'working']);
    for (const session of page.sessions) {
      assert.equal(session.harness, 'harness-a');
      assert.equal(session.workspace, null, 'the event log carries no workspace, so it is null, not guessed');
      assert.equal(session.provenance.source, 'event-log');
      assert.equal(session.provenance.kind, 'reported');
      assert.equal(session.provenance.complete, true);
      assert.ok(Number.isFinite(Date.parse(session.observed_at)));
    }
    assert.equal(byState.working.observed_at, iso(-40 * 60_000));
    assert.equal(byState.done.observed_at, iso(-20 * 60_000));
    // A repeated read must not renumber the same sessions.
    const again = await sessions(running);
    assert.deepEqual(again.sessions.map((session) => session.id).sort(), ids.sort());
  });
});

test('SESSION-2: a session without an identifier is unknown and incomplete', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_STARTED', ts: iso(-5 * 60_000) }),
    event({ type: 'SESSION_ENDED', ts: iso(-4 * 60_000) }),
  ]);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.equal(page.complete, false, 'an unidentifiable session cannot make the list complete');
    assert.ok(page.incomplete_reasons.includes('missing-session-id'));
    assert.equal(page.sessions.length, 1);
    const [session] = page.sessions;
    assert.equal(session.id, null);
    assert.equal(session.state, 'unknown');
    assert.equal(session.provenance.complete, false);
    assert.notEqual(session.state, 'done', 'a session without an id never becomes done');
  });
});

test('SESSION-3: a stale source reports unknown states and a stale source status', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_STARTED', ts: iso(-26 * HOUR_MS), instance_id: 'old' }),
    event({ type: 'SESSION_ENDED', ts: iso(-25 * HOUR_MS), instance_id: 'old' }),
  ]);
  await withServer(options(dir, { sessionStaleAfterSeconds: 900 }), async (running) => {
    const page = await sessions(running);
    assert.equal(page.source, 'stale');
    assert.equal(page.complete, false);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].state, 'unknown', 'a stale done is not a confirmed done');
    assert.equal(page.sessions[0].provenance.complete, false);
    assert.equal(page.sessions[0].stale, true);
  });
});

test('SESSION-4: out-of-order events are ordered by their own time', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_ENDED', ts: iso(-10 * 60_000), instance_id: 'run-c' }),
    event({ type: 'SESSION_STARTED', ts: iso(-60 * 60_000), instance_id: 'run-c' }),
    event({ type: 'HEARTBEAT', ts: iso(-50 * 60_000), instance_id: 'run-c' }),
  ]);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].state, 'done', 'the newest event wins regardless of file order');
    assert.equal(page.sessions[0].observed_at, iso(-10 * 60_000));
  });
});

test('SESSION-5: a disconnected source is unavailable, never an empty list', async () => {
  const source = {
    id: 'event-log',
    read() { throw new Error('source disconnected'); },
  };
  await withServer(options(eventsDir([]), { sessionSource: source }), async (running) => {
    const response = await get(running.socketPath, '/api/sessions', { headers: authorized() });
    assert.equal(response.status, 503, 'a disconnected source is not masked as a 200');
    const page = JSON.parse(response.body);
    assert.equal(page.source, 'unavailable');
    assert.equal(page.complete, false);
    assert.deepEqual(page.sessions, []);
    assert.ok(page.incomplete_reasons.includes('source-unavailable'));
  });
});

test('SESSION-6: harness labels are neutral without an allowlist entry', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_STARTED', ts: iso(-5 * 60_000), instance_id: 'run-d', runtime: 'private-harness' }),
  ]);
  await withServer(options(dir, { config: {} }), async (running) => {
    const page = await sessions(running);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].harness, 'Other harness');
    assert.equal(JSON.stringify(page).includes('private-harness'), false, 'an unconfigured harness name never crosses');
    assert.equal(JSON.stringify(page).includes('run-d'), false, 'the source identifier never crosses');
    assert.equal(JSON.stringify(page).includes(AGENT), false, 'the agent name never crosses');
  });
});

test('SESSION-7: no prompt, transcript, payload or path crosses the boundary', async () => {
  const secret = '/Users/example/private/transcript.txt';
  const dir = eventsDir([
    event({
      type: 'SESSION_STARTED', ts: iso(-5 * 60_000), instance_id: 'run-e',
      payload: { prompt: secret, transcript: secret, path: secret },
    }),
  ]);
  await withServer(options(dir), async (running) => {
    const response = await get(running.socketPath, '/api/sessions', { headers: authorized() });
    assert.equal(response.status, 200);
    assert.equal(response.body.includes(secret), false);
    // Only the allowlisted projection fields cross; the payload keys do not.
    assert.equal(response.body.includes('"payload"'), false);
    assert.equal(response.body.includes('transcript'), false);
  });
});

test('SESSION-8: later slices are reported as unsupported, not implied', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.ok(Array.isArray(page.unsupported) && page.unsupported.length > 0);
    const ids = page.unsupported.map((entry) => entry.id).sort();
    assert.deepEqual(ids, ['answer', 'changes', 'interrupt', 'terminal']);
    for (const entry of page.unsupported) {
      assert.equal(entry.status, 'unsupported');
      assert.equal(typeof entry.label, 'string');
    }
  });
});

// --- authentication -------------------------------------------------------

test('SESSION-9: a missing or wrong token is refused and reads nothing', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const missing = await get(running.socketPath, '/api/sessions');
    assert.equal(missing.status, 401);
    assert.equal(missing.body.includes('run-a'), false);

    const wrong = await get(running.socketPath, '/api/sessions', { headers: authorized('wrong-token') });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.includes('run-a'), false);

    const empty = await get(running.socketPath, '/api/sessions', { headers: { authorization: '' } });
    assert.equal(empty.status, 401);
  });
});

test('SESSION-10: the route is unavailable and takes no token when none is configured', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  // An explicit empty token means "no authenticated host", and must not fall
  // back to an environment variable this test process might carry.
  await withServer(options(dir, { sessionToken: '' }), async (running) => {
    const response = await get(running.socketPath, '/api/sessions', { headers: authorized() });
    assert.equal(response.status, 503, 'no configured token means no authenticated session route');
    const body = JSON.parse(response.body);
    assert.equal(body.error !== undefined || body.unsupported !== undefined, true);
  });
});

test('SESSION-11: an origin with the wrong port is refused', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const wrongPort = await get(running.socketPath, '/api/sessions', {
      headers: { ...authorized(), origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(wrongPort.status, 400, 'the origin port must match the request Host port');

    const matched = await get(running.socketPath, '/api/sessions', {
      headers: { ...authorized(), origin: 'http://127.0.0.1:7000' },
    });
    assert.equal(matched.status, 200, 'the matching origin port is accepted');

    const foreign = await get(running.socketPath, '/api/sessions', {
      headers: { ...authorized(), origin: 'http://example.com' },
    });
    assert.equal(foreign.status, 403, 'a non-loopback origin is refused');
  });
});

test('SESSION-12: the route is GET only', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = await get(running.socketPath, '/api/sessions', { method, headers: authorized() });
      assert.equal(response.status, 405, `${method} must not be accepted`);
      assert.equal(response.headers.allow, 'GET');
    }
  });
});

// --- other routes are unaffected -----------------------------------------

test('SESSION-13: other GET routes keep their existing behaviour without a token', async () => {
  const dir = eventsDir([event({ type: 'TASK_CLAIMED', ts: iso(-5 * 60_000) })]);
  await withServer(options(dir), async (running) => {
    const response = await get(running.socketPath, '/api/events');
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).source, 'available');
  });
});

// --- review regression tests (PR #60) ---------------------------------------

test('SESSION-14: a fresh neutral event does not certify a stale done', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_ENDED', ts: iso(-24 * HOUR_MS), instance_id: 'stale-done' }),
    event({ type: 'HANDOFF_WRITTEN', ts: iso(-1000), instance_id: 'stale-done' }),
  ]);
  await withServer(options(dir, { sessionStaleAfterSeconds: 900 }), async (running) => {
    const page = await sessions(running);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].state, 'unknown', 'fresh neutral activity must not certify an old done');
    assert.equal(page.sessions[0].stale, true);
    assert.equal(page.complete, false);
    assert.equal(page.sessions[0].observed_at, iso(-24 * HOUR_MS), 'observed_at is the confirming event, not the neutral one');
  });
});

test('SESSION-15: numeric instance_id values are distinct sessions', async () => {
  const dir = eventsDir([
    event({ type: 'SESSION_STARTED', ts: iso(-2000), instance_id: 101 }),
    event({ type: 'SESSION_STARTED', ts: iso(-1000), instance_id: 102 }),
  ]);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.equal(page.sessions.length, 2, '101 and 102 are two sessions, not one unidentified row');
    assert.equal(new Set(page.sessions.map((s) => s.id)).size, 2);
    assert.ok(page.sessions.every((s) => typeof s.id === 'string'));
    assert.equal(page.complete, true);
    assert.equal(page.incomplete_reasons.includes('missing-session-id'), false);
  });
});

test('SESSION-16: a corrupt log line surfaces as incomplete, not complete', async () => {
  const dir = tmpdirFor('corrupt');
  const stamp = iso(0).slice(0, 7);
  writeFileSync(join(dir, `events-${stamp}.jsonl`),
    JSON.stringify(event({ type: 'SESSION_STARTED', ts: iso(-1000), instance_id: 'run-f' })) + '\n{"truncated":\n');
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.equal(page.source, 'available');
    assert.equal(page.complete, false, 'a dropped record cannot certify completeness');
    assert.ok(page.incomplete_reasons.includes('unreadable-record'));
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].state, 'working');
  });
});

test('SESSION-17: an origin on a different loopback host is a different origin', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const crossHost = await get(running.socketPath, '/api/sessions', {
      headers: { ...authorized(), origin: 'http://localhost:7000' },
    });
    assert.equal(crossHost.status, 400, 'localhost Origin against a 127.0.0.1 Host must be refused');

    const sameOrigin = await get(running.socketPath, '/api/sessions', {
      headers: { ...authorized(), origin: 'http://127.0.0.1:7000' },
    });
    assert.equal(sameOrigin.status, 200, 'the exact same origin is accepted');
  });
});

test('SESSION-18: a large readable history does not fail as unavailable', async () => {
  const records = Array.from({ length: 140_000 }, () => event({ type: 'HEARTBEAT', ts: iso(-1000), instance_id: 'big' }));
  const source = { id: 'event-log', read: () => ({ observedAt: iso(0), records }) };
  await withServer(options(eventsDir([]), { sessionSource: source }), async (running) => {
    const page = await sessions(running);
    assert.equal(page.source, 'available');
    assert.equal(page.complete, true);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].state, 'working');
  });
});

test('SESSION-19: an empty source is available, and old unidentified records are stale', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const empty = projectSessions({ records: [], observedAt: iso(0), now: () => NOW });
  assert.equal(empty.source, 'available', 'no newest record means not stale');
  assert.equal(empty.complete, false, 'an empty list is still not a trusted completeness claim here');
  assert.equal(empty.incomplete_reasons.includes('stale'), false);

  const old = projectSessions({
    records: [event({ type: 'SESSION_STARTED', ts: iso(-24 * HOUR_MS) })],
    observedAt: iso(0), now: () => NOW, staleAfterSeconds: 900,
  });
  assert.equal(old.sessions[0].stale, true, 'unidentified staleness is computed, not hardcoded fresh');
});

test('SESSION-21: an incomplete page always names its reasons at page level', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const cases = [
    {
      name: 'F1 shape: stale done certified by a fresh neutral event',
      page: projectSessions({
        records: [
          event({ type: 'SESSION_ENDED', ts: iso(-24 * HOUR_MS), instance_id: 'stale-done' }),
          event({ type: 'HANDOFF_WRITTEN', ts: iso(-1000), instance_id: 'stale-done' }),
        ],
        observedAt: iso(0), now: () => NOW, staleAfterSeconds: 900,
      }),
      includes: 'stale',
    },
    {
      name: 'neutral-only session has no observation time',
      page: projectSessions({
        records: [event({ type: 'HANDOFF_WRITTEN', ts: iso(-1000), instance_id: 'quiet' })],
        observedAt: iso(0), now: () => NOW, staleAfterSeconds: 900,
      }),
      includes: 'observation-time-unknown',
    },
    {
      name: 'empty source',
      page: projectSessions({ records: [], observedAt: iso(0), now: () => NOW }),
      includes: 'empty-source',
    },
  ];
  for (const { name, page, includes } of cases) {
    assert.equal(page.complete, false, `${name}: the page is incomplete`);
    assert.ok(page.incomplete_reasons.length > 0, `${name}: page-level reasons explain the incompleteness`);
    assert.ok(page.incomplete_reasons.includes(includes), `${name}: reasons include ${includes}`);
  }

  const control = projectSessions({
    records: [event({ type: 'SESSION_STARTED', ts: iso(-1000), instance_id: 'fresh' })],
    observedAt: iso(0), now: () => NOW,
  });
  assert.equal(control.complete, true);
  assert.deepEqual(control.incomplete_reasons, []);
});

test('SESSION-20: a sessions source rejection is 503, not a masked 200', async () => {
  const source = {
    id: 'event-log',
    read() { return Promise.reject(new Error('boom')); },
  };
  await withServer(options(eventsDir([]), { sessionSource: source }), async (running) => {
    const response = await get(running.socketPath, '/api/sessions', { headers: authorized() });
    assert.equal(response.status, 503);
    const body = JSON.parse(response.body);
    assert.equal(body.source, 'unavailable');
    assert.equal(body.complete, false);
  });
});
