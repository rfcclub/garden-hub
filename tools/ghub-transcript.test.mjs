// Focus view: read-only transcript of one authorized session (#337).
// Run: node --test tools/ghub-transcript.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';

import { createDashboardServer } from './ghub-dashboard.mjs';
import { readTranscript, redactTranscriptText } from './ghub-transcript.mjs';

const TOKEN = 'fixture-transcript-token';
const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (offset) => new Date(NOW + offset).toISOString();
const SID = 'event-log:abc123';

async function start(options) {
  const server = createDashboardServer({ sessionToken: TOKEN, now: () => NOW, config: {}, ...options });
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghs-tr-')), 's');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}
function get(socketPath, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { host: '127.0.0.1:7000', ...headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
async function withServer(options, fn) {
  const running = await start(options);
  try { return await fn(running); } finally { await running.close(); }
}
const auth = { authorization: `Bearer ${TOKEN}` };
const read = async (running, id = SID, extra = '') => {
  const r = await get(running.socketPath, `/api/sessions/transcript?session=${encodeURIComponent(id)}${extra}`, { headers: auth });
  return { status: r.status, body: JSON.parse(r.body) };
};
const entry = (text, role = 'assistant') => ({ ts: iso(-60_000), role, text });
const source = (answer) => ({ id: 't', read: async ({ key }) => ({ key, observedAt: iso(-60_000), entries: [], ...answer }) });
const mapping = (id) => (id === SID ? 'key-1' : null);

test('TRANSCRIPT-1: unauthenticated is refused and a wrong Origin is rejected', async () => {
  await withServer({ transcriptSource: source({}), transcriptMapping: mapping }, async (running) => {
    const path = `/api/sessions/transcript?session=${SID}`;
    assert.equal((await get(running.socketPath, path)).status, 401);
    assert.equal((await get(running.socketPath, path, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const bad = await get(running.socketPath, path, { headers: { ...auth, origin: 'http://localhost:7000' } });
    assert.equal(bad.status, 400);
    const good = await get(running.socketPath, path, { headers: { ...auth, origin: 'http://127.0.0.1:7000' } });
    assert.equal(good.status, 200);
  });
  await withServer({ transcriptSource: source({}), transcriptMapping: mapping, sessionToken: '' }, async (running) => {
    assert.equal((await get(running.socketPath, `/api/sessions/transcript?session=${SID}`)).status, 503);
  });
});

test('TRANSCRIPT-2: no write methods', async () => {
  await withServer({ transcriptSource: source({}), transcriptMapping: mapping }, async (running) => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await get(running.socketPath, `/api/sessions/transcript?session=${SID}`, { method, headers: auth });
      assert.equal(r.status, 405, method);
    }
  });
});

test('TRANSCRIPT-3: an unmapped session id is not-available and shows no text', async () => {
  const src = source({ entries: [entry('secret of another session')] });
  await withServer({ transcriptSource: src, transcriptMapping: mapping }, async (running) => {
    const r = await read(running, 'event-log:other');
    assert.equal(r.status, 404);
    assert.equal(r.body.state, 'not-available');
    assert.deepEqual(r.body.entries, []);
    assert.ok(!JSON.stringify(r.body).includes('another session'));
    assert.equal((await read(running, 'bad id!')).status, 400);
  });
});

test('TRANSCRIPT-4: ok, empty, stale, truncated and unavailable are distinct', async () => {
  const cases = [
    [source({ entries: [entry('hello')] }), 'ok', 200],
    [source({ entries: [] }), 'empty', 200],
    [source({ entries: [entry('hello')], observedAt: iso(-3 * 3600_000) }), 'stale', 200],
    [source({ entries: [], observedAt: iso(-3 * 3600_000) }), 'stale', 200],
    [source({ entries: [entry('x')], truncated: 'source-window' }), 'truncated', 200],
    [source({ entries: [], complete: false }), 'truncated', 200],
    [{ id: 't', read: async () => { throw new Error('down'); } }, 'unavailable', 503],
    [{ id: 't', read: async () => 'garbage' }, 'unavailable', 503],
  ];
  for (const [src, state, status] of cases) {
    await withServer({ transcriptSource: src, transcriptMapping: mapping }, async (running) => {
      const r = await read(running);
      assert.equal(r.body.state, state);
      assert.equal(r.status, status);
      if (state === 'truncated') assert.ok(r.body.truncated_reason);
      if (state === 'unavailable') assert.deepEqual(r.body.entries, []);
    });
  }
  await withServer({}, async (running) => {
    const r = await read(running);
    assert.equal(r.body.state, 'unavailable');
  });
});

test('TRANSCRIPT-5: a long transcript is tailed with a reason', async () => {
  const entries = Array.from({ length: 30 }, (_, i) => entry(`line ${i}`));
  await withServer({ transcriptSource: source({ entries }), transcriptMapping: mapping }, async (running) => {
    const r = await read(running, SID, '&limit=10');
    assert.equal(r.body.state, 'truncated');
    assert.equal(r.body.truncated_reason, 'older-entries-omitted');
    assert.equal(r.body.entries.length, 10);
    assert.equal(r.body.entries.at(-1).text, 'line 29');
    assert.equal((await read(running, SID, '&limit=9999')).status, 400);
  });
});

test('TRANSCRIPT-6: credentials and host paths are removed before entries leave', async () => {
  const text = 'token=ghp_abcdefghijklmnop1234 Authorization: Bearer abcdefghijkl12345 at /Users/someone/project/a.txt and ~/notes/file and C:\\Users\\me\\x.txt https://u:pw@host/x sk-abcdefghijklmnop';
  const out = redactTranscriptText(text);
  for (const leak of ['ghp_', 'abcdefghijkl12345', '/Users/someone', '~/notes', 'C:\\Users', 'u:pw@', 'sk-abc']) assert.ok(!out.includes(leak), leak);
  const quoted = redactTranscriptText('{"password":"hunter2"} "api_key": "abc123" "token": "xyz12345" Cookie: ghub_session=zzz999');
  for (const leak of ['hunter2', 'abc123', 'xyz12345', 'zzz999']) assert.ok(!quoted.includes(leak), leak);
  assert.ok(quoted.includes('{"password":"[redacted]"}'));
  await withServer({ transcriptSource: source({ entries: [entry(text)] }), transcriptMapping: mapping }, async (running) => {
    const r = await read(running);
    assert.ok(!JSON.stringify(r.body).includes('/Users/someone'));
    assert.ok(!JSON.stringify(r.body).includes('ghp_'));
  });
});

test('TRANSCRIPT-7: a session switch during a read never shows the old transcript', async () => {
  let current = 'key-1';
  const src = { id: 't', read: async ({ key }) => { current = 'key-2'; return { key, observedAt: iso(-1000), entries: [entry('old session text')] }; } };
  const result = await readTranscript({ transcriptSource: src, mapping: () => current, sessionId: SID, now: NOW });
  assert.equal(result.state, 'unavailable');
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.incomplete_reasons, ['session-changed']);
  const wrongKey = { id: 't', read: async () => ({ key: 'key-0', observedAt: iso(-1000), entries: [entry('other')] }) };
  const second = await readTranscript({ transcriptSource: wrongKey, mapping, sessionId: SID, now: NOW });
  assert.equal(second.state, 'unavailable');
  assert.deepEqual(second.entries, []);
});

test('TRANSCRIPT-8: a missing mapping source fails closed and other views work', async () => {
  const failing = () => { throw new Error('mapping down'); };
  for (const map of [undefined, failing]) {
    await withServer({ transcriptSource: source({ entries: [entry('hello')] }), transcriptMapping: map }, async (running) => {
      const r = await read(running);
      assert.equal(r.body.state, 'unavailable');
      assert.deepEqual(r.body.entries, []);
      assert.equal((await get(running.socketPath, '/api/sessions', { headers: auth })).status, 200);
      assert.equal((await get(running.socketPath, '/api/events', { headers: auth })).status, 200);
    });
  }
});

test('TRANSCRIPT-9: the session list omits transcripts and paths with a source enabled', async () => {
  const records = [{
    event_id: 'e1', ts: iso(-60_000), type: 'SESSION_STARTED', agent_id: 'agent-one', instance_id: 'run-a', runtime: 'harness-a',
    payload: { transcript: 'TRANSCRIPT-TEXT', cwd: '/Users/someone/secret' },
  }];
  const sessionSource = { id: 'event-log', read: () => ({ observedAt: iso(0), records }) };
  const src = source({ entries: [entry('TRANSCRIPT-TEXT')] });
  await withServer({
    sessionSource, transcriptSource: src, transcriptMapping: mapping, sessionStaleAfterSeconds: 7200, config: { harnesses: ['harness-a'] },
  }, async (running) => {
    const r = await get(running.socketPath, '/api/sessions', { headers: auth });
    assert.equal(r.status, 200);
    assert.ok(!r.body.includes('TRANSCRIPT-TEXT'));
    assert.ok(!r.body.includes('/Users/'));
    assert.ok(!/"entries"|"transcript"|"text"/.test(r.body));
  });
});

// --- the view -------------------------------------------------------------

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const reply = (value, ok = true) => ({ ok, json: async () => value });
const listPage = (ids) => ({
  source: 'available', observed_at: iso(0), complete: true, incomplete_reasons: [],
  sessions: ids.map((id) => ({ id, state: 'working', harness: 'h', workspace: null, observed_at: iso(0) })),
});

function openView(handler) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(e));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole });
  dom.window.fetch = async (url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    const out = await handler(parsed, options);
    if (out) return out;
    return reply({ source: 'unavailable', events: [], works: [], sessions: [] }, false);
  };
  dom.window.eval(script);
  return { dom, doc: dom.window.document, errors };
}
async function waitFor(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}
const t = (doc, sel) => doc.querySelector(sel).textContent;
const readButton = (doc, index = 0) => doc.querySelectorAll('#sessions-body button')[index];

