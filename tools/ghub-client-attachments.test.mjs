// Chat attachments for paired clients (#364): the proven route rule allows
// exactly the attachment upload and read, the bridge and the desktop host carry
// file bytes unchanged in both directions (with the file limit on those two
// routes only), and the shared page shows an image, a file and an expired file.
// Run: node --test tools/ghub-client-attachments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';

import { proxyAllows } from './ghub-client-rules.ts';
import { classifyPath, ClientBridgeError, createClientBridge, MAX_ATTACHMENT_BYTES } from './ghub-client.mjs';
import { createDesktopHost } from './ghub-desktop.mjs';
import { SECURE_STORE_ACCOUNT, SECURE_STORE_SERVICE } from './ghub-secure-store.mjs';

const HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const ID = '0123456789abcdef0123456789abcdef';
// Recent, so the list does not treat the thread as archived.
const RECENT = new Date(Date.now() - 60_000).toISOString();
const ID_TEXT = 'fedcba9876543210fedcba9876543210';
const ID_GONE = '00000000000000000000000000000001';
// A valid 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function memoryStore(initial = null) {
  let token = initial;
  return {
    platform: 'test',
    supported: true,
    service: SECURE_STORE_SERVICE,
    account: SECURE_STORE_ACCOUNT,
    save(value) { token = value; return { ok: true }; },
    load() { return token; },
    clear() { token = null; return { ok: true }; },
    peek() { return token; },
  };
}

// A hub that keeps uploaded bytes and serves them back.
function fakeHub() {
  const files = new Map();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const method = options.method ?? 'GET';
    calls.push({ method, path: parsed.pathname, headers: options.headers ?? {}, body: options.body });
    if (method === 'POST' && parsed.pathname === '/api/mail/attachments') {
      const bytes = Buffer.from(options.body);
      const id = sha(bytes).slice(0, 32);
      files.set(id, bytes);
      return {
        ok: true, status: 201, headers: { get: () => 'application/json' },
        json: async () => ({ source: 'available', attachment: { id, name: parsed.searchParams.get('name'), size: bytes.length } }),
      };
    }
    const read = /^\/api\/mail\/attachments\/([a-f0-9]{32})$/.exec(parsed.pathname);
    if (method === 'GET' && read) {
      const bytes = files.get(read[1]);
      if (!bytes) {
        return { ok: false, status: 410, headers: { get: () => 'application/json' }, json: async () => ({ error: 'gone', reason: 'attachment-expired' }) };
      }
      const type = bytes.subarray(0, 4).equals(PNG.subarray(0, 4)) ? 'image/png' : 'text/plain; charset=utf-8';
      return {
        ok: true, status: 200, headers: { get: (name) => (name.toLowerCase() === 'content-type' ? type : null) },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
        json: async () => { throw new Error('not json'); },
      };
    }
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({ error: 'not found' }) };
  };
  return { files, calls, fetchImpl };
}

test('ATT-1: the route rule allows the attachment upload and read for a paired device and nothing next to them', () => {
  assert.equal(classifyPath('POST', '/api/mail/attachments'), 6);
  assert.equal(classifyPath('POST', '/api/mail/attachments?name=a.png'), 6);
  assert.equal(classifyPath('GET', `/api/mail/attachments/${ID}`), 7);
  // Neighbouring owner-only routes stay refused (pathKind 3).
  for (const [method, path] of [
    ['GET', '/api/mail/attachments'],
    ['GET', '/api/mail/attachments/'],
    ['POST', `/api/mail/attachments/${ID}`],
    ['DELETE', `/api/mail/attachments/${ID}`],
    ['GET', `/api/mail/attachments/${ID}/extra`],
    ['GET', '/api/mail/attachments/not-an-id'],
    ['GET', `/api/mail/attachments/${ID.toUpperCase()}`],
    ['PUT', '/api/mail/attachments'],
    ['GET', '/api/pairing/devices'],
    ['POST', '/api/pairing/code'],
  ]) {
    assert.equal(classifyPath(method, path), 3, `${method} ${path} stays owner-only`);
  }
  // The proven rule: upload is a POST, read is a GET, both need the device token.
  assert.equal(proxyAllows(1, 6, 1, 0), 1);
  assert.equal(proxyAllows(0, 7, 1, 0), 1);
  assert.equal(proxyAllows(1, 6, 0, 1), 0);
  assert.equal(proxyAllows(0, 7, 0, 1), 0);
  assert.equal(proxyAllows(0, 6, 1, 1), 0);
  assert.equal(proxyAllows(1, 7, 1, 1), 0);
  assert.equal(proxyAllows(0, 3, 1, 1), 0);
  assert.equal(proxyAllows(1, 3, 1, 1), 0);
});

