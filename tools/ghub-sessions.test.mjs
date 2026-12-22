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
  const secret = '/private/fixture/transcript.txt';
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

test('SESSION-8: a surface with no home is reported unsupported, not implied', async () => {
  const dir = eventsDir(TWO_SESSIONS);
  await withServer(options(dir), async (running) => {
    const page = await sessions(running);
    assert.ok(Array.isArray(page.unsupported) && page.unsupported.length > 0);
    const ids = page.unsupported.map((entry) => entry.id).sort();
    // Only a surface with no home anywhere is listed here. start, interrupt
    // and resume are host command types, changes has its own authenticated
    // read, and policy runs inside the host (#94); each is reported by the
    // route that owns it, so this projection must not claim them as
    // unsupported (#84's rule, applied to all five surfaces).
    assert.deepEqual(ids, ['terminal']);
    for (const entry of page.unsupported) {
      assert.equal(entry.status, 'unsupported');
      assert.equal(typeof entry.label, 'string');
      assert.ok(typeof entry.detail === 'string' && entry.detail.length > 0);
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
    sourceStatus: [{ id: 'claude', read: true }, { id: 'codex', read: true }],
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
    sourceStatus: [{ id: 'claude', read: true }],
  });
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].state, 'done');
  assert.equal(page.complete, true);
});

test('SESSION-25: a source label that is not a label cannot cross the boundary', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const unwearable = '/private/fixture/transcript.txt';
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
      source_status: [{ id: 'claude', read: true }, { id: 'codex', read: true }],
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

// --- the page orders and caps by what the owner can act on (#88) ----------
//
// The list used to be sorted by the raw session key and then sliced, so the
// order was the sort order of a digest and the cap dropped whichever rows the
// hash happened to put last: a parked blocker was exactly as likely to be cut
// as an idle session, and nothing said which rows were withheld. These cases
// pin the reading order (waiting -> working -> done/stopped -> unknown, newest
// first inside a rank, trusted sources before undeclared ones) and pin that
// what the cap withheld stays attributable.

test('SESSION-31: the cap keeps the rows the owner has to act on', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 'parked', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
      { instance_id: 'working', type: 'HEARTBEAT', event_id: 'b', ts: iso(-2 * 60_000) },
      { instance_id: 'done', type: 'SESSION_ENDED', event_id: 'c', ts: iso(-30 * 60_000) },
      { instance_id: 'new', type: 'SESSION_STARTED', event_id: 'd', ts: iso(-1 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW, limit: 2, staleAfterSeconds: 12 * 3600,
  });

  assert.equal(page.sessions.length, 2, 'the cap still bounds the page');
  assert.deepEqual(page.sessions.map((session) => session.state), ['waiting', 'working'],
    'the two rows that survive are the ones that need a decision, not the two the digest sorted first');
  assert.ok(page.incomplete_reasons.includes('truncated'));

  // The rows the cap withheld are named by state, so an owner can see what is
  // missing rather than only that something is. Both surviving slots went to
  // the two ranks above `done`, so the second `working` row and the finished
  // one are what fell off.
  assert.equal(page.dropped.total, 2);
  assert.deepEqual(page.dropped.by_state, { working: 1, done: 1 });
});

test('SESSION-32: the cap does not let an undeclared source displace a trusted row', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // The measurement recorded on #88: five records from a source the page never
  // declared, sorted first by their label, pushed the one trusted blocker off
  // the page.
  const records = [{ source: 'claude', instance_id: 'real', type: 'BLOCKER_REPORTED', event_id: 'x', ts: iso(-60_000) }];
  for (let i = 0; i < 5; i += 1) {
    records.push({ source: 'aaa-noise', instance_id: `n${i}`, type: 'HEARTBEAT', event_id: `n${i}`, ts: iso(-60_000) });
  }
  const page = projectSessions({
    records, observedAt: iso(0), now: () => NOW, sources: ['claude'], limit: 3, staleAfterSeconds: 12 * 3600,
  });

  assert.equal(page.sessions.length, 3);
  assert.equal(page.sessions[0].provenance.source, 'claude', 'a trusted row is never displaced by an undeclared one');
  assert.equal(page.sessions[0].state, 'waiting');
  assert.deepEqual(page.sessions.slice(1).map((session) => session.provenance.source), ['aaa-noise', 'aaa-noise'],
    'undeclared rows fill the remaining slots instead of taking them all');
  assert.equal(page.dropped.total, 3);
  assert.deepEqual(page.dropped.by_state, { working: 3 });
});

test('SESSION-33: inside a rank the newest observation reads first, and ties are stable', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const records = [
    { instance_id: 'old', type: 'HEARTBEAT', event_id: 'a', ts: iso(-30 * 60_000) },
    { instance_id: 'recent', type: 'HEARTBEAT', event_id: 'b', ts: iso(-2 * 60_000) },
    // Two sessions at the same instant: the tie must not depend on hash order.
    { instance_id: 'tie-b', type: 'HEARTBEAT', event_id: 'c', ts: iso(-10 * 60_000) },
    { instance_id: 'tie-a', type: 'HEARTBEAT', event_id: 'd', ts: iso(-10 * 60_000) },
  ];
  const read = () => projectSessions({
    records, observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  });
  const first = read();
  assert.deepEqual(first.sessions.map((session) => session.observed_at),
    [iso(-2 * 60_000), iso(-10 * 60_000), iso(-10 * 60_000), iso(-30 * 60_000)],
    'a rank reads newest first');
  assert.deepEqual(first.sessions.map((session) => session.id), read().sessions.map((session) => session.id),
    'the same page orders the same way on every read');

  // An unidentified row is the least legible row on the page, and it obeys the
  // same cap as everything else instead of being appended past it.
  const withGhost = projectSessions({
    records: [...records, { type: 'HEARTBEAT', event_id: 'e', ts: iso(-60_000) }],
    observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600, limit: 4,
  });
  assert.equal(withGhost.sessions.length, 4, 'the cap bounds every row, including an unidentified one');
  assert.equal(withGhost.sessions.some((session) => session.id === null), false);
  assert.deepEqual(withGhost.dropped.by_state, { unknown: 1 });
  // The one withheld row had no id to name, which is not the same thing as the
  // naming bound cutting the list short: `ids_truncated` says the names ran out
  // at 50, not that a row was unnameable.
  assert.deepEqual(withGhost.dropped.ids, []);
  assert.equal(withGhost.dropped.ids_truncated, false,
    'an unnameable withheld row does not claim the id bound was hit');
  assert.ok(withGhost.incomplete_reasons.includes('missing-session-id'),
    'a withheld unidentified record is still named at page level');
});

test('SESSION-34: an untruncated page reports nothing dropped', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 'parked', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
      { instance_id: 'working', type: 'HEARTBEAT', event_id: 'b', ts: iso(-2 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  });
  assert.equal(page.complete, true);
  assert.deepEqual(page.dropped, { total: 0, by_state: {}, ids: [], ids_truncated: false });
  assert.equal(page.incomplete_reasons.includes('truncated'), false);
  assert.deepEqual(page.sessions.map((session) => session.state), ['waiting', 'working']);
});

test('SESSION-35: inside the waiting rank the longest wait reads first', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  // Both rows are open waits, so both are rank `waiting`; only the age of the
  // wait distinguishes them. Reading a wait by recency would put the fresher
  // block above the one that has been parked for nine hours, which is the
  // opposite of urgent (#88).
  const page = projectSessions({
    records: [
      { instance_id: 'parked-9h', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
      { instance_id: 'parked-2m', type: 'BLOCKER_REPORTED', event_id: 'b', ts: iso(-2 * 60_000) },
      // A session that is working *and* waiting is still waiting first: the
      // owner owes it an answer, and the age of the wait is what orders it.
      { instance_id: 'busy-wait', type: 'BLOCKER_REPORTED', event_id: 'c', ts: iso(-3 * HOUR_MS) },
      { instance_id: 'busy-wait', type: 'HEARTBEAT', event_id: 'd', ts: iso(-60_000) },
    ],
    observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  });

  assert.deepEqual(page.sessions.map((session) => session.attention.since),
    [iso(-9 * HOUR_MS), iso(-3 * HOUR_MS), iso(-2 * 60_000)],
    'the oldest wait is the row an owner should read first');
  assert.deepEqual(page.sessions.map((session) => session.state), ['waiting', 'waiting', 'waiting']);

  // Recency still governs the ranks that are not a wait.
  const mixed = projectSessions({
    records: [
      { instance_id: 'done-old', type: 'SESSION_ENDED', event_id: 'a', ts: iso(-50 * 60_000) },
      { instance_id: 'done-new', type: 'SESSION_ENDED', event_id: 'b', ts: iso(-5 * 60_000) },
    ],
    observedAt: iso(0), now: () => NOW, staleAfterSeconds: 12 * 3600,
  });
  assert.deepEqual(mixed.sessions.map((session) => session.observed_at),
    [iso(-5 * 60_000), iso(-50 * 60_000)],
    'a finished row is read newest first, not oldest first');
});