test('TRANSCRIPT-10: the view shows each state and never trusts stale, truncated or unavailable', async () => {
  const pages = {
    ok: { state: 'ok', entries: [{ role: 'user', ts: iso(0), text: '<b>hi</b>' }] },
    empty: { state: 'empty', entries: [] },
    stale: { state: 'stale', entries: [{ role: 'user', ts: iso(0), text: 'old' }] },
    truncated: { state: 'truncated', truncated_reason: 'source-window', entries: [{ role: 'user', ts: iso(0), text: 'part' }] },
  };
  for (const [name, page] of Object.entries(pages)) {
    const { dom, doc } = openView((url) => {
      if (url.pathname === '/api/sessions') return reply(listPage(['s1']));
      if (url.pathname === '/api/sessions/transcript') return reply({ session_id: 's1', ...page });
    });
    try {
      await waitFor(() => readButton(doc), 'sessions');
      readButton(doc).click();
      await waitFor(() => !t(doc, '#transcript-status').startsWith('Loading'), name);
      const status = t(doc, '#transcript-status');
      if (name === 'ok') { assert.equal(status, 'Transcript read.'); assert.equal(doc.querySelector('#transcript-body b'), null); }
      if (name === 'empty') assert.match(status, /no transcript entries yet.*fresh and complete/);
      if (name === 'stale') assert.match(status, /stale.*Not a current transcript/);
      if (name === 'truncated') assert.match(status, /truncated: the source keeps only a recent window/);
      assert.equal(doc.querySelectorAll('#transcript-body li').length, page.entries.length);
      assert.equal(doc.querySelector('.transcript-focus textarea, .transcript-focus input, .transcript-focus form'), null, 'no composer');
    } finally { dom.window.close(); }
  }
  for (const response of [reply({ session_id: 's1', state: 'unavailable', entries: [] }, false), reply({ session_id: 's1', state: 'not-available', entries: [] }, false)]) {
    const { dom, doc } = openView((url) => {
      if (url.pathname === '/api/sessions') return reply(listPage(['s1']));
      if (url.pathname === '/api/sessions/transcript') return response;
    });
    try {
      await waitFor(() => readButton(doc), 'sessions');
      readButton(doc).click();
      await waitFor(() => !t(doc, '#transcript-status').startsWith('Loading'), 'unavailable');
      assert.doesNotMatch(t(doc, '#transcript-status'), /Transcript read|no transcript entries/);
      assert.equal(doc.querySelectorAll('#transcript-body li').length, 0);
    } finally { dom.window.close(); }
  }
});