test('ATT-2: the bridge carries file bytes unchanged both ways and refuses the neighbouring routes', async () => {
  const hub = fakeHub();
  const store = memoryStore(null);
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl: hub.fetchImpl });
  const file = Buffer.alloc(300_000);
  for (let i = 0; i < file.length; i++) file[i] = (i * 31 + 7) & 0xff;

  // Unpaired: refused before anything is sent.
  await assert.rejects(() => bridge.request({ method: 'POST', path: '/api/mail/attachments?name=a.bin', body: file }),
    (error) => error instanceof ClientBridgeError && error.reason === 'client-refused');
  assert.equal(hub.calls.length, 0);

  store.save(TOKEN);
  const up = await bridge.request({ method: 'POST', path: '/api/mail/attachments?name=a.bin', body: file });
  assert.equal(up.status, 201);
  const sent = hub.calls.at(-1);
  assert.equal(sent.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sent.headers['content-type'], 'application/octet-stream');
  assert.equal(sha(sent.body), sha(file), 'the hub received the same bytes');

  const down = await bridge.request({ method: 'GET', path: `/api/mail/attachments/${up.body.attachment.id}` });
  assert.equal(down.status, 200);
  assert.equal(sha(down.bytes), sha(file), 'the page gets the same bytes back');

  // A missing file answers as the hub did, as JSON.
  const gone = await bridge.request({ method: 'GET', path: `/api/mail/attachments/${ID_GONE}` });
  assert.equal(gone.status, 410);
  assert.equal(gone.body.reason, 'attachment-expired');

  // The upload needs bytes and respects the file limit.
  await assert.rejects(() => bridge.request({ method: 'POST', path: '/api/mail/attachments', body: { a: 1 } }),
    (error) => error.reason === 'invalid-body');
  await assert.rejects(() => bridge.request({ method: 'POST', path: '/api/mail/attachments', body: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) }),
    (error) => error.reason === 'attachment-too-large' && error.status === 413);

  // Neighbouring owner-only routes are refused and never reach the hub.
  const before = hub.calls.length;
  for (const [method, path] of [['GET', '/api/mail/attachments'], ['DELETE', `/api/mail/attachments/${ID}`], ['POST', `/api/mail/attachments/${ID}`]]) {
    await assert.rejects(() => bridge.request({ method, path }), (error) => error.reason === 'client-refused');
  }
  assert.equal(hub.calls.length, before);
});