test('SESSION-36: a withheld row stays attributable by id, and the count stays exact past the bound', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [
      { instance_id: 'working-a', type: 'HEARTBEAT', event_id: 'a', ts: iso(-5 * 60_000) },
      { instance_id: 'working-b', type: 'HEARTBEAT', event_id: 'b', ts: iso(-4 * 60_000) },
      { instance_id: 'parked', type: 'BLOCKER_REPORTED', event_id: 'c', ts: iso(-9 * HOUR_MS) },
    ],
    observedAt: iso(0), now: () => NOW, limit: 1, staleAfterSeconds: 12 * 3600,
  });

  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].state, 'waiting');
  assert.equal(page.dropped.total, 2);
  // The two withheld rows are named in the same opaque id shape a shown row
  // carries, so a reader can follow one across pages without a raw identifier.
  assert.equal(page.dropped.ids.length, 2);
  for (const id of page.dropped.ids) assert.match(id, /^event-log:[0-9a-f]{32}$/);
  assert.equal(page.dropped.ids_truncated, false);
  assert.equal(new Set(page.dropped.ids).size, 2, 'the two ids are distinct');
  // A named withheld id is never also on the page.
  for (const id of page.dropped.ids) {
    assert.equal(page.sessions.some((session) => session.id === id), false);
  }

  // Past the naming bound the count is still exact and the page says the names
  // stopped, so a large source cannot silently shrink its own attribution.
  const many = Array.from({ length: 60 }, (_, i) => ({
    instance_id: `s${i}`, type: 'HEARTBEAT', event_id: `e${i}`, ts: iso(-(i + 1) * 60_000),
  }));
  const bounded = projectSessions({
    records: many, observedAt: iso(0), now: () => NOW, limit: 1, staleAfterSeconds: 12 * 3600,
  });
  assert.equal(bounded.dropped.total, 59, 'the count is exact past the naming bound');
  assert.equal(bounded.dropped.ids.length, 50);
  assert.equal(bounded.dropped.ids_truncated, true);

  // A mixed page proves the two questions are answered separately: 48 named
  // ids, one unnamed row withheld, and no more nameable rows than the bound —
  // total is 49, `ids` names 48, and the names did not run out.
  const mixed = Array.from({ length: 50 }, (_, i) => ({
    instance_id: `s${i}`, type: 'HEARTBEAT', event_id: `e${i}`, ts: iso(-(i + 1) * 60_000),
  }));
  mixed.push({ type: 'HEARTBEAT', event_id: 'ghost', ts: iso(-60 * 60_000) });
  const withGhost = projectSessions({
    records: mixed, observedAt: iso(0), now: () => NOW, limit: 2, staleAfterSeconds: 12 * 3600,
  });
  assert.equal(withGhost.dropped.total, 49);
  assert.equal(withGhost.dropped.ids.length, 48);
  assert.equal(withGhost.dropped.ids_truncated, false,
    'the bound withheld no name here: every nameable withheld row is named');
  assert.deepEqual(withGhost.dropped.by_state, { working: 48, unknown: 1 });
});

test('SESSION-37: a new block after session-ended reports its own since rather than the earlier wait', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const t1 = iso(-30 * 60_000);
  const t2 = iso(-20 * 60_000);
  const t3 = iso(-5 * 60_000);
  const page = projectSessions({
    records: [
      { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: t1 },
      { instance_id: 's', type: 'SESSION_ENDED', event_id: 'b', ts: t2 },
      { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'c', ts: t3 },
    ],
    observedAt: iso(0),
    now: () => NOW,
  });
  const [session] = page.sessions;
  assert.equal(session.state, 'waiting');
  assert.equal(session.attention.open, true);
  assert.equal(session.attention.since, t3);
});

// --- a probe's session declaration (#89, scope items 1-2) ------------------
//
// `read()` could only say "here are records". A probe that has a session
// attached and nothing to report had no way to say so, so the silent session —
// the one the owner must see — was indistinguishable from a session that is not
// there. And the six fields a probe can prove about a session (workspace,
// channel, turn, queue depth, last inbound/outbound) had nowhere to live: a
// record is a timed event, and these are current state with no instant of their
// own.
//
// So `read()` may also declare `sessions`. A declaration is per-session state,
// not an event: it produces a row on its own, and every field it does not prove
// is null ('unknown' for `channel`), named in `provenance.unproven`, and the
// row's `provenance.complete` goes false. A source that never declares
// `sessions` is unaffected, down to the absence of these keys on its rows.

test('SESSION-38: a declared session with nothing to report is a row, not an absence', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'codex',
    read: () => ({ observedAt: iso(0), records: [], sessions: [{ id: 'sess-1', harness: 'codex' }] }),
  };
  const page = await readSessions({
    sessionSource: source, now: () => NOW, harnesses: new Map([['codex', 'Codex']]),
  });

  assert.equal(page.sessions.length, 1, 'a silent session is the one the owner must see');
  const [session] = page.sessions;
  assert.equal(session.state, 'unknown', 'nothing was observed about what the process is doing');
  assert.equal(session.liveness.state, 'unknown');
  assert.equal(session.liveness.observed_at, null);
  assert.equal(session.attention.open, false);
  assert.equal(session.attention.kind, null);

  // The probe looked just now and saw the session, so the row is current; what
  // it could not report is the process, not the existence.
  assert.equal(session.observed_at, iso(0));
  assert.equal(session.stale, false);
  assert.equal(session.harness, 'Codex', 'the declaration names the harness, and labels stay allowlisted');
  assert.equal(session.workspace, null);

  assert.equal(session.provenance.reason, 'no-observation');
  assert.equal(session.provenance.complete, false);
  // Seven questions, not six: the six probe fields, plus whether the owner is
  // being waited on. A declaration that names a session and never addresses
  // attention has left the one question this slice exists for unanswered, so it
  // is named here rather than counted as a silence.
  assert.deepEqual(session.provenance.unproven,
    ['workspace', 'channel', 'turn', 'queue_depth', 'last_inbound_at', 'last_outbound_at',
      'attention']);

  // The page neither calls itself complete nor explains itself with a reason it
  // never earned: this source was read, it declared a session, that session
  // said nothing.
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('no-observation'));
  assert.equal(page.incomplete_reasons.includes('empty-source'), false,
    'the source is not empty; it named a session');
});

test('SESSION-39: the six probe fields cross the boundary, and proven ones are not flagged', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      records: [{ instance_id: 'sess-1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000) }],
      sessions: [{
        id: 'sess-1',
        harness: 'codex',
        workspace: '/work/garden-hub',
        channel: 'connected',
        turn: { started_at: iso(-3 * 60_000) },
        queue_depth: 2,
        last_inbound_at: iso(-4 * 60_000),
        last_outbound_at: iso(-5 * 60_000),
        // The row is only certifiable if the probe also answered the wait
        // question. `{open:false}` is the explicit "I looked and nobody is
        // waiting", which is an answer; omitting it — or sending `null`, which
        // carries no evidence of looking (#137) — would leave that question
        // unproven and the row incomplete however many of the six it proved.
        attention: { open: false },
      }],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });
  const [session] = page.sessions;

  assert.equal(session.workspace, '/work/garden-hub');
  assert.equal(session.channel, 'connected');
  assert.deepEqual(session.turn, { started_at: iso(-3 * 60_000) });
  assert.equal(session.queue_depth, 2);
  assert.equal(session.last_inbound_at, iso(-4 * 60_000));
  assert.equal(session.last_outbound_at, iso(-5 * 60_000));

  // Nothing was left unproven, so the row is certified and carries no list to
  // explain. `unproven` absent is the difference between "this source was never
  // asked" and "this source proved everything".
  assert.equal(session.provenance.complete, true);
  assert.equal(session.provenance.reason, null);
  assert.equal('unproven' in session.provenance, false);
  assert.equal(page.complete, true);
});

