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
    assert.deepEqual(ids, ['changes', 'interrupt', 'terminal']);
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

// --- record-level source attribution (#90) --------------------------------
//
// One page may carry records from more than one source. The grouping key is
// (source, instance_id), never instance_id alone: two sessions that each
// legitimately use "1" are two sessions, and a source that was never declared
// is not folded into anyone else's state.

test('SESSION-22: two sources using the same instance_id are two sessions', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const records = [
    { source: 'claude', instance_id: '1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000), runtime: 'claude' },
    { source: 'codex', instance_id: '1', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-540 * 60_000), runtime: 'codex' },
  ];
  const page = projectSessions({
    records, observedAt: iso(0), now: () => NOW,
    staleAfterSeconds: 12 * 3600, sources: ['claude', 'codex'],
  });

  assert.equal(page.sessions.length, 2, 'one row per (source, session), not one per identifier');
  const bySource = Object.fromEntries(page.sessions.map((session) => [session.provenance.source, session]));
  assert.deepEqual(Object.keys(bySource).sort(), ['claude', 'codex']);

  assert.equal(bySource.claude.state, 'working');
  assert.equal(bySource.codex.state, 'waiting', 'the codex blocker survives its own row');
  assert.equal(bySource.codex.harness, 'Other harness');

  for (const [source, session] of Object.entries(bySource)) {
    assert.ok(session.id.startsWith(`${source}:`), `${source} row is namespaced by its own source, got ${session.id}`);
    assert.equal(session.provenance.complete, true);
  }
  assert.notEqual(bySource.claude.id, bySource.codex.id, 'the two sessions cannot share an id');
  assert.equal(page.complete, true, 'a page of two declared, fresh sources is complete');
  assert.deepEqual(page.incomplete_reasons, []);
});

test('SESSION-23: a record from an undeclared source is not folded into another session', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // No `sources` declaration at all: only the page's own adapter is trusted.
  const records = [
    { instance_id: '1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000) },
    { source: 'codex', instance_id: '1', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-540 * 60_000) },
  ];
  const page = projectSessions({
    records, observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  });

  assert.equal(page.sessions.length, 2, 'the undeclared record keeps its own row');
  const own = page.sessions.find((session) => session.provenance.source === 'event-log');
  const foreign = page.sessions.find((session) => session.provenance.source === 'codex');
  assert.ok(own && foreign, 'both the page source and the undeclared source appear');
  assert.equal(own.state, 'working', 'the page source row is not poisoned by a foreign blocker');

  // The undeclared row keeps the state it reported — hiding it would be the
  // defect — but the page does not vouch for it, and says why.
  assert.equal(foreign.state, 'waiting', 'the foreign blocker is still legible');
  assert.equal(foreign.provenance.complete, false);
  assert.equal(foreign.provenance.reason, 'undeclared-source');
  assert.equal(page.complete, false, 'a page carrying an undeclared source cannot certify itself');
  assert.ok(page.incomplete_reasons.includes('undeclared-source'));
});

test('SESSION-24: the same source and identifier stay one session', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { source: 'claude', instance_id: '1', type: 'SESSION_STARTED', event_id: 'a', ts: iso(-5 * 60_000) },
      { source: 'claude', instance_id: '1', type: 'SESSION_ENDED', event_id: 'b', ts: iso(-4 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW, sources: ['claude'],
  });
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].state, 'done');
  assert.equal(page.complete, true);
});

test('SESSION-25: a source label that is not a label cannot cross the boundary', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const unwearable = '/Users/example/private/transcript.txt';
  const page = projectSessions({
    records: [
      { source: unwearable, instance_id: '1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW,
  });
  const serialised = JSON.stringify(page);
  assert.equal(serialised.includes(unwearable), false, 'an unusable source label never reaches the client');
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].provenance.complete, false);
  assert.equal(page.sessions[0].provenance.reason, 'undeclared-source');
  assert.equal(page.complete, false);
});