function rawRequest(socketPath, path, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: '127.0.0.1:47830', 'x-ghub-client': '1' };
    if (method === 'POST') headers.origin = 'http://127.0.0.1:47830';
    if (body !== undefined) headers['content-length'] = String(body.length);
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    const req = request({ socketPath, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    // A host that refuses a big body early may close while the file is still being written.
    // No answer at all: the host closed the connection.
    req.on('close', () => finish({ status: 0, headers: {}, body: Buffer.alloc(0) }));
    req.on('error', (error) => { if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error); });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('ATT-3: the desktop host carries file bytes unchanged, with the file limit on the attachment upload only', async () => {
  const hub = fakeHub();
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghub-att-')), 's');
  const host = createDesktopHost({ hubUrl: 'http://127.0.0.1:47820', socketPath, store: memoryStore(TOKEN), fetchImpl: hub.fetchImpl });
  await host.listen();
  host.server.removeAllListeners('error');
  try {
    const file = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < file.length; i++) file[i] = (i * 17 + 3) & 0xff;
    const up = await rawRequest(socketPath, '/api/hub/api/mail/attachments?name=big.bin', { method: 'POST', body: file });
    assert.equal(up.status, 201);
    const id = JSON.parse(up.body.toString()).attachment.id;
    assert.equal(sha(hub.files.get(id)), sha(file), 'the hub stored the same bytes');

    const down = await rawRequest(socketPath, `/api/hub/api/mail/attachments/${id}`);
    assert.equal(down.status, 200);
    assert.equal(sha(down.body), sha(file), 'the page reads the same bytes');
    assert.equal(down.headers['content-type'], 'application/octet-stream', 'a non-image is an opaque download');
    assert.match(down.headers['content-disposition'], /^attachment/);
    assert.equal(down.headers['x-content-type-options'], 'nosniff');

    const image = await rawRequest(socketPath, '/api/hub/api/mail/attachments', { method: 'POST', body: PNG });
    const imageId = JSON.parse(image.body.toString()).attachment.id;
    const shown = await rawRequest(socketPath, `/api/hub/api/mail/attachments/${imageId}`);
    assert.equal(shown.headers['content-type'], 'image/png');
    assert.equal(sha(shown.body), sha(PNG));
    // The window's policy lets a data: image draw.
    assert.match(shown.headers['content-security-policy'], /img-src 'self' data:/);

    // Over the file limit: refused, and nothing reaches the hub.
    const hubCalls = hub.calls.length;
    const big = await rawRequest(socketPath, '/api/hub/api/mail/attachments?name=x', { method: 'POST', body: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) });
    assert.equal(big.status, 413);
    assert.equal(JSON.parse(big.body.toString()).reason, 'attachment-too-large');
    assert.equal(hub.calls.length, hubCalls);

    // Every other route keeps the 64 KiB cap.
    const other = await rawRequest(socketPath, '/api/hub/api/mail/messages', { method: 'POST', body: Buffer.from(JSON.stringify({ to: 'codex', body: 'x'.repeat(70 * 1024) })) });
    assert.ok([0, 413].includes(other.status), 'refused (413, or the connection is closed)');
    assert.equal(hub.calls.length, hubCalls);
  } finally {
    await host.close();
  }
});

function replyJson(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value, headers: { get: () => 'application/json' } };
}

function replyBytes(bytes, type) {
  return {
    ok: true, status: 200, headers: { get: () => type },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    json: async () => { throw new Error('not json'); },
  };
}

async function waitFor(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function openPage(handler) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole });
  dom.window.fetch = async (url, options = {}) => handler(new URL(String(url), 'http://127.0.0.1:47830/'), options);
  dom.window.eval(SCRIPT);
  return { dom, doc: dom.window.document, errors };
}

const message = (id, extra) => ({
  id, thread_id: 'thr-1', from: 'codex', to: 'owner', body: 'files', created_at: RECENT,
  delivery: { stage: 'delivered', state: 'delivered', provenance: 'mesh-conversation', observed_at: '2026-12-10T10:01:00.000Z' },
  ...extra,
});