test('SESSION-40: queue_depth is null unless observed, and 0 is an observation', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'probe',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        // An empty queue the probe actually looked at is a claim: it stays 0.
        { id: 'empty', harness: 'codex', queue_depth: 0 },
        // Absent is not empty; the field defaults to nothing, never to healthy.
        { id: 'absent', harness: 'codex' },
        // A value of the wrong shape is not a depth either.
        { id: 'stringy', harness: 'codex', queue_depth: '3' },
        { id: 'negative', harness: 'codex', queue_depth: -1 },
        { id: 'fractional', harness: 'codex', queue_depth: 1.5 },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });
  assert.equal(page.sessions.length, 5);
  const depths = page.sessions.map((session) => session.queue_depth).sort((a, b) => {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  });
  assert.deepEqual(depths, [0, null, null, null, null],
    'one row proved an empty queue; four could not prove a depth and say null rather than 0');

  // And a row that could not prove its depth says so, instead of implying the
  // queue is empty.
  for (const session of page.sessions) {
    if (session.queue_depth !== null) continue;
    assert.ok(session.provenance.unproven.includes('queue_depth'));
  }
});

test('SESSION-41: a declared session that has records keeps both axes and the declared fields', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      records: [
        { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
        { instance_id: 's', type: 'HEARTBEAT', event_id: 'b', ts: iso(-1 * 60_000) },
      ],
      sessions: [{ id: 's', harness: 'codex', workspace: '/work/garden-hub' }],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });
  const [session] = page.sessions;

  // The wait comes from the records and is unaffected by the declaration.
  assert.equal(session.state, 'waiting');
  assert.equal(session.attention.since, iso(-9 * HOUR_MS));
  assert.equal(session.liveness.state, 'working');
  // The path comes from the declaration.
  assert.equal(session.workspace, '/work/garden-hub');
  // The row is fresh (a heartbeat a minute ago), so staleness is not its reason;
  // what is missing is the five fields this probe cannot prove.
  assert.equal(session.stale, false);
  assert.equal(session.provenance.reason, 'probe-fields-unproven');
  assert.equal(session.provenance.complete, false);
  assert.deepEqual(session.provenance.unproven,
    ['channel', 'turn', 'queue_depth', 'last_inbound_at', 'last_outbound_at']);
});

test('SESSION-42: a declaration that cannot name its session is not a session', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        { harness: 'codex' },
        { id: '   ', harness: 'codex' },
        { id: null, harness: 'codex' },
        { id: 'ok', harness: 'codex' },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });

  assert.equal(page.sessions.length, 1, 'only the declaration that names itself becomes a row');
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('missing-session-id'));
});

test('SESSION-43: a source that declares no sessions keeps slice 1 behaviour exactly', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const records = [
    { instance_id: 'run-a', type: 'HEARTBEAT', event_id: 'a', ts: iso(-2 * 60_000) },
  ];

  const undeclared = projectSessions({ records, observedAt: iso(0), now: () => NOW });
  const emptyDeclaration = projectSessions({
    records, declaredSessions: [], observedAt: iso(0), now: () => NOW,
  });

  for (const page of [undeclared, emptyDeclaration]) {
    const [session] = page.sessions;
    assert.equal(session.state, 'working');
    // The six keys are absent, not null: this source was never asked these
    // questions, so it has no unproven claim to report. Emitting nulls here
    // would make every existing source permanently incomplete.
    for (const key of ['channel', 'turn', 'queue_depth', 'last_inbound_at', 'last_outbound_at']) {
      assert.equal(key in session, false, `${key} is absent on an undeclared row`);
    }
    assert.equal('unproven' in session.provenance, false);
    assert.equal(session.provenance.complete, true);
    assert.equal(page.complete, true);
  }

  // And a declaration that says nothing at all is still a row, because the
  // probe named the session: silence is the fact, not an absence.
  const declared = projectSessions({
    records: [], declaredSessions: [{ id: 'quiet', harness: 'codex' }],
    observedAt: iso(0), now: () => NOW,
  });
  assert.equal(declared.sessions.length, 1);
  assert.equal(declared.sessions[0].state, 'unknown');
});

test('SESSION-44: a declaration from an undeclared source is shown, never vouched for', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'composite',
    read: () => ({
      observedAt: iso(0),
      sources: ['codex'],
      records: [],
      sessions: [
        { id: '1', source: 'codex', harness: 'codex', workspace: '/a' },
        { id: '1', source: 'claude', harness: 'claude', workspace: '/b' },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });

  // Two harnesses may each legitimately use "1"; the declaration carries the
  // same source label a record does, so the two stay two sessions.
  assert.equal(page.sessions.length, 2);
  assert.deepEqual(page.sessions.map((session) => session.provenance.source).sort(), ['claude', 'codex']);
  assert.equal(new Set(page.sessions.map((session) => session.id)).size, 2);

  const unvouched = page.sessions.find((session) => session.provenance.source === 'claude');
  assert.equal(unvouched.provenance.complete, false);
  assert.equal(unvouched.provenance.reason, 'undeclared-source');
  assert.equal(unvouched.workspace, '/b', 'the row is shown with what it declared, not dropped');
  assert.ok(page.incomplete_reasons.includes('undeclared-source'));
});

test('SESSION-45: a declared wait crosses without records, and its class is only what was proved', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'reasonix',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        // A card the probe can classify: the owner may allow or deny.
        { id: 'tool', harness: 'reasonix', attention: { open: true, kind: 'permission', since: iso(-9 * HOUR_MS), summary: 'Run tests?' } },
        // A wait the probe saw but cannot classify. The class is null, and the
        // row still reports the wait: silence is the failure this exists to stop.
        { id: 'unclassified', harness: 'reasonix', attention: { open: true, kind: 'plan_approval', since: iso(-2 * HOUR_MS) } },
        // Explicitly nothing waiting. Not the same as never asked, and only
        // `{open:false}` is explicit enough to say it (#137).
        { id: 'idle', harness: 'reasonix', attention: { open: false } },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });

  const waiting = page.sessions.filter((s) => s.state === 'waiting');
  assert.equal(waiting.length, 2, 'a wait observed with no records is still a wait');

  const proven = page.sessions.find((s) => s.attention.kind === 'permission');
  assert.equal(proven.state, 'waiting');
  assert.equal(proven.attention.open, true);
  assert.equal(proven.attention.since, iso(-9 * HOUR_MS));
  assert.equal(proven.attention.summary, 'Run tests?');
  assert.ok(proven.provenance.unproven.includes('channel'),
    'the six probe fields are still unproven on a row that proved its wait');

  const unclassified = page.sessions.find((s) => s.attention.open && s.attention.kind === null);
  assert.ok(unclassified, 'a fourth kind is never invented; the class stays null');
  assert.equal(unclassified.state, 'waiting');
  assert.equal(unclassified.provenance.reason, 'attention-kind-unproven');

  const idle = page.sessions.find((s) => s.attention.open === false);
  assert.equal(idle.state, 'unknown', 'no liveness and no wait is unknown, never done');
});

test('SESSION-46: a wait with no proven age is representable, and the age is never the read instant', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'reasonix',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        // A live card whose appearance instant nothing records (verified: the
        // Reasonix decision path carries no timestamp at all).
        { id: 'undated', harness: 'reasonix', attention: { open: true, kind: 'permission' } },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });
  const [session] = page.sessions;

  assert.equal(session.attention.open, true, 'the wait is reported even though its age is unknown');
  assert.equal(session.attention.since, null, 'the read instant must not become the wait age');
  assert.equal(session.state, 'waiting');
  assert.equal(session.provenance.reason, 'attention-since-unproven');
  assert.equal(session.provenance.complete, false);
  assert.ok(session.provenance.unproven.includes('attention-since'));
});

test('SESSION-47: an undated wait sorts after every dated one, and is never dropped', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'reasonix',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        { id: 'undated', harness: 'reasonix', attention: { open: true, kind: 'permission' } },
        { id: 'one-hour', harness: 'reasonix', attention: { open: true, kind: 'permission', since: iso(-1 * HOUR_MS) } },
        { id: 'nine-hours', harness: 'reasonix', attention: { open: true, kind: 'permission', since: iso(-9 * HOUR_MS) } },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });

  assert.equal(page.sessions.length, 3, 'an unknown age cannot make a row disappear');
  assert.deepEqual(
    page.sessions.map((s) => s.attention.since),
    [iso(-9 * HOUR_MS), iso(-1 * HOUR_MS), null],
    'longest proven wait first; an unknown age claims neither end of the order',
  );
});