test('TRANSCRIPT-11: switching sessions never shows the old text under the new id', async () => {
  const pending = new Map();
  const { dom, doc } = openView((url) => {
    if (url.pathname === '/api/sessions') return reply(listPage(['s1', 's2']));
    if (url.pathname === '/api/sessions/transcript') {
      const id = url.searchParams.get('session');
      return new Promise((resolve) => pending.set(id, () => resolve(reply({ session_id: id, state: 'ok', entries: [{ role: 'user', ts: iso(0), text: `text of ${id}` }] }))));
    }
  });
  try {
    await waitFor(() => readButton(doc, 1), 'sessions');
    readButton(doc, 0).click();
    await waitFor(() => pending.has('s1'), 's1 request');
    readButton(doc, 1).click();
    await waitFor(() => pending.has('s2'), 's2 request');
    pending.get('s1')();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.querySelectorAll('#transcript-body li').length, 0, 'late old answer is dropped');
    pending.get('s2')();
    await waitFor(() => doc.querySelectorAll('#transcript-body li').length === 1, 's2 text');
    assert.ok(t(doc, '#transcript-body').includes('text of s2'));
    assert.ok(!t(doc, '#transcript-body').includes('text of s1'));
  } finally { dom.window.close(); }
});

test('TRANSCRIPT-12: a response for another session id is refused by the view', async () => {
  const { dom, doc } = openView((url) => {
    if (url.pathname === '/api/sessions') return reply(listPage(['s1']));
    if (url.pathname === '/api/sessions/transcript') return reply({ session_id: 's9', state: 'ok', entries: [{ role: 'user', text: 'wrong' }] });
  });
  try {
    await waitFor(() => readButton(doc), 'sessions');
    readButton(doc).click();
    await waitFor(() => /unavailable/.test(t(doc, '#transcript-status')), 'refusal');
    assert.equal(doc.querySelectorAll('#transcript-body li').length, 0);
  } finally { dom.window.close(); }
});

test('TRANSCRIPT-13: the transcript source down leaves the session list usable', async () => {
  const { dom, doc } = openView((url) => {
    if (url.pathname === '/api/sessions') return reply(listPage(['s1']));
    if (url.pathname === '/api/sessions/transcript') throw new Error('down');
  });
  try {
    await waitFor(() => readButton(doc), 'sessions');
    readButton(doc).click();
    await waitFor(() => /unavailable/.test(t(doc, '#transcript-status')), 'unavailable');
    assert.equal(doc.querySelectorAll('#sessions-body tr').length, 1);
  } finally { dom.window.close(); }
});