function pageHub({ posted, uploads, reads }) {
  return (url, options) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/hub/api/mail/recipients') {
      return replyJson({ source: 'available', actor: 'owner', colony: '@colony', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }], unavailable_states: [] });
    }
    if (url.pathname === '/api/hub/api/mail/threads') {
      return replyJson({
        source: 'available', actor: 'owner', complete: true, next: null, incomplete_reasons: [], dropped: 0, unavailable_states: [],
        threads: [{ thread_id: 'thr-1', peer: 'codex', message_count: 1, latest_at: RECENT, latest_message: message('m1', {}) }],
      });
    }
    if (url.pathname === '/api/hub/api/mail/threads/thr-1') {
      return replyJson({
        source: 'available', actor: 'owner', thread_id: 'thr-1', complete: true, next: null, incomplete_reasons: [], dropped: 0, unavailable_states: [],
        messages: [message('m1', {
          body: `files [attachment:${ID}]`,
          attachments: [
            { id: ID, name: 'pic.png', type: 'image/png', size: PNG.length },
            { id: ID_TEXT, name: 'notes.txt', type: 'text/plain', size: 5 },
            { id: ID_GONE, name: 'old.png', type: 'image/png', size: 9, expired: true },
          ],
        })],
      });
    }
    if (url.pathname === `/api/hub/api/mail/attachments/${ID}`) { reads.push(ID); return replyBytes(PNG, 'image/png'); }
    if (url.pathname === `/api/hub/api/mail/attachments/${ID_TEXT}`) { reads.push(ID_TEXT); return replyBytes(Buffer.from('hello'), 'application/octet-stream'); }
    if (url.pathname === '/api/hub/api/mail/attachments' && options.method === 'POST') {
      uploads.push({ name: url.searchParams.get('name'), headers: options.headers, body: options.body });
      return replyJson({ source: 'available', attachment: { id: ID_TEXT, name: url.searchParams.get('name'), size: 5 } }, 201);
    }
    if (url.pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      posted.push(JSON.parse(options.body));
      return replyJson({ source: 'available', receipt: { id: 'r1', outcome: { to: 'codex', status: 'queued', stage: 'accepted' } } });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  };
}