test('SESSION-48: a declared summary is flattened and bounded, and a bad one costs only itself', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'reasonix',
    read: () => ({
      observedAt: iso(0),
      records: [],
      sessions: [
        { id: 'multiline', harness: 'reasonix', attention: { open: true, kind: 'permission', summary: 'Run\nrm -rf /\t?' } },
        { id: 'toolong', harness: 'reasonix', attention: { open: true, kind: 'permission', summary: 'x'.repeat(281) } },
        { id: 'control', harness: 'reasonix', attention: { open: true, kind: 'permission', summary: 'bell\u0007' } },
      ],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });

  const multiline = page.sessions.find((s) => s.attention.summary === 'Run rm -rf / ?');
  assert.ok(multiline, 'a newline cannot draw another row in a terminal view');

  for (const session of page.sessions.filter((s) => s.attention.summary !== 'Run rm -rf / ?')) {
    assert.equal(session.attention.summary, null);
    assert.equal(session.state, 'waiting', 'a bad summary does not cost the wait, only the text');
  }
});

test('SESSION-49: a probe-declared wait and a record-declared wait do not merge into a guess', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const source = {
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      // An older block, still unresolved.
      records: [{ instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) }],
      // The live card the probe can see is a different, later affair.
      sessions: [{
        id: 's', harness: 'codex',
        attention: { open: true, kind: 'permission', since: iso(-2 * HOUR_MS), summary: 'Approve deploy?' },
      }],
    }),
  };
  const page = await readSessions({ sessionSource: source, now: () => NOW });
  const [session] = page.sessions;

  assert.equal(session.state, 'waiting');
  // The live card describes what is being asked now; an older block's class must
  // not stand in for it.
  assert.equal(session.attention.kind, 'permission');
  assert.equal(session.attention.summary, 'Approve deploy?');
  // The age belongs to the affair the row names: the live card is five minutes
  // old, and the nine-hour block is about a different wait (its class is not
  // the card's). The row may still be waiting on the older block, but it must
  // not present the two affairs as one wait (#167).
  assert.equal(session.attention.since, iso(-2 * HOUR_MS),
    'the age is the live card’s own, not an older affair’s');
});

test('SESSION-50: a declared instant past the future bound is dropped, not displayed', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const page = projectSessions({
    records: [],
    declaredSessions: [{
      id: 'ahead',
      harness: 'codex',
      // A wait that allegedly began tomorrow. An instant past the allowance is
      // not an observation of anything, so it is dropped like an unparseable
      // one: the row keeps the wait and loses only the age.
      attention: { open: true, kind: 'permission', since: iso(24 * HOUR_MS) },
      turn: { started_at: iso(24 * HOUR_MS) },
      last_inbound_at: iso(24 * HOUR_MS),
    }],
    observedAt: iso(0),
    now: () => NOW,
  });
  const [session] = page.sessions;

  assert.equal(session.attention.open, true);
  assert.equal(session.attention.since, null, 'an age that has not elapsed is not an age');
  assert.equal(session.provenance.reason, 'attention-since-unproven');
  assert.equal(session.turn.started_at, null);
  assert.equal(session.last_inbound_at, null);

  // Within the allowance the instant is kept: the bound is a skew guard, not a
  // refusal to accept a clock that is a few seconds ahead.
  const near = projectSessions({
    records: [],
    declaredSessions: [{ id: 'skewed', harness: 'codex', last_inbound_at: iso(30_000) }],
    observedAt: iso(0),
    now: () => NOW,
  });
  assert.equal(near.sessions[0].last_inbound_at, iso(30_000));
});

test('SESSION-138: an observedAt past the future bound does not certify a declaration-only row', async () => {
  const { projectSessions } = await import('./ghub-sessions.mjs');
  const declaredSessions = [{ id: 'p', harness: 'codex', channel: 'connected', attention: { open: false } }];
  const read = (observedAt, offset) => projectSessions({
    records: [], declaredSessions, observedAt, now: () => NOW + offset,
  });

  // 24h ahead: dropped, so the row is unknown rather than current.
  const ahead = read(iso(24 * HOUR_MS), 0);
  assert.equal(ahead.observed_at, null);
  assert.equal(ahead.source, 'unknown');
  assert.ok(ahead.incomplete_reasons.includes('observation-time-unknown'));
  assert.equal(ahead.sessions[0].observed_at, null);
  assert.equal(ahead.sessions[0].stale, true);

  // Honest clock: row is fresh, then goes stale as time passes.
  assert.equal(read(iso(0), 0).sessions[0].stale, false);
  assert.equal(read(iso(0), 20 * 60_000).sessions[0].stale, true);

  // Within the allowance the instant is kept.
  assert.equal(read(iso(30_000), 0).observed_at, iso(30_000));

  // Omitted: no instant, no certification.
  const omitted = read(undefined, 0);
  assert.equal(omitted.observed_at, null);
  assert.equal(omitted.sessions[0].stale, true);
});

test('SESSION-51: "not asked" and "proved none" are two answers, and the row names which', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // The three ways a probe can answer "is the owner being waited on", and the
  // one thing that must never happen: "I did not look" reading the same as
  // "I looked and nobody is waiting". The first is a gap; the second is a fact.
  //
  // This is the distinction a probe owner maps into when they decide what their
  // harness can actually prove, so the row has to be able to carry it.
  const PROVEN = {
    workspace: '/work/garden-hub',
    channel: 'connected',
    turn: { started_at: iso(-20 * 60_000) },
    queue_depth: 0,
    last_inbound_at: iso(-2 * 60_000),
    last_outbound_at: iso(-1 * 60_000),
  };
  const read = async (extra) => {
    const source = {
      id: 'codex',
      read: () => ({
        observedAt: iso(0),
        records: [],
        sessions: [{ id: 's', harness: 'codex', ...PROVEN, ...extra }],
      }),
    };
    const page = await readSessions({ sessionSource: source, now: () => NOW });
    return page.sessions[0];
  };

  const provedNone = await read({ attention: { open: false } });
  const notAsked = await read({});
  const sentNull = await read({ attention: null });

  // One spelling of "I looked" settles the question, so it is not a gap. Read
  // through a default: an absent `unproven` key *is* the "nothing was left
  // unproven" answer, so reaching into it without one would turn the strongest
  // possible row into a TypeError.
  assert.equal(provedNone.attention.open, false, 'nothing is waiting');
  assert.equal((provedNone.provenance.unproven ?? []).includes('attention'), false,
    'the probe answered the question, so the answer is not a gap');
  assert.equal('unproven' in provedNone.provenance, false,
    'and a row with nothing left unproven carries no list at all');

  // "I never looked" is not an answer, and it must be visible as a gap; the
  // row still cannot claim a wait it has no evidence for. `null` is this case
  // and not the one above (#137): it is what an optional field and a
  // `value ?? null` produce when the probe had nothing to say, so it carries no
  // evidence of looking and cannot rule a wait out.
  for (const [label, row] of [['absent', notAsked], ['null', sentNull]]) {
    assert.equal(row.attention.open, false, `${label}: no wait is claimed without evidence`);
    assert.equal(row.provenance.unproven.includes('attention'), true,
      `${label}: a declaration that never answered attention leaves the question unproven`);
    // Every other field is identical across all three rows, so the only thing
    // separating them is how the probe answered this one question.
    assert.deepEqual(row.provenance.unproven, ['attention']);
  }
});