test('SESSION-26: a composite source declares its sources through read()', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'composite',
    read: () => ({
      observedAt: iso(0),
      sources: ['claude', 'codex'],
      records: [
        { source: 'claude', instance_id: '1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000), runtime: 'claude' },
        { source: 'codex', instance_id: '1', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-540 * 60_000), runtime: 'codex' },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW, staleAfterSeconds: 12 * 3600 });
  assert.equal(page.sessions.length, 2);
  assert.deepEqual(page.sessions.map((session) => session.provenance.source).sort(), ['claude', 'codex']);
  assert.equal(page.complete, true);
  assert.deepEqual([...page.sources].sort(), ['claude', 'codex', 'composite'], 'the page names what it speaks for');

  // A source that declares nothing keeps slice 1's single-source behaviour.
  const single = await readSessions({
    sessionSource: { id: 'event-log', read: () => ({ observedAt: iso(0), records: [{ instance_id: '1', type: 'HEARTBEAT', event_id: 'c', ts: iso(-2 * 60_000) }] }) },
    now: () => NOW, staleAfterSeconds: 12 * 3600,
  });
  assert.equal(single.sessions.length, 1);
  assert.ok(single.sessions[0].id.startsWith('event-log:'));
  assert.equal(single.complete, true);
});

// --- liveness and attention are two axes (#87) ----------------------------
//
// A session can be working *and* waiting on the owner at the same time: the
// process keeps heartbeating while the thing it needs answered stays
// unanswered. Slice 1 folded both into one `state`, so whichever record came
// last won. These cases pin the split: `liveness` answers "is the process
// working, and when was that last observed", `attention` answers "is the owner
// being waited on, and since when", and `state` is derived from both so the
// slice-1 client keeps working unmodified.

test('SESSION-27: a heartbeat after a blocker does not overwrite the wait', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
      { instance_id: 's', type: 'HEARTBEAT', event_id: 'b', ts: iso(-1 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW,
  });
  assert.equal(page.sessions.length, 1);
  const [session] = page.sessions;

  assert.equal(session.state, 'waiting', 'the owner is still being waited on; a heartbeat is not an answer');
  assert.equal(session.liveness.state, 'working', 'the process is working, and that is still true');
  assert.equal(session.liveness.observed_at, iso(-1 * 60_000));
  assert.equal(session.liveness.stale, false);
  assert.equal(session.attention.open, true);
  assert.equal(session.attention.kind, 'blocker');
  assert.equal(session.attention.since, iso(-9 * HOUR_MS), 'since is when the wait started, never rewritten by later activity');
  assert.equal(session.stale, false);
  assert.equal(session.provenance.complete, true);
});

test('SESSION-28: an open wait does not expire with the staleness window', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // The issue measured 14 -> waiting, 16 -> unknown, 540 -> unknown at the
  // default 900 s window. An open wait is not an expired fact: only the age of
  // the observation belongs in `stale`.
  for (const minutes of [14, 16, 540]) {
    const page = projectSessions({
      records: [{ instance_id: 's', type: 'BLOCKER_REPORTED', event_id: `e${minutes}`, ts: iso(-minutes * 60_000) }],
      observedAt: iso(0), now: () => NOW,
    });
    const [session] = page.sessions;
    assert.equal(session.state, 'waiting', `${minutes}m: an open wait is still open`);
    assert.equal(session.attention.open, true, `${minutes}m: the attention item is open`);
    assert.equal(session.attention.since, iso(-minutes * 60_000), `${minutes}m: the age of the wait is reported`);
    assert.equal(session.liveness.state, 'unknown', `${minutes}m: no liveness record was ever reported`);
  }

  // A blocker inside the window is fully observed, and says so.
  const fresh = projectSessions({
    records: [{ instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'f', ts: iso(-14 * 60_000) }],
    observedAt: iso(0), now: () => NOW,
  }).sessions[0];
  assert.equal(fresh.stale, false);
  assert.equal(fresh.provenance.complete, true);

  // Past the window the wait is unchanged; the doubt is about liveness only.
  const old = projectSessions({
    records: [{ instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'g', ts: iso(-540 * 60_000) }],
    observedAt: iso(0), now: () => NOW,
  }).sessions[0];
  assert.equal(old.state, 'waiting');
  assert.equal(old.stale, true, 'the observation is old, and the row says so without hiding the wait');
});

test('SESSION-29: an ended session closes its attention item', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-30 * 60_000) },
      { instance_id: 's', type: 'SESSION_ENDED', event_id: 'b', ts: iso(-10 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW,
  });
  const [session] = page.sessions;
  assert.equal(session.state, 'done', 'a session that ended is not still waiting');
  assert.equal(session.attention.open, false);
  assert.equal(session.attention.since, null);

  // A fresh blocker in the same session opens a new wait.
  const again = projectSessions({
    records: [
      { instance_id: 's', type: 'SESSION_ENDED', event_id: 'a', ts: iso(-30 * 60_000) },
      { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-5 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW,
  }).sessions[0];
  assert.equal(again.state, 'waiting');
  assert.equal(again.attention.since, iso(-5 * 60_000));
});

