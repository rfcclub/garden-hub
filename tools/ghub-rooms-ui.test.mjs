// Chat rooms (#334) over HTTP and in both clients: the same access rule as send,
// room routes, the paired-client path rules, and text-only rendering.
// Run: node --test tools/ghub-rooms-ui.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';

import { createDashboardServer } from './ghub-dashboard.mjs';
import { createStore } from './ghub-mcp-store.mjs';
import { classifyPath } from './ghub-client.mjs';

const DASH_HTML = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const DASH_SCRIPT = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const CLIENT_HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const CLIENT_SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const XSS = '<img id="room-xss" src=x onerror="window.roomXss=true">';

function makeTempDir(prefix = 'ghub-rooms-ui-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startUnix(options) {
  const server = createDashboardServer(options);
  const socketPath = join(makeTempDir('ghub-rooms-sock-'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function sendUnix(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { host: '127.0.0.1:47820', ...headers } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const json = (res) => JSON.parse(res.body);

test('ROOMS-HTTP-1: the room routes need the same credentials as send, and a whole flow works', async () => {
  const dir = makeTempDir();
  const token = 'test-rooms-owner-token-secret-xyz';
  const running = await startUnix({
    eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex', 'claude'], chatNoTokenWeb: false,
  });
  try {
    const { socketPath } = running;
    const auth = { authorization: `Bearer ${token}`, origin: 'http://127.0.0.1:47820', 'content-type': 'application/json' };
    const post = (path, value, headers = auth) => sendUnix(socketPath, path, { method: 'POST', headers, body: JSON.stringify(value) });

    // No credential: refused. A bearer token without an Origin on a POST: refused.
    assert.equal((await sendUnix(socketPath, '/api/mail/rooms')).status, 401);
    assert.equal((await post('/api/mail/rooms', { name: 'X' }, { origin: auth.origin, 'content-type': 'application/json' })).status, 401);
    const noOrigin = await post('/api/mail/rooms', { name: 'X' }, { authorization: `Bearer ${token}`, 'content-type': 'application/json' });
    assert.equal(noOrigin.status, 403);

    const created = await post('/api/mail/rooms', { name: 'Ops', members: ['codex'] });
    assert.equal(created.status, 200);
    const id = json(created).room.id;
    assert.equal((await post(`/api/mail/rooms/${id}/members/add`, { member: 'claude' })).status, 200);
    assert.equal((await post(`/api/mail/rooms/${id}/members/add`, { member: 'ghost' })).status, 400);
    const sent = await post(`/api/mail/rooms/${id}/messages`, { commandId: 'cmd-room-1', body: XSS });
    assert.equal(sent.status, 200);
    const again = await post(`/api/mail/rooms/${id}/messages`, { commandId: 'cmd-room-1', body: XSS });
    assert.equal(json(again).duplicate, true);
    const conflict = await post(`/api/mail/rooms/${id}/messages`, { commandId: 'cmd-room-1', body: 'other' });
    assert.equal(conflict.status, 409);

    const store = createStore({ root: dir, actor: 'owner', peers: ['owner', 'codex', 'claude'] });
    const sentMail = store.listMessages().messages;
    assert.equal(sentMail.length, 2);
    const first = sentMail.find((m) => m.to === 'codex');
    store.recordInbound({ id: 'reply-http-1', from: 'codex', body: 'on it', threadId: first.threadId, replyTo: first.id });

    const read = json(await sendUnix(socketPath, `/api/mail/rooms/${id}`, { headers: { authorization: `Bearer ${token}` } }));
    assert.deepEqual(read.room.messages.filter((m) => m.kind !== 'notice').map((m) => m.from), ['owner', 'codex']);
    assert.equal(read.room.unread, 2);
    const list = json(await sendUnix(socketPath, '/api/mail/rooms', { headers: { authorization: `Bearer ${token}` } }));
    assert.equal(list.rooms[0].unread, 2);
    assert.equal(json(await post(`/api/mail/rooms/${id}/read`, {})).room.unread, 0);
    assert.equal((await post(`/api/mail/rooms/${id}/rename`, { name: 'Ops 2' })).status, 200);
    assert.equal((await sendUnix(socketPath, `/api/mail/rooms/${id}`, { method: 'DELETE', headers: auth })).status, 405);
    assert.equal((await post(`/api/mail/rooms/${id}/delete`, {})).status, 200);
    assert.equal((await sendUnix(socketPath, `/api/mail/rooms/${id}`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ROOMS-CLIENT-1: a paired client may read rooms and POST room changes, nothing else of rooms', () => {
  assert.equal(classifyPath('GET', '/api/mail/rooms'), 0);
  assert.equal(classifyPath('GET', '/api/mail/rooms/rm-0123456789ab'), 0);
  assert.equal(classifyPath('POST', '/api/mail/rooms'), 1);
  for (const action of ['rename', 'delete', 'members/add', 'members/remove', 'messages', 'read']) {
    assert.equal(classifyPath('POST', `/api/mail/rooms/rm-0123456789ab/${action}`), 1, action);
  }
  assert.equal(classifyPath('POST', '/api/mail/rooms/rm-0123456789ab/evil'), 3);
  assert.equal(classifyPath('GET', '/api/mail/rooms/rm-0123456789ab/messages'), 3);
  assert.equal(classifyPath('DELETE', '/api/mail/rooms/rm-0123456789ab'), 3);
});

function replyJson(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const ROOM = {
  id: 'rm-0123456789ab', name: `Room ${XSS}`, members: [`m-${XSS}`], unread: 1, message_count: 2, created_at: '2026-12-10T10:00:00.000Z',
  latest_at: '2026-12-10T10:00:02.000Z', latest_body: XSS,
  messages: [
    { id: 'm1', seq: 1, kind: 'owner', from: 'owner', body: XSS, at: '2026-12-10T10:00:01.000Z', members: [`m-${XSS}`],
      deliveries: [{ member: `m-${XSS}`, status: 'sent', delivery: { stage: 'accepted', state: 'queued' } }] },
    { id: 'm2', seq: 2, kind: 'reply', from: `m-${XSS}`, body: `re ${XSS}`, at: '2026-12-10T10:00:02.000Z', members: [], deliveries: [] },
  ],
};

test('ROOMS-UI-1: the web view lists rooms with unread, sends, and renders names and text as text', async () => {
  const posted = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(DASH_HTML, { url: 'http://127.0.0.1:47820/', runScripts: 'outside-only', virtualConsole });
  dom.window.fetch = async (url, options = {}) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/mail/rooms') return replyJson({ source: 'available', rooms: [{ ...ROOM, messages: undefined }] });
    if (pathname === `/api/mail/rooms/${ROOM.id}`) return replyJson({ source: 'available', room: ROOM });
    if (pathname.startsWith(`/api/mail/rooms/${ROOM.id}/`) && options.method === 'POST') {
      posted.push([pathname.split('/').pop(), JSON.parse(options.body)]);
      return replyJson({ source: 'available', room: ROOM });
    }
    if (pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex'] });
    if (pathname === '/api/mail/recipients') {
      return replyJson({ source: 'available', actor: 'owner', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }], unavailable_states: [] });
    }
    if (pathname === '/api/mail/threads') return replyJson({ source: 'available', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: [] });
    if (pathname === '/api/pairing/devices') return replyJson({ source: 'available', devices: [] });
    if (pathname === '/api/work-overview') return replyJson({ source: 'available', observed_at: '2026-12-10T10:00:00.000Z', truncated: false, works: [] });
    if (pathname === '/api/queue') return replyJson({ source: 'available', categories: [], refresh_seconds: 60 });
    if (pathname === '/api/sessions') return replyJson({ source: 'available', sessions: [], complete: true, incomplete_reasons: [], dropped: { total: 0, by_state: {}, ids: [], ids_truncated: false }, unsupported: [] });
    return replyJson({ source: 'available', events: [], works: [], repositories: [], next: null });
  };
  dom.window.eval(DASH_SCRIPT);
  const doc = dom.window.document;
  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => doc.querySelectorAll('#rooms-list .mail-thread-item').length === 1, 'room listed');
    assert.match(doc.querySelector('#rooms-list').textContent, /1 unread/);
    doc.querySelector('#rooms-list .mail-thread-item').click();
    await waitFor(() => doc.querySelectorAll('#room-messages .mail-message').length === 2, 'timeline shown');
    assert.equal(doc.querySelector('#room-xss'), null);
    assert.equal(dom.window.roomXss, undefined);
    assert.equal(doc.getElementById('room-title').textContent, ROOM.name);
    assert.match(doc.getElementById('room-messages').textContent, /accepted\. Accepted is not delivered/);

    doc.getElementById('room-send-body').value = 'hello room';
    doc.getElementById('room-send-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.some(([action]) => action === 'messages'), 'room message posted');
    const sent = posted.find(([action]) => action === 'messages')[1];
    assert.equal(sent.body, 'hello room');
    assert.match(sent.commandId, /^mail-/);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('ROOMS-UI-2: the paired client lists rooms with unread, sends, and renders names and text as text', async () => {
  const posted = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(CLIENT_HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole });
  dom.window.fetch = async (url, options = {}) => {
    const { pathname } = new URL(String(url), 'http://127.0.0.1:47830/');
    if (pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (pathname === '/api/hub/api/mail/rooms') return replyJson({ source: 'available', rooms: [{ ...ROOM, messages: undefined }] });
    if (pathname === `/api/hub/api/mail/rooms/${ROOM.id}`) return replyJson({ source: 'available', room: ROOM });
    if (pathname.startsWith(`/api/hub/api/mail/rooms/${ROOM.id}/`) && options.method === 'POST') {
      posted.push([pathname.split('/').pop(), JSON.parse(options.body)]);
      return replyJson({ source: 'available', room: ROOM });
    }
    if (pathname === '/api/hub/api/mail/recipients') return replyJson({ source: 'available', recipients: [], unavailable_states: [] });
    if (pathname === '/api/hub/api/mail/threads') return replyJson({ source: 'available', threads: [] });
    return replyJson({ source: 'available', approvals: [] });
  };
  dom.window.eval(CLIENT_SCRIPT);
  const doc = dom.window.document;
  try {
    await waitFor(() => doc.querySelectorAll('#rooms-list button').length === 1, 'room listed');
    assert.match(doc.querySelector('#rooms-list').textContent, /1 unread/);
    doc.querySelector('#rooms-list button').click();
    await waitFor(() => doc.querySelectorAll('#room-messages li').length === 2, 'timeline shown');
    assert.equal(doc.querySelector('#room-xss'), null);
    assert.equal(dom.window.roomXss, undefined);
    assert.equal(doc.getElementById('room-title').textContent, ROOM.name);

    doc.getElementById('room-send-body').value = 'hello room';
    doc.getElementById('room-send-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.some(([action]) => action === 'messages'), 'room message posted');
    const sent = posted.find(([action]) => action === 'messages')[1];
    assert.equal(sent.body, 'hello room');
    assert.match(sent.commandId, /^room-/);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});