test('SESSION-52: only an explicit `open:false` rules a wait out; any other unproven shape leaves the question open', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // The declaration is a probe's answer to one question. Three answers exist:
  // "a wait is open", "nobody is waiting", and nothing at all. An attention
  // object that never states `open` is the third answer wearing the shape of
  // the second, and the difference matters: reading it as "nobody is waiting"
  // drops a declared permission wait on the floor, silently, with a row that
  // certifies itself.
  //
  // So the only shape that settles the question in the negative is the one
  // that says so. `{}`, `{kind:'permission'}`, `{open:1}`, `[]` all leave it
  // unproven — the row still cannot claim a wait it has no evidence for, but
  // it also cannot claim the wait was ruled out.
  //
  // The probe here proves everything else it can: a heartbeat, so the session is
  // not `no-observation`, and all six probe fields. That is load-bearing rather
  // than decoration. A sparse probe leaves six `unproven` fields and a
  // `no-observation` reason behind, so `complete === false` would hold for a row
  // that never reached the attention question — and that assertion would pass
  // against the defect it exists to catch. Proving the rest is the only way the
  // row's incompleteness can be this one answer's doing.
  const PROVEN = {
    workspace: '/work/garden-hub',
    channel: 'connected',
    turn: { started_at: iso(-20 * 60_000) },
    queue_depth: 0,
    last_inbound_at: iso(-2 * 60_000),
    last_outbound_at: iso(-1 * 60_000),
  };
  const read = async (attention) => {
    const source = {
      id: 'codex',
      read: () => ({
        observedAt: iso(0),
        records: [{ instance_id: 's', type: 'HEARTBEAT', event_id: 'a', ts: iso(-1 * 60_000) }],
        sessions: [{ id: 's', harness: 'codex', ...PROVEN, attention }],
      }),
    };
    const page = await readSessions({ sessionSource: source, now: () => NOW });
    return page.sessions[0];
  };

  const unsettled = [
    ['null', null],
    ['{}', {}],
    ["{kind:'permission'}", { kind: 'permission' }],
    ['{open:1}', { open: 1 }],
    ["{open:'true'}", { open: 'true' }],
    ['[]', []],
  ];
  for (const [label, attention] of unsettled) {
    const row = await read(attention);
    assert.equal(row.attention.open, false, `${label}: no wait is claimed without evidence`);
    assert.equal(row.attention.since, null, `${label}: and no age is invented`);
    // `attention` is the only gap left, so both assertions below are caused by
    // it: `complete` cannot be satisfied by something the probe failed to prove.
    // `unproven` is the authoritative field here — `reason` is one coarse label
    // for the row and calls an attention-only gap `probe-fields-unproven`, which
    // is a naming wart on main rather than something this fix should pin.
    assert.deepEqual(row.provenance.unproven, ['attention'],
      `${label}: the shape did not answer, so the answer is not "nobody is waiting"`);
    assert.equal(row.provenance.complete, false, `${label}: the row does not certify itself`);
  }

  // The one shape that does answer stays settled and unflagged, so the fix does
  // not cost the honest probe anything. Same probe, same record: this row
  // certifies itself, which is what makes the failures above this answer's doing
  // rather than the probe's.
  //
  // `null` used to sit in this list as the other spelling of "I looked and
  // nobody is waiting", pinned by a branch ahead of the shape checks
  // (`declaration.attention === null`). That branch is gone (#137): `null` is
  // what an optional field and a `value ?? null` produce when the probe had
  // nothing to say, so it is the *accidental* spelling and cannot be the
  // stronger statement. `{open:false}` is the whole object nothing coerces
  // into, so it is the only denial, and the contract moved — not the test's
  // name, which still holds: only an explicit `open:false` rules a wait out.
  for (const [label, attention] of [['{open:false}', { open: false }]]) {
    const row = await read(attention);
    assert.equal(row.attention.open, false, `${label}: nothing is waiting`);
    assert.equal('unproven' in row.provenance, false,
      `${label}: an answered question is not a gap`);
    assert.equal(row.provenance.complete, true,
      `${label}: a probe that proved everything it was asked certifies its row`);
  }

  // The second half of "only `open:false` settles", which is what settles it
  // *on its own*. `kind`, `since` and `summary` describe a wait, and a closed
  // item has none, so a probe that fills a fixed object shape must not be
  // punished for the fields it did not use — the honest probe does not pay.
  //
  // The opposite direction is the risk worth pinning: those fields must not
  // leak into the row either. An age printed beside `open:false` is a wait the
  // row says is not happening, and an offer to allow something nobody asked is
  // worse than a missing age.
  //
  // This is a boundary assertion, and worth being honest about what it can
  // catch. The projection refuses to read a closed declaration three times
  // over — `readDeclaredAttention` returns nulls, `mergeDeclarations` takes
  // `sinceMs` from the open waits only, and the projector gates `declaredSince`
  // on `declaredOpen`. Removing any one of those leaves these cases green;
  // removing all three fails on the age assertion. So the case pins the row's
  // contract (nothing from a denial reaches the owner) rather than any single
  // guard, which is the right level for it: the guards are an implementation
  // detail the next refactor is allowed to reshape, and what must not change is
  // what the row says.
  for (const [label, attention] of [
    ['{open:false, since}', { open: false, since: iso(-9 * HOUR_MS) }],
    ["{open:false, kind:'permission'}", { open: false, kind: 'permission' }],
    ['{open:false, kind, since, summary}', {
      open: false, kind: 'permission', since: iso(-9 * HOUR_MS), summary: 'allow rm -rf build/?',
    }],
  ]) {
    const row = await read(attention);
    assert.equal(row.attention.open, false, `${label}: the denial is the answer`);
    assert.equal(row.attention.since, null,
      `${label}: a wait that is not happening has no age, so none is printed`);
    assert.equal(row.attention.kind, null, `${label}: and no class either`);
    assert.equal(row.attention.summary, null, `${label}: nor an offer to decide about it`);
    assert.equal('unproven' in row.provenance, false,
      `${label}: the question was answered, so the extra fields are unused, not unproven`);
    assert.equal(row.provenance.complete, true, `${label}: and the row certifies itself`);
  }
});

test('SESSION-53: a live card without an instant does not borrow an older block’s age', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // A declared wait and a record-declared wait are two sources, but not
  // necessarily one affair. When the card is live the row names the card, so
  // the card's absent instant stays absent and is named as unproven; filling it
  // from an older block would report one affair's age as another's (#167).
  //
  // The gap belongs to the row, not to the declaration, so it is computed
  // after the merge — from what the row ended up able to say.
  const source = (attention) => ({
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      records: [
        { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-5 * 60_000) },
      ],
      sessions: [{ id: 's', harness: 'codex', attention }],
    }),
  });
  const read = async (attention) => {
    const page = await readSessions({ sessionSource: source(attention), now: () => NOW });
    return page.sessions[0];
  };

  for (const [label, attention] of [
    ["{open:true,kind:'permission'}", { open: true, kind: 'permission' }],
    ['{open:true}', { open: true }],
  ]) {
    const row = await read(attention);
    assert.equal(row.attention.since, null,
      `${label}: the card has no instant, and the older block is not its age`);
    assert.equal(row.state, 'waiting', `${label}: the wait is still open`);
    assert.equal(row.provenance.unproven.includes('attention-since'), true,
      `${label}: an age the row does not report is named as unproven`);
  }

  // The kind is a different question and keeps its own gap: the live
  // declaration describes the wait happening now, and an older record's class
  // is not evidence for which affair the owner is being asked about.
  const undatedKind = await read({ open: true });
  assert.equal(undatedKind.attention.kind, null, 'a record does not stand in for the live wait class');
  assert.equal(undatedKind.provenance.unproven.includes('attention-kind'), true,
    'and that gap is real, so it survives the merge');

  // The case the old trailing comment was actually describing sits below; this
  // one is the assertion that comment had been parked above, kept with a name
  // that matches what it proves. It is not new coverage — the loop above
  // already asserts the same instant for two other class shapes — but it was on
  // `main` before this branch, and dropping it while claiming only to move a
  // comment is a scope change this fix does not need to make.
  //
  // `kind:'question'` is a third class on purpose: the class comes from the
  // declaration, the instant from the record, and neither is evidence for the
  // other, so every class proves the age the same way.
  const recordProvedAge = await read({ open: true, kind: 'question' });
  assert.equal(recordProvedAge.attention.since, null,
    'a class from the card does not carry the older record’s age with it');
  assert.equal(recordProvedAge.provenance.unproven.includes('attention-since'), true,
    'and the gap is named rather than filled from another affair');

  // When neither source proves an age, the gap stays — the fix must not become
  // a general licence to stop reporting it. `declaredOnly` is the case the
  // comment above the old `noAgeAnywhere` line was actually describing: no
  // record, no declared instant.
  const declaredOnly = await readSessions({
    sessionSource: {
      id: 'codex',
      read: () => ({
        observedAt: iso(0),
        records: [],
        sessions: [{ id: 's', harness: 'codex', attention: { open: true, kind: 'question' } }],
      }),
    },
    now: () => NOW,
  }).then((page) => page.sessions[0]);
  assert.equal(declaredOnly.attention.since, null, 'no record, no declared instant, no age');
  assert.equal(declaredOnly.provenance.unproven.includes('attention-since'), true,
    'an age nobody proved is still named as unproven');
  assert.equal(declaredOnly.provenance.reason, 'attention-since-unproven');
});