test('SESSION-30: every row carries both axes, and a quiet row carries neither', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 'busy', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000) },
      { instance_id: 'parked', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-9 * HOUR_MS) },
      { instance_id: 'quiet', type: 'HANDOFF_WRITTEN', event_id: 'c', ts: iso(-2 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW,
  });
  const byLiveness = Object.fromEntries(page.sessions.map((session) => [session.liveness.state, session]));

  assert.deepEqual(Object.keys(byLiveness).sort(), ['unknown', 'working']);
  for (const session of page.sessions) {
    assert.equal(typeof session.liveness, 'object');
    assert.equal(typeof session.attention, 'object');
    assert.equal(typeof session.attention.open, 'boolean');
    // The slice-1 fields are still there, with the derived state the client reads.
    assert.ok(['working', 'waiting', 'done', 'stopped', 'unknown'].includes(session.state));
    assert.equal(typeof session.stale, 'boolean');
    assert.equal(typeof session.provenance.complete, 'boolean');
  }
  // A neutral-only record reports neither axis.
  const quiet = page.sessions.find((session) => session.liveness.state === 'unknown' && !session.attention.open);
  assert.ok(quiet, 'a session with only a neutral record has no liveness and no attention');
  assert.equal(quiet.attention.open, false);
  assert.equal(quiet.attention.since, null);
  assert.equal(quiet.state, 'unknown');
});

// --- owner-readable order and attributable cap (#88) -----------------------
//
// The list used to be sorted by the raw session key and then sliced to the
// page limit. The key is the source's own identifier, which the projection
// hashes before it crosses to the client, so both the order the owner read and
// which rows survived the cap were decisions of a SHA-256 digest. These cases
// pin the replacement: the cap prefers the rows that need a decision, the
// order is one an owner can read, and a row withheld by the cap is still named.

const rec = (id, type, minutes, eventId, extra = {}) => ({
  instance_id: id, type, event_id: eventId, ts: iso(-minutes * 60_000), runtime: 'harness-a', ...extra,
});

test('SESSION-31: the cap keeps the row that needs a decision, not the digest order', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // The repro from #88: a parked session, one working now, one done, one new.
  const records = [
    rec('claude-session-parked', 'BLOCKER_REPORTED', 540, 'e1'),
    rec('claude-session-working', 'HEARTBEAT', 2, 'e2'),
    rec('claude-session-done', 'SESSION_ENDED', 30, 'e3'),
    rec('claude-session-new', 'SESSION_STARTED', 1, 'e4'),
  ];
  const page = projectSessions({ records, observedAt: iso(0), now: () => NOW, limit: 2 });

  assert.deepEqual(page.sessions.map((session) => session.state), ['waiting', 'working'],
    'the nine-hour wait and the session working now are the two rows that survive');
  assert.equal(page.sessions[0].attention.since, iso(-540 * 60_000));
  assert.equal(page.dropped, 2, 'both withheld rows are counted');
  assert.deepEqual(page.dropped_sessions.map((session) => session.state), ['working', 'unknown'],
    'the withheld rows are named, in the same order they would have been shown');
  assert.ok(page.incomplete_reasons.includes('truncated'), 'the page still says the list was cut');

  // A cap of 4 shows everything in the same order, so the cap only removes
  // rows from the end of one stable order rather than choosing a subset.
  const whole = projectSessions({ records, observedAt: iso(0), now: () => NOW, limit: 4 });
  assert.deepEqual(whole.sessions.map((session) => session.id), [
    ...page.sessions.map((session) => session.id),
    ...page.dropped_sessions.map((session) => session.id),
  ]);
  assert.equal(whole.dropped, 0);
  assert.deepEqual(whole.dropped_sessions, []);
});

test('SESSION-32: waiting rows come first, oldest wait first, and survive the cap', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const records = [
    rec('busy', 'HEARTBEAT', 1, 'a'),
    rec('waiting-since-now', 'BLOCKER_REPORTED', 5, 'b'),
    rec('waiting-since-long-ago', 'BLOCKER_REPORTED', 600, 'c'),
  ];
  const page = projectSessions({ records, observedAt: iso(0), now: () => NOW, limit: 2 });

  assert.deepEqual(page.sessions.map((session) => session.state), ['waiting', 'waiting']);
  assert.deepEqual(page.sessions.map((session) => session.attention.since),
    [iso(-600 * 60_000), iso(-5 * 60_000)], 'the longest wait is the most urgent row');
  assert.equal(page.dropped, 1);
  assert.equal(page.dropped_sessions[0].state, 'working', 'the busy row is the one withheld');
});