test('ATT-4: the page shows an image inline, a text file as a download and an expired file as expired', async () => {
  const reads = [];
  const { dom, doc, errors } = openPage(pageHub({ posted: [], uploads: [], reads }));
  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'thread listed');
    doc.querySelector('#threads .thread').click();
    await waitFor(() => doc.querySelectorAll('#messages .attachment').length === 3, 'three attachments drawn');

    // The image is drawn from a data: URL, which the client's policy allows.
    const image = doc.querySelector('#messages img.attachment-image');
    await waitFor(() => image.getAttribute('src') !== null, 'image loaded');
    assert.equal(image.getAttribute('src'), `data:image/png;base64,${PNG.toString('base64')}`);
    assert.equal(image.getAttribute('alt'), 'pic.png');

    // The text file is a download button; its bytes are read only on a click.
    const button = doc.querySelector('#messages .attachment-download');
    assert.equal(button.textContent, 'Download notes.txt');
    assert.equal(reads.includes(ID_TEXT), false);
    let downloaded = null;
    dom.window.HTMLAnchorElement.prototype.click = function capture() { downloaded = { href: this.href, name: this.download }; };
    button.click();
    await waitFor(() => downloaded !== null, 'download started');
    assert.equal(downloaded.href, `data:application/octet-stream;base64,${Buffer.from('hello').toString('base64')}`);
    assert.equal(downloaded.name, 'notes.txt');

    // The expired file has no control and is never requested.
    const texts = [...doc.querySelectorAll('#messages .attachment')].map((node) => node.textContent);
    assert.ok(texts.some((text) => text === 'old.png (expired)'));
    assert.equal(reads.includes(ID_GONE), false);
    // The reference marker is not shown as text.
    assert.equal(doc.querySelector('#messages p').textContent, 'files');
    // Every image source is a data: URL (img-src 'self' data:).
    for (const node of doc.querySelectorAll('img')) assert.match(node.getAttribute('src'), /^data:image\/(png|jpeg|gif|webp);base64,/);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('ATT-5: the page attaches a file to a reply and sends its id', async () => {
  const posted = [];
  const uploads = [];
  const { dom, doc, errors } = openPage(pageHub({ posted, uploads, reads: [] }));
  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'thread listed');
    doc.querySelector('#threads .thread').click();
    await waitFor(() => doc.getElementById('reply-form').hidden === false, 'reply form shown');

    const input = doc.getElementById('reply-file');
    const file = new dom.window.File([Buffer.from('hello')], "it's here.txt", { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => uploads.length === 1, 'file uploaded');
    // The apostrophe is encoded so the judged path is the sent path.
    assert.equal(uploads[0].headers['content-type'], 'application/octet-stream');
    await waitFor(() => doc.getElementById('reply-files').textContent !== '', 'file named');

    doc.getElementById('reply-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.length === 1, 'reply posted');
    assert.deepEqual(posted[0].attachments, [ID_TEXT]);
    assert.equal(posted[0].body, 'Attachment');
    assert.equal(posted[0].threadId, 'thr-1');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('ATT-6: the Android page reads and sends file bytes as base64 over the port', async () => {
  const posted = [];
  let listener = null;
  const port = {
    postMessage(text) {
      const messageIn = JSON.parse(text);
      posted.push(messageIn);
      const answer = (status, body) => setTimeout(() => listener({ data: JSON.stringify({ id: messageIn.id, status, body }) }), 0);
      if (messageIn.path === '/api/client/status') return answer(200, { paired: true, hub_url: 'http://127.0.0.1:47820' });
      if (messageIn.path.split('?')[0] === '/api/hub/api/mail/threads') {
        return answer(200, { source: 'available', complete: true, next: null, threads: [{ thread_id: 'thr-1', peer: 'codex', message_count: 1, latest_message: message('m1', {}) }] });
      }
      if (messageIn.path.split('?')[0] === '/api/hub/api/mail/threads/thr-1') {
        return answer(200, { source: 'available', complete: true, messages: [message('m1', { attachments: [{ id: ID, name: 'pic.png', type: 'image/png', size: PNG.length }] })] });
      }
      if (messageIn.path === `/api/hub/api/mail/attachments/${ID}`) return answer(200, { data: PNG.toString('base64'), type: 'image/png' });
      return answer(200, { source: 'available', recipients: [] });
    },
// The members the object injected by addWebMessageListener really has.
    addEventListener(type, fn) { if (type === 'message') listener = fn; },
  };
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'https://appassets.androidplatform.net/index.html', runScripts: 'outside-only', virtualConsole });
  dom.window.ghubPort = port;
  dom.window.eval(SCRIPT);
  const doc = dom.window.document;
  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'thread listed');
    doc.querySelector('#threads .thread').click();
    await waitFor(() => doc.querySelector('#messages img.attachment-image[src]') !== null, 'image drawn over the port');
    assert.equal(doc.querySelector('#messages img').getAttribute('src'), `data:image/png;base64,${PNG.toString('base64')}`);
    assert.equal(posted.find((m) => m.path === `/api/hub/api/mail/attachments/${ID}`).method, 'GET');

    const input = doc.getElementById('reply-file');
    const file = new dom.window.File([Buffer.from('hello')], 'a.txt', { type: 'text/plain' });
    file.arrayBuffer = async () => Uint8Array.from(Buffer.from('hello')).buffer;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => posted.some((m) => m.method === 'POST' && m.path.startsWith('/api/hub/api/mail/attachments')), 'upload sent over the port');
    const upload = posted.find((m) => m.method === 'POST' && m.path.startsWith('/api/hub/api/mail/attachments'));
    assert.deepEqual(upload.body, { data: Buffer.from('hello').toString('base64') });
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('ATT-7: the Android app mirrors the attachment rule and its bundled page matches the shared page', () => {
  const root = new URL('../android/app/src/', import.meta.url);
  const bridge = readFileSync(new URL('main/java/com/anima/gardenhub/DeviceBridge.kt', root), 'utf8');
  assert.match(bridge, /isAttachmentRoute\(method, clean\) != 0/);
  assert.match(bridge, /"\/api\/mail\/attachments"/);
  assert.match(bridge, /\^\/api\/mail\/attachments\/\[a-f0-9\]\{32\}\$/);
  assert.match(bridge, /MAX_ATTACHMENT_BYTES = 10 \* 1024 \* 1024/);
  for (const name of ['index.html', 'client.js', 'client.css']) {
    assert.equal(readFileSync(new URL(`main/assets/${name}`, root), 'utf8'), readFileSync(new URL(`../clients/shared/${name}`, import.meta.url), 'utf8'), `${name} is byte-identical`);
  }
});