test('SESSION-54: two declarations for one session cannot lose the wait, and are never silently dropped', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // A probe is one source answering about the sessions it has attached. When it
  // answers twice about the same session, the projection has to treat that the
  // way it treats any other malformed declaration: count it, name it, and do
  // not certify the page complete while discarding input.
  //
  // The dangerous half is not the duplication, it is what the duplicate can
  // carry. A second declaration is a second answer to "is the owner being
  // waited on", and keeping the first one silently means the answer depends on
  // array order inside the probe's own response — measured on `506ae8e`: the
  // same two declarations, swapped, went from `waiting` to `working` with
  // `complete: true`.
  const read = async (sessions, records = []) => {
    const source = {
      id: 'reasonix',
      read: () => ({ observedAt: iso(0), records, sessions }),
    };
    return readSessions({ sessionSource: source, now: () => NOW });
  };
  const heartbeat = {
    instance_id: 'r-1', type: 'HEARTBEAT', event_id: 'a', ts: iso(-1 * 60_000),
  };

  // 1. A wait declared second is still a wait.
  const waitSecond = await read([
    { id: 'r-1', attention: { open: false } },
    { id: 'r-1', attention: { open: true, kind: 'permission', summary: 'allow rm -rf build/?' } },
  ], [heartbeat]);
  assert.equal(waitSecond.sessions.length, 1, 'one session is one row, however many times it was declared');
  assert.equal(waitSecond.sessions[0].state, 'waiting',
    'a card the probe observed is not dropped because another declaration came first');
  assert.equal(waitSecond.sessions[0].attention.open, true);
  assert.equal(waitSecond.sessions[0].attention.kind, 'permission');
  assert.equal(waitSecond.sessions[0].attention.summary, 'allow rm -rf build/?');
  assert.equal(waitSecond.complete, false, 'a page that discarded a declaration cannot certify itself complete');
  assert.ok(waitSecond.incomplete_reasons.includes('duplicate-session-declaration'),
    'the discarded answer is named at page level, not swallowed');

  // 2. Swapping the two declares the same row: order is not a fact.
  const waitFirst = await read([
    { id: 'r-1', attention: { open: true, kind: 'permission', summary: 'allow rm -rf build/?' } },
    { id: 'r-1', attention: { open: false } },
  ], [heartbeat]);
  assert.deepEqual(waitFirst.sessions[0].attention, waitSecond.sessions[0].attention,
    'the row reads the same whichever order the probe listed the declarations in');
  assert.equal(waitFirst.sessions[0].state, 'waiting');

  // 3. Two open waits of different classes do not pick a winner: that is a
  //    guess about which affair the owner is being asked about, which is the
  //    thing the contract forbids. The row keeps the wait and names the class
  //    unproven.
  const disagreeing = await read([
    { id: 'r-1', attention: { open: true, kind: 'permission' } },
    { id: 'r-1', attention: { open: true, kind: 'question' } },
  ]);
  assert.equal(disagreeing.sessions[0].state, 'waiting', 'the wait itself is not in dispute');
  assert.equal(disagreeing.sessions[0].attention.kind, null, 'two different classes prove neither');
  assert.equal(disagreeing.sessions[0].provenance.unproven.includes('attention-kind'), true);
  assert.equal(disagreeing.sessions[0].provenance.reason, 'attention-kind-unproven');

  // 4. The six probe fields follow the same rule: agreement crosses, a
  //    conflict becomes unproven rather than one declaration winning.
  const agreed = await read([
    { id: 'r-1', workspace: '/w', channel: 'connected', queue_depth: 2, attention: { open: false } },
    { id: 'r-1', workspace: '/w', channel: 'connected', queue_depth: 2, attention: { open: false } },
  ]);
  assert.equal(agreed.sessions[0].workspace, '/w');
  assert.equal(agreed.sessions[0].queue_depth, 2);
  assert.equal(agreed.sessions[0].provenance.unproven.includes('workspace'), false,
    'a field both declarations proved is not also reported unproven');

  const conflicted = await read([
    { id: 'r-1', workspace: '/w', queue_depth: 2, attention: { open: false } },
    { id: 'r-1', workspace: '/x', queue_depth: 3, attention: { open: false } },
  ]);
  assert.equal(conflicted.sessions[0].workspace, null, 'two workspaces prove neither');
  assert.equal(conflicted.sessions[0].queue_depth, null, 'and an unproven depth is null, never a healthy default');
  assert.equal(conflicted.sessions[0].provenance.unproven.includes('workspace'), true);

  // 5. `since` is the earliest proven instant across the declarations, the same
  //    rule already used when a record and a declaration both prove one.
  const earlier = iso(-9 * HOUR_MS);
  const latest = iso(-10 * 60_000);
  for (const [label, sessions] of [
    ['earlier first', [
      { id: 'r-1', attention: { open: true, kind: 'permission', since: earlier } },
      { id: 'r-1', attention: { open: true, kind: 'permission', since: latest } },
    ]],
    ['earlier second', [
      { id: 'r-1', attention: { open: true, kind: 'permission', since: latest } },
      { id: 'r-1', attention: { open: true, kind: 'permission', since: earlier } },
    ]],
  ]) {
    const page = await read(sessions);
    assert.equal(page.sessions[0].attention.since, earlier,
      `${label}: the age of the wait is when it began, not the newest declaration of it`);
  }

  // 6. Two declarations that agree are still two declarations: the page names
  //    the duplication either way, because the projection cannot tell an
  //    accidental repeat from a second answer it happened to agree with.
  const identical = await read([
    { id: 'r-1', attention: { open: true, kind: 'permission' } },
    { id: 'r-1', attention: { open: true, kind: 'permission' } },
  ]);
  assert.equal(identical.sessions[0].state, 'waiting');
  assert.equal(identical.complete, false);
  assert.ok(identical.incomplete_reasons.includes('duplicate-session-declaration'));

  // 7. A single declaration is untouched: no new reason, same row, and it can
  //    still certify itself when everything it says was proved.
  const single = await read([
    { id: 'r-1', workspace: '/w', attention: { open: false } },
  ]);
  assert.equal(single.sessions.length, 1);
  assert.equal(single.incomplete_reasons.includes('duplicate-session-declaration'), false,
    'one declaration is not a duplicate of itself');

  // 8. Two different sessions are not a duplicate of each other, however much
  //    they agree: the reason names the *same session* declared twice, and a
  //    page with two ordinary rows must not be permanently incomplete.
  const twoRows = await read([{ id: 'r-1' }, { id: 'r-2' }]);
  assert.equal(twoRows.sessions.length, 2);
  assert.equal(twoRows.incomplete_reasons.includes('duplicate-session-declaration'), false);

  // 9. Three declarations do not make a majority. Two say one workspace and one
  //    says another, and a 2-1 split is still two answers to one question: the
  //    row takes the null rather than the value with more votes. Counting
  //    declarations would make the row depend on how many times the probe
  //    repeated itself, which is not evidence about the session.
  const three = await read([
    { id: 'r-1', workspace: '/a', attention: { open: true, kind: 'permission' } },
    { id: 'r-1', workspace: '/a', attention: { open: true, kind: 'permission' } },
    { id: 'r-1', workspace: '/b', attention: { open: true, kind: 'blocker' } },
  ]);
  assert.equal(three.sessions[0].workspace, null, 'a majority is not agreement');
  assert.equal(three.sessions[0].attention.kind, null);
  assert.equal(three.sessions[0].state, 'waiting', 'the wait is still not in dispute');

  // 10. One unanswered declaration beside one declared wait does not make the
  //     wait a mystery, and does not make the page complete either: the answer
  //     the row needs is present, and the input is still malformed.
  const mixed = await read([
    { id: 'r-1', attention: {} },
    { id: 'r-1', attention: { open: true, kind: 'question' } },
  ]);
  assert.equal(mixed.sessions[0].state, 'waiting');
  assert.equal(mixed.sessions[0].attention.kind, 'question');
  assert.equal(mixed.sessions[0].provenance.unproven.includes('attention'), false,
    'the question was answered by the other declaration, so it is not a gap on this row');
  assert.equal(mixed.complete, false);

  // 11. An explicit "nobody is waiting" does not outvote a declared wait, in
  //     either order — the same rule that makes the wait survive a `false`
  //     first declaration. The denial is spelled `{open:false}` here; `null` is
  //     not a denial (#137) and is covered by case 10's unanswered declaration.
  for (const sessions of [
    [{ id: 'r-1', attention: { open: false } }, { id: 'r-1', attention: { open: true, kind: 'permission' } }],
    [{ id: 'r-1', attention: { open: true, kind: 'permission' } }, { id: 'r-1', attention: { open: false } }],
  ]) {
    const page = await read(sessions);
    assert.equal(page.sessions[0].state, 'waiting');
    assert.equal(page.sessions[0].attention.kind, 'permission');
  }

  // 12. `summary` is the text the owner decides on, so two different summaries
  //     are not a summary. The class is still agreed, so the row keeps it and
  //     drops only the text — one field losing its proof does not disown the
  //     rest of the wait.
  const summaries = await read([
    { id: 'r-1', attention: { open: true, kind: 'permission', summary: 'allow A?' } },
    { id: 'r-1', attention: { open: true, kind: 'permission', summary: 'allow B?' } },
  ]);
  assert.equal(summaries.sessions[0].attention.summary, null);
  assert.equal(summaries.sessions[0].attention.kind, 'permission');
  assert.equal(summaries.sessions[0].state, 'waiting');

  // 13. The harness label follows the same rule against a configured allowlist:
  //     agreement is displayed, disagreement is neutral, and a declaration that
  //     simply omits the label is not a second opinion.
  const harnessOf = async (sessions) => readSessions({
    harnesses: new Map([['reasonix', 'Reasonix'], ['codex', 'Codex']]),
    sessionSource: { id: 'reasonix', read: () => ({ observedAt: iso(0), records: [], sessions }) },
    now: () => NOW,
  }).then((page) => page.sessions[0].harness);
  assert.equal(await harnessOf([{ id: 'r-1', harness: 'reasonix' }, { id: 'r-1', harness: 'reasonix' }]), 'Reasonix');
  assert.equal(await harnessOf([{ id: 'r-1', harness: 'reasonix' }, { id: 'r-1', harness: 'codex' }]), 'Other harness',
    'two harnesses prove neither, so neither label is displayed');
  assert.equal(await harnessOf([{ id: 'r-1', harness: 'reasonix' }, { id: 'r-1' }]), 'Reasonix',
    'one declaration making no claim cannot erase the label the other proved');
});