test('SESSION-33: a working row is ordered newest first and before a finished one', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      rec('ended', 'SESSION_ENDED', 1, 'a'),
      rec('quiet', 'HANDOFF_WRITTEN', 1, 'b'),
      rec('older-heartbeat', 'HEARTBEAT', 8, 'c'),
      rec('newest-heartbeat', 'HEARTBEAT', 2, 'd'),
    ],
    observedAt: iso(0), now: () => NOW,
  });
  // No row here is waiting: a finished session and an unknown one rank below
  // the sessions that are demonstrably working, and among those the newest
  // observation is read first.
  assert.deepEqual(page.sessions.map((session) => session.state), ['working', 'working', 'unknown', 'done']);
  assert.equal(page.sessions[0].observed_at, iso(-2 * 60_000));
  assert.equal(page.sessions[1].observed_at, iso(-8 * 60_000));
});

test('SESSION-34: the order does not depend on the identifier or the record order', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const variants = [
    // Same four sessions under two different identifier sets: the digest order
    // of one is the reverse of the other, and the projection must not notice.
    [
      rec('a', 'HEARTBEAT', 2, 'e1'),
      rec('b', 'BLOCKER_REPORTED', 300, 'e2'),
      rec('c', 'SESSION_ENDED', 40, 'e3'),
      rec('d', 'HANDOFF_WRITTEN', 3, 'e4'),
    ],
    [
      rec('w', 'HANDOFF_WRITTEN', 3, 'f4'),
      rec('x', 'SESSION_ENDED', 40, 'f3'),
      rec('y', 'BLOCKER_REPORTED', 300, 'f2'),
      rec('z', 'HEARTBEAT', 2, 'f1'),
    ],
  ];
  // The window is wide enough that the 40-minute `done` is not stale: this
  // case is about the order, not about the staleness rule.
  const pages = variants.map((records) => projectSessions({
    records, observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  }));
  assert.deepEqual(pages[0].sessions.map((session) => session.state), ['waiting', 'working', 'unknown', 'done']);
  assert.deepEqual(pages[1].sessions.map((session) => session.state), ['waiting', 'working', 'unknown', 'done']);
  for (const page of pages) {
    assert.equal(page.sessions.length, 4, 'no row is lost or merged');
  }
});

test('SESSION-35: every session is either returned or named, and an unthinned page says nothing was withheld', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const records = Array.from({ length: 7 }, (_, i) => rec(`s${i}`, 'HEARTBEAT', i + 1, `e${i}`));
  const page = projectSessions({ records, observedAt: iso(0), now: () => NOW, limit: 3 });
  assert.equal(page.sessions.length, 3);
  assert.equal(page.dropped, 4);
  assert.equal(page.sessions.length + page.dropped, 7, 'every session is returned or counted');
  assert.equal(page.dropped_sessions.length, 4, 'and each withheld row is attributable by id');
  const shown = new Set(page.sessions.map((session) => session.id));
  for (const withheld of page.dropped_sessions) {
    assert.equal(typeof withheld.id, 'string');
    assert.equal(shown.has(withheld.id), false, 'a row is either shown or withheld, never both');
  }

  const whole = projectSessions({ records, observedAt: iso(0), now: () => NOW, limit: 7 });
  assert.equal(whole.dropped, 0);
  assert.deepEqual(whole.dropped_sessions, []);
  assert.equal(whole.incomplete_reasons.includes('truncated'), false);
});

test('SESSION-36: an unidentified row is ordered with the rest instead of crashing the projection', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // A record that cannot name its session becomes one `id: null` pseudo-row
  // that carries no liveness or attention axes. The order reads both axes, so
  // it must tolerate that row: before the guard it threw on `attention.open`
  // and the whole page (with the blocker on it) disappeared.
  const page = projectSessions({
    records: [
      rec('busy', 'HEARTBEAT', 2, 'a'),
      rec('parked', 'BLOCKER_REPORTED', 300, 'b'),
      event({ type: 'SESSION_STARTED', ts: iso(-1 * 60_000) }),
    ],
    observedAt: iso(0), now: () => NOW,
  });

  assert.equal(page.sessions.length, 3, 'the identified rows and the unidentified row all survive');
  const states = page.sessions.map((session) => session.state);
  assert.equal(states[0], 'waiting', 'the wait is still the first thing an owner reads');
  assert.ok(states.includes('unknown'), 'the unidentified row is still shown');
  assert.equal(page.sessions.filter((session) => session.id === null).length, 1);
  assert.equal(page.dropped, 0);
});