test('SESSION-55: an unidentified record beside a stale session keeps the list readable and sorts last in its rank (#140)', async () => {
  const { projectSessions, readSessions } = await import('./ghub-sessions.mjs');
  const records = [
    { instance_id: 'stale-a', type: 'HEARTBEAT', event_id: 'x', ts: iso(-40 * HOUR_MS) },
    { type: 'HEARTBEAT', event_id: 'g', ts: iso(-10_000) },
  ];

  const page = projectSessions({
    records,
    observedAt: iso(0),
    now: () => NOW,
  });
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('missing-session-id'));
  assert.deepEqual(
    page.sessions.map((session) => session.state),
    ['unknown', 'unknown'],
  );
  assert.notEqual(page.sessions[0].id, null, 'identified stale row sorts ahead of the unidentified row');
  assert.equal(page.sessions[1].id, null, 'unidentified row sorts as the least legible row in its rank');

  const sourcePage = await readSessions({
    sessionSource: { id: 'reasonix', read: () => ({ observedAt: iso(0), records, sessions: [] }) },
    now: () => NOW,
  });
  assert.equal(sourcePage.source, 'available');
  assert.equal(sourcePage.complete, false);
  assert.ok(sourcePage.incomplete_reasons.includes('missing-session-id'));
  assert.equal(sourcePage.sessions.length, 2);
  assert.equal(sourcePage.sessions[1].id, null);
});

test('SESSION-56: the README states the gap rule whole — the row decides it, after the merge (#163)', async () => {
  const { readFileSync } = await import('node:fs');
  // #137's rule has two halves, and an adapter author learns the contract from
  // this paragraph alone. The first half ("null is not a denial") is not the
  // whole rule: the gap is decided on the row, after the merge, so a record
  // that already proves an open wait removes it. Stating only the first half
  // describes a projection lower in this file that does not exist.
  const readme = readFileSync(new URL('../docs/sessions.md', import.meta.url), 'utf8');
  assert.match(readme, /a denial is `\{ open: false \}`/,
    'the one denial spelling stays named as the contract');
  assert.match(readme, /`null` carries no\s+evidence of looking, so it cannot rule a wait out/,
    'and an unanswered declaration is still not a denial');
  assert.match(readme, /a statement about \*\*the row\*\*, not about the declaration/,
    'the README says whose gap it is, which is what decides it after the merge');
  assert.match(readme, /the row\s+reports that wait and the `attention` gap is gone/,
    'and that a proved wait lifts it, so the paragraph describes the projection it documents');
});

test('SESSION-139: a denial closes a record-opened wait, and only a denial does (#165)', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // A record proves a wait *existed* at its instant; a probe's denial says
  // there is none *now*. Believing the record forever is the precedence the
  // projection never stated: an answered card would read `waiting` for the life
  // of the session, and silence would be as strong as an answer.
  const fields = {
    workspace: '/w', channel: 'connected', turn: { started_at: iso(-13 * HOUR_MS) }, queue_depth: 0,
    last_inbound_at: iso(-60_000), last_outbound_at: iso(-30_000),
  };
  const source = (attention) => ({
    id: 'codex',
    read: () => ({
      observedAt: iso(0),
      records: [
        { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-9 * HOUR_MS) },
        { instance_id: 's', type: 'HEARTBEAT', event_id: 'b', ts: iso(-60_000) },
      ],
      sessions: [{ id: 's', harness: 'codex', ...fields, ...(attention === undefined ? {} : { attention }) }],
    }),
  });
  const read = async (attention) => {
    const page = await readSessions({ sessionSource: source(attention), now: () => NOW });
    return page.sessions[0];
  };

  const denied = await read({ open: false });
  assert.equal(denied.state, 'working', 'the denial releases the row; liveness decides it');
  assert.equal(denied.attention.open, false);
  assert.equal(denied.attention.kind, null, 'a wait that is not happening has no class');
  assert.equal(denied.attention.since, null, 'nor an age');
  assert.equal(denied.attention.summary, null, 'nor a decision to offer');
  assert.equal(denied.provenance.complete, true, 'the question was answered, so the row certifies itself');

  // The other three shapes are not answers. #137 settled which spelling is a
  // denial; here the point is that none of the non-answers may close a wait.
  for (const [label, attention] of [['absent', undefined], ['null', null], ['{}', {}]]) {
    const row = await read(attention);
    assert.equal(row.state, 'waiting', `${label}: silence cannot close a wait`);
    assert.equal(row.attention.open, true);
  }
});

test('SESSION-140: a live card keeps its own age, never an older block’s (#167)', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  // Class and age must describe the same affair. The row already takes the
  // class from the live card because an older record may be about a different
  // wait; taking the age from that record presents two affairs as one.
  const fields = {
    workspace: '/w', channel: 'connected', turn: { started_at: iso(-13 * HOUR_MS) }, queue_depth: 0,
    last_inbound_at: iso(-60_000), last_outbound_at: iso(-30_000),
  };
  const source = (attention) => ({
    id: 'reasonix',
    read: () => ({
      observedAt: iso(0),
      records: [
        { instance_id: 's', type: 'BLOCKER_REPORTED', event_id: 'a', ts: iso(-168 * HOUR_MS) },
        { instance_id: 's', type: 'HEARTBEAT', event_id: 'b', ts: iso(-60_000) },
      ],
      sessions: [{ id: 's', harness: 'reasonix', ...fields, ...(attention === undefined ? {} : { attention }) }],
    }),
  });
  const read = async (attention) => {
    const page = await readSessions({ sessionSource: source(attention), now: () => NOW });
    return page.sessions[0];
  };

  const card = await read({ open: true, kind: 'permission', since: iso(-5 * 60_000), summary: 'Approve deploy?' });
  assert.equal(card.attention.kind, 'permission');
  assert.equal(card.attention.since, iso(-5 * 60_000),
    'a five-minute card is five minutes old, whatever an older block reported');
  assert.equal(card.provenance.complete, true);

  // A card without an instant stays without one and names the gap; it does not
  // inherit a seven-day age that would also sort it above every real old wait.
  const undated = await read({ open: true, kind: 'permission' });
  assert.equal(undated.attention.since, null);
  assert.equal(undated.provenance.unproven.includes('attention-since'), true);
  assert.equal(undated.provenance.reason, 'attention-since-unproven');

  // Control: with no live card the record's own age is still the row's age.
  const recordOnly = await read(null);
  assert.equal(recordOnly.attention.kind, 'blocker');
  assert.equal(recordOnly.attention.since, iso(-168 * HOUR_MS),
    'the fix removes the loan, not the record’s own age');
});

test('SESSION-141: declared sources need a proven read status before the page certifies coverage', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const page = (extra = {}) => readSessions({
    now: () => NOW,
    sessionSource: {
      id: 'composite',
      read: async () => ({
        observedAt: iso(0),
        sources: ['codex', 'reasonix'],
        records: [{ source: 'codex', instance_id: 'one', ts: iso(-60_000), type: 'HEARTBEAT' }],
        ...extra,
      }),
    },
  });

  const legacy = await page();
  assert.deepEqual(legacy.sources, ['codex', 'composite', 'reasonix']);
  assert.deepEqual(legacy.source_status, [
    { id: 'codex', read: null }, { id: 'composite', read: true }, { id: 'reasonix', read: null },
  ]);
  assert.equal(legacy.complete, false, 'a declared source with no read status cannot be certified');
  assert.ok(legacy.incomplete_reasons.includes('source-read-unknown'));

  const partial = await page({
    source_status: [{ id: 'codex', read: true }, { id: 'reasonix', read: false }],
  });
  assert.equal(partial.complete, false);
  assert.ok(partial.incomplete_reasons.includes('source-read-failed'));
  assert.equal(partial.source_status.find((entry) => entry.id === 'reasonix').read, false);

  const read = await page({
    source_status: [{ id: 'codex', read: true }, { id: 'reasonix', read: true }],
  });
  assert.equal(read.complete, true);
  assert.deepEqual(read.incomplete_reasons, []);
});

test('SESSION-142: invalid, conflicting and undeclared statuses cannot certify coverage', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  const page = (extra = {}) => readSessions({
    now: () => NOW,
    sessionSource: {
      id: 'composite',
      read: async () => ({
        observedAt: iso(0),
        sources: ['codex', 'reasonix'],
        records: [{ source: 'codex', instance_id: 'one', ts: iso(-60_000), type: 'HEARTBEAT' }],
        ...extra,
      }),
    },
  });

  const result = await page({
    source_status: [
      { id: 'codex', read: true }, { id: 'reasonix', read: true },
      { id: 'reasonix', read: false }, { id: 'other', read: true },
    ],
  });
  assert.equal(result.complete, false);
  assert.equal(result.source_status.find((entry) => entry.id === 'reasonix').read, null);
  assert.ok(result.incomplete_reasons.includes('source-read-unknown'));
  assert.equal(result.source_status.some((entry) => entry.id === 'other'), false);

  const invalid = await page({
    source_status: [
      { id: 'codex', read: true }, { id: 'codex', read: true },
      { id: 'reasonix', read: 'true' },
    ],
  });
  assert.equal(invalid.source_status.find((entry) => entry.id === 'codex').read, true);
  assert.equal(invalid.source_status.find((entry) => entry.id === 'reasonix').read, null);
  assert.equal(invalid.complete, false);

  const unavailable = await readSessions({
    sessionSource: { id: 'broken', read: () => { throw new Error('offline'); } },
  });
  assert.equal(unavailable.source, 'unavailable');
  assert.equal(unavailable.complete, false);
  assert.equal(unavailable.source_status, undefined);

  const single = await readSessions({
    now: () => NOW,
    sessionSource: {
      id: 'event-log',
      read: () => ({ observedAt: iso(0), records: [{ instance_id: 'one', type: 'HEARTBEAT', ts: iso(-60_000) }] }),
    },
  });
  assert.deepEqual(single.source_status, [{ id: 'event-log', read: true }]);
  assert.equal(single.complete, true);
});

test('SESSION-143: partial adapter reads retain rows without certifying coverage', async () => {
  const { readSessions } = await import('./ghub-sessions.mjs');
  for (const [read, expected] of [[false, false], ['false', null], [true, true]]) {
    const page = await readSessions({
      now: () => NOW,
      sessionSource: {
        id: 'reasonix',
        read: () => ({ read, observedAt: iso(0), records: [
          { instance_id: 'one', type: 'HEARTBEAT', ts: iso(-60_000) },
        ] }),
      },
    });
    assert.deepEqual(page.source_status, [{ id: 'reasonix', read: expected }]);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.complete, expected === true);
    if (!expected) assert.ok(page.incomplete_reasons.includes(
      expected === false ? 'source-read-failed' : 'source-read-unknown'));
  }
  // The adapter owns its flag even when a child report contradicts it.
  for (const [read, child] of [[false, true], [true, true], [true, false]]) {
    const page = await readSessions({
      now: () => NOW,
      sessionSource: {
        id: 'codex',
        read: () => ({
          read, observedAt: iso(0), sources: ['reasonix'],
          records: [{ instance_id: 'one', source: 'reasonix', type: 'HEARTBEAT', ts: iso(-60_000) }],
          source_status: [{ id: 'codex', read: !read }, { id: 'reasonix', read: child }],
        }),
      },
    });
    assert.deepEqual(page.source_status, [{ id: 'codex', read }, { id: 'reasonix', read: child }]);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.complete, read && child);
    assert.equal(page.incomplete_reasons.includes('source-read-failed'), !(read && child));
  }
});

test('SESSION-144: wrapped partial reads preserve coverage and rows', async () => {
  const { createEventLogSessionSource, createAntigravitySessionSource, readSessions } = await import('./ghub-sessions.mjs');
  for (const create of [createEventLogSessionSource, createAntigravitySessionSource]) {
    for (const [extra, expected] of [[{}, true], [{ read: true }, true], [{ read: false }, false], [{ read: 'false' }, null]]) {
      const now = () => NOW;
      const sessionSource = create({ now, read: () => ({
        records: [{ instance_id: 'one', type: 'HEARTBEAT', ts: iso(-60_000) }], ...extra,
      }) });
      const page = await readSessions({ sessionSource, now });
      assert.equal(page.sessions.length, 1);
      assert.deepEqual(page.source_status, [{ id: sessionSource.id, read: expected }]);
      assert.equal(page.complete, expected === true);
    }
  }
});

test('SESSION-145: identical local IDs survive composition across four adapters', async () => {
  const { createCompositeSessionSource, readSessions } = await import('./ghub-sessions.mjs');
  const ids = ['codex', 'claude-code', 'reasonix', 'antigravity'];
  const sources = ids.map(id => ({ id, read: () => ({
    observedAt: iso(0), records: [{ instance_id: 'shared', type: 'HEARTBEAT', ts: iso(-1000) }],
    sessions: [{ id: 'shared' }], read: id !== 'reasonix',
  }) }));
  const page = await readSessions({ sessionSource: createCompositeSessionSource(sources), now: () => NOW });
  assert.equal(page.sessions.length, 4);
  assert.deepEqual(page.sessions.map(row => row.provenance.source).sort(), ids.sort());
  assert.equal(page.complete, false);
  assert.ok(page.incomplete_reasons.includes('source-read-failed'));
});

test('SESSION-146: composition preserves nested coverage without overriding another adapter', async () => {
  const { createAntigravitySessionSource, createCompositeSessionSource, readSessions } = await import('./ghub-sessions.mjs');
  const now = () => NOW;
  for (const reads of [[false], [], [true, false], [true]]) {
    const leaf = createAntigravitySessionSource({ now, read: () => ({
      read: true, sources: ['reasonix'],
      source_status: [{ id: 'antigravity', read: false }, ...reads.map(read => ({ id: 'reasonix', read }))],
      records: [{ instance_id: 'one', type: 'HEARTBEAT', ts: iso(-1000) }],
    }) });
    const direct = await readSessions({ now, sessionSource: leaf });
    const page = await readSessions({ now, sessionSource: createCompositeSessionSource([leaf]) });
    assert.deepEqual(page.source_status.filter(s => s.id !== 'composite'), direct.source_status);
    assert.deepEqual(page.incomplete_reasons, direct.incomplete_reasons);
    assert.equal(page.sessions.length, 1);
    const sibling = { id: 'reasonix', read: () => ({ observedAt: iso(0), records: [], read: true }) };
    const collision = await readSessions({ now, sessionSource: createCompositeSessionSource([leaf, sibling]) });
    assert.equal(collision.complete, false);
    assert.equal(collision.source_status.find(s => s.id === 'reasonix').read, true);
    assert.equal(collision.sessions.length, 1);
  }
});
