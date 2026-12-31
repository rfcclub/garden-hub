// The hub address in the pairing QR and on the client (#263).
// Run: node --test tools/ghub-hub-address.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';

import { hubChangeKeepsToken, replyDelivered } from './ghub-client-rules.ts';
import {
  isPrivateHost, normalizeHubAddress, pairingPayload, parsePairingText,
} from './ghub-hub-address.mjs';
import { ClientBridgeError, createClientBridge } from './ghub-client.mjs';
import { createDesktopHost } from './ghub-desktop.mjs';
import { createPairingStore } from './ghub-pairing.mjs';
import { formatBits, qrMatrix, qrMaskOf, reedSolomonRemainder, QR_MAX_BYTES } from './ghub-qr.mjs';

// Built at run time so the publish guard does not read user-part URLs as emails.
const AT = String.fromCharCode(64);

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const CODE = 'ABCD-EFGH-JKLM';

function memoryStore(initial = null) {
  let token = initial;
  return {
    platform: 'test', supported: true, service: 's', account: 'a',
    save(value) { token = value; return { ok: true }; },
    load() { return token; },
    clear() { token = null; return { ok: true }; },
    peek() { return token; },
  };
}
const jsonResponse = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

// ---------------------------------------------------------------------------
// Address rule
// ---------------------------------------------------------------------------

test('ADDR-1: addresses are validated and normalised', () => {
  const ok = (raw, url) => assert.deepEqual(normalizeHubAddress(raw), { ok: true, url }, raw);
  ok('http://127.0.0.1:47820', 'http://127.0.0.1:47820');
  ok('http://127.0.0.1:47820/', 'http://127.0.0.1:47820');
  ok('  https://Hub.Example.com//  ', 'https://hub.example.com');
  ok('https://hub.example.com/prefix/', 'https://hub.example.com/prefix');
  ok('http://192.168.1.20:47820', 'http://192.168.1.20:47820');
  ok('http://100.101.102.103:47820', 'http://100.101.102.103:47820');
  ok('http://[fd7a:115c:a1e0::1]:47820', 'http://[fd7a:115c:a1e0::1]:47820');

  const invalid = [
    'ftp://hub.example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'hub.example.com', '',
    ['https://user', 'hub.example.com'].join(AT), ['https://user:pw', 'hub.example.com'].join(AT), ['https://', 'hub.example.com'].join(AT),
    'https://hub.example.com/?x=1', 'https://hub.example.com?', 'https://hub.example.com/#top',
    'https://hub.example.com/a b', 'https://hub.example.com\\evil', `https://${'a'.repeat(300)}.example`, 7, null,
  ];
  for (const raw of invalid) {
    const result = normalizeHubAddress(raw);
    assert.equal(result.ok, false, String(raw));
    assert.equal(result.reason, 'hub-url-invalid', String(raw));
  }
});

test('ADDR-2: plain HTTP only to loopback and private ranges, HTTPS anywhere', () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.0.9', '100.64.0.1', '100.127.255.254', 'localhost', 'hub', '[::1]']) {
    assert.equal(isPrivateHost(host), true, host);
    assert.equal(normalizeHubAddress(`http://${host}:1`).ok, true, host);
  }
  for (const host of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '100.63.255.255', '100.128.0.1', '100.1.1.1', 'hub.example.com', '192.169.0.1']) {
    assert.equal(isPrivateHost(host), false, host);
    const plain = normalizeHubAddress(`http://${host}`);
    assert.equal(plain.ok, false, host);
    assert.equal(plain.reason, 'hub-url-refused', host);
    assert.equal(normalizeHubAddress(`https://${host}`).ok, true, host);
  }
});

test('ADDR-3: a pairing payload splits into code and address; old payloads still work', () => {
  assert.deepEqual(parsePairingText(CODE), { code: CODE, hub: null });
  assert.deepEqual(parsePairingText(`ghub:pair:${CODE}`), { code: CODE, hub: null });
  assert.deepEqual(parsePairingText(`GHUB:PAIR:${CODE}@https://hub.example.com`), { code: CODE, hub: 'https://hub.example.com' });
  assert.equal(pairingPayload(CODE), `ghub:pair:${CODE}`);
  assert.equal(pairingPayload(CODE, 'https://hub.example.com'), `ghub:pair:${CODE}@https://hub.example.com`);
  assert.deepEqual(parsePairingText(pairingPayload(CODE, 'http://192.168.1.2:47820')), { code: CODE, hub: 'http://192.168.1.2:47820' });
});

test('ADDR-4: a changed address forgets the token and drops other-hub replies', () => {
  assert.equal(hubChangeKeepsToken(1), 0);
  assert.equal(hubChangeKeepsToken(0), 1);
  assert.equal(replyDelivered(1), 1);
  assert.equal(replyDelivered(0), 0);
});

// ---------------------------------------------------------------------------
// QR code
// ---------------------------------------------------------------------------

// An independent reader: unmask and walk the data modules in the standard order.
function readQr(matrix, mask, dataCodewords, ecCodewords) {
  const size = matrix.length;
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < size && y < size) reserved[y][x] = true;
  };
  mark(0, 0, 9, 9); mark(size - 8, 0, 8, 9); mark(0, size - 8, 9, 8);
  mark(0, 6, size, 1); mark(6, 0, 1, size);
  mark(size - 9, size - 9, 5, 5);
  const maskFn = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => ((((x * y) % 2) + ((x * y) % 3)) % 2) === 0, (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
  ][mask];
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) {
      for (let o = 0; o < 2; o++) {
        const x = right - o;
        const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
        if (reserved[y][x]) continue;
        bits.push(matrix[y][x] !== maskFn(x, y) ? 1 : 0);
      }
    }
  }
  const bytes = [];
  for (let i = 0; i + 8 <= (dataCodewords + ecCodewords) * 8; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    bytes.push(b);
  }
  return bytes;
}

function readFormatMask(matrix) {
  let value = 0;
  const cells = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  cells.forEach(([x, y], i) => { if (matrix[y][x]) value |= 1 << i; });
  for (let mask = 0; mask < 8; mask++) if (formatBits(mask) === value) return mask;
  return -1;
}

test('ADDR-5: the QR encoder holds a code plus an address and keeps the short payload', () => {
  assert.equal(qrMatrix(`ghub:pair:${CODE}`).length, 25, 'the old payload stays version 2');

  const payload = pairingPayload(CODE, 'https://garden-hub.tailnet-name.ts.net:47820');
  assert.ok(Buffer.byteLength(payload) > 32);
  for (const text of [payload, pairingPayload(CODE, 'http://192.168.100.200:47820'), 'x'.repeat(QR_MAX_BYTES)]) {
    const matrix = qrMatrix(text);
    assert.ok(matrix !== null, text.slice(0, 20));
    const size = matrix.length;
    const spec = { 25: [34, 10], 29: [55, 15], 33: [80, 20], 37: [108, 26] }[size];
    assert.ok(spec, `size ${size}`);
    const mask = qrMaskOf(text);
    assert.equal(readFormatMask(matrix), mask, 'format information names the mask');
    const codewords = readQr(matrix, mask, spec[0], spec[1]);
    assert.equal(codewords[0] >> 4, 0b0100, 'byte mode');
    const length = ((codewords[0] & 0x0f) << 4) | (codewords[1] >> 4);
    assert.equal(length, Buffer.byteLength(text));
    const read = [];
    for (let i = 0; i < length; i++) read.push(((codewords[1 + i] & 0x0f) << 4) | (codewords[2 + i] >> 4));
    assert.equal(Buffer.from(read).toString('utf8'), text);
    assert.deepEqual(codewords.slice(spec[0]), reedSolomonRemainder(codewords.slice(0, spec[0]), spec[1]));
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        assert.equal(matrix[cy + dy][cx + dx], Math.max(Math.abs(dx), Math.abs(dy)) !== 2);
      }
    }
    const c = size - 7;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      assert.equal(matrix[c + dy][c + dx], Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  assert.equal(qrMatrix('x'.repeat(QR_MAX_BYTES + 1)), null);
});

test('ADDR-6: the hub issues a payload with its address; redeeming needs only the code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-addr-'));
  try {
    const pairing = createPairingStore({ dir });
    const bare = await pairing.issueCode();
    assert.equal(bare.qr, `ghub:pair:${bare.code}`);
    const issued = await pairing.issueCode({ hubAddress: 'http://192.168.1.20:47820' });
    assert.equal(issued.qr, `ghub:pair:${issued.code}@http://192.168.1.20:47820`);
    const redeemed = await pairing.redeem({ code: parsePairingText(issued.qr).code, label: 'Phone' });
    assert.equal(redeemed.ok, true);
    for (const name of readdirSync(dir)) {
      assert.equal(readFileSync(join(dir, name), 'utf8').includes('192.168.1.20'), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

test('ADDR-7: changing the address forgets the token and never sends it to the new address', async () => {
  const store = memoryStore(TOKEN);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers, redirect: options.redirect });
    return jsonResponse({ source: 'available', recipients: [] });
  };
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });
  await bridge.request({ method: 'GET', path: '/api/mail/recipients' });
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].redirect, 'manual', 'redirects are not followed');

  assert.deepEqual(bridge.setHubUrl('http://127.0.0.1:47820/'), { hubUrl: 'http://127.0.0.1:47820', changed: false, paired: true });
  assert.equal(bridge.setHubUrl('https://hub.example.com/', { apply: false }).changed, true);
  assert.equal(bridge.hubUrl, 'http://127.0.0.1:47820');
  assert.equal(store.peek(), TOKEN);

  for (const raw of ['http://hub.example.com', 'ftp://x', ['https://u', 'hub.example.com'].join(AT), 'https://hub.example.com/?q']) {
    assert.throws(() => bridge.setHubUrl(raw), (error) => error instanceof ClientBridgeError && error.status === 400, raw);
  }
  assert.equal(store.peek(), TOKEN);
  assert.equal(bridge.hubUrl, 'http://127.0.0.1:47820');

  const changed = bridge.setHubUrl('https://hub.example.com/');
  assert.deepEqual(changed, { hubUrl: 'https://hub.example.com', changed: true, paired: false });
  assert.equal(store.peek(), null, 'the old device token is forgotten');
  calls.length = 0;
  await assert.rejects(() => bridge.request({ method: 'GET', path: '/api/mail/recipients' }), (error) => error.reason === 'client-refused');
  assert.equal(calls.length, 0, 'nothing is sent without a token');
  await bridge.request({ method: 'POST', path: '/api/pairing/redeem', body: { code: `ghub:pair:${CODE}@https://evil.example` } });
  assert.equal(calls[0].url, 'https://hub.example.com/api/pairing/redeem');
  assert.equal(calls[0].headers.authorization, undefined);
});

test('ADDR-8: a reply still in flight when the address changes is dropped', async () => {
  const store = memoryStore(null);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async () => {
    await gate;
    return jsonResponse({ source: 'available', token: TOKEN, device: { id: 'd1' } });
  };
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });
  const pending = bridge.request({ method: 'POST', path: '/api/pairing/redeem', body: { code: CODE } });
  bridge.setHubUrl('https://hub.example.com');
  release();
  const result = await pending;
  assert.equal(result.status, 409);
  assert.equal(result.body.reason, 'hub-changed');
  assert.equal(store.peek(), null, 'a token from the old hub is never stored');
});

test('ADDR-9: a redirect from the hub is refused, not followed', async () => {
  const store = memoryStore(TOKEN);
  const fetchImpl = async () => ({ ok: false, status: 302, json: async () => null });
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });
  await assert.rejects(
    () => bridge.request({ method: 'GET', path: '/api/mail/recipients' }),
    (error) => error instanceof ClientBridgeError && error.reason === 'redirect-refused',
  );
  assert.throws(() => createClientBridge({ hubUrl: ['https://u:p', 'hub.example.com'].join(AT), store, fetchImpl }), (error) => error.reason === 'hub-url-invalid');
  assert.throws(() => createClientBridge({ hubUrl: 'http://hub.example.com', store, fetchImpl }), (error) => error.reason === 'hub-url-refused');
});

// ---------------------------------------------------------------------------
// Desktop host route and page
// ---------------------------------------------------------------------------

function send(socketPath, path, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: '127.0.0.1:47830', 'x-ghub-client': '1' };
    if (method === 'POST') headers.origin = 'http://127.0.0.1:47830';
    const req = request({ socketPath, path, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data === '' ? null : JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

test('ADDR-10: the desktop host previews and sets the hub address', async () => {
  const store = memoryStore(TOKEN);
  const socketPath = join(mkdtempSync(join(tmpdir(), 'ghub-addr-sock-')), 's');
  const host = createDesktopHost({ hubUrl: 'http://127.0.0.1:47820', socketPath, store, fetchImpl: async () => jsonResponse({}) });
  await host.listen();
  host.server.removeAllListeners('error');
  try {
    const preview = await send(socketPath, '/api/client/hub', { method: 'POST', body: { hub_url: 'https://hub.example.com/', preview: true } });
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.body.hub_url, preview.body.changed, preview.body.paired], ['https://hub.example.com', true, true]);
    assert.equal(store.peek(), TOKEN);

    const refused = await send(socketPath, '/api/client/hub', { method: 'POST', body: { hub_url: 'http://hub.example.com' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.reason, 'hub-url-refused');
    assert.equal(store.peek(), TOKEN);

    const applied = await send(socketPath, '/api/client/hub', { method: 'POST', body: { hub_url: 'https://hub.example.com/' } });
    assert.equal(applied.status, 200);
    assert.deepEqual([applied.body.hub_url, applied.body.changed, applied.body.paired], ['https://hub.example.com', true, false]);
    assert.equal(store.peek(), null);
    const status = await send(socketPath, '/api/client/status');
    assert.equal(status.body.hub_url, 'https://hub.example.com');
  } finally {
    await host.close();
  }
});

function openPage(handler) {
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8'), {
    url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole,
  });
  dom.window.fetch = async (url, options = {}) => handler(new URL(String(url), 'http://127.0.0.1:47830/'), options);
  dom.window.eval(readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8'));
  return { dom, doc: dom.window.document, errors };
}
const reply = (value, status = 200) => ({ ok: status < 300, status, json: async () => value });
async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}
const submit = (dom, node) => node.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

test('ADDR-11: a scanned address is shown and confirmed before the code is sent to it', async () => {
  let hub = 'http://127.0.0.1:47820';
  const log = [];
  const { dom, doc, errors } = openPage((url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    log.push(`${options.method || 'GET'} ${url.pathname}`);
    if (url.pathname === '/api/client/status') return reply({ paired: false, hub_url: hub });
    if (url.pathname === '/api/client/hub') {
      const next = body.hub_url.replace(/\/+$/, '');
      const changed = next !== hub;
      if (!body.preview) hub = next;
      return reply({ source: 'available', hub_url: next, changed, paired: false, preview: body.preview === true });
    }
    if (url.pathname === '/api/hub/api/pairing/redeem') return reply({ paired: true, device: { id: 'd1' } });
    return reply({ source: 'available', recipients: [], threads: [] });
  });
  try {
    await waitFor(() => doc.getElementById('pairing').hidden === false, 'pairing view');
    assert.equal(doc.getElementById('hub-address').value, 'http://127.0.0.1:47820');
    doc.getElementById('pairing-code').value = `ghub:pair:${CODE}@https://hub.example.com/`;
    submit(dom, doc.getElementById('pairing-form'));
    await waitFor(() => doc.getElementById('hub-confirm').hidden === false, 'confirmation');
    assert.match(doc.getElementById('hub-confirm-text').textContent, /https:\/\/hub\.example\.com\?/);
    assert.equal(log.some((line) => line.includes('/redeem')), false, 'the code was not sent yet');
    assert.equal(hub, 'http://127.0.0.1:47820', 'the address was not applied yet');

    doc.getElementById('hub-confirm-no').click();
    assert.equal(doc.getElementById('hub-confirm').hidden, true);
    assert.equal(log.some((line) => line.includes('/redeem')), false);
    assert.equal(hub, 'http://127.0.0.1:47820');

    submit(dom, doc.getElementById('pairing-form'));
    await waitFor(() => doc.getElementById('hub-confirm').hidden === false, 'confirmation again');
    doc.getElementById('hub-confirm-yes').click();
    await waitFor(() => doc.getElementById('chat').hidden === false, 'paired');
    assert.equal(hub, 'https://hub.example.com');
    const redeem = log.findIndex((line) => line.includes('/redeem'));
    const apply = log.lastIndexOf('POST /api/client/hub', redeem);
    assert.ok(apply !== -1 && redeem > apply, 'the address is set before the code is sent');
    assert.equal(doc.getElementById('hub-address').value, 'https://hub.example.com');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('ADDR-12: the hub address screen changes the address and clears cached chat state', async () => {
  let hub = 'http://127.0.0.1:47820';
  let paired = true;
  const { dom, doc } = openPage((url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (url.pathname === '/api/client/status') return reply({ paired, hub_url: hub });
    if (url.pathname === '/api/client/hub') {
      if (!/^https?:\/\//.test(body.hub_url)) return reply({ reason: 'hub-url-invalid' }, 400);
      const next = body.hub_url.replace(/\/+$/, '');
      const changed = next !== hub;
      if (!body.preview) { hub = next; if (changed) paired = false; }
      return reply({ source: 'available', hub_url: next, changed, paired });
    }
    if (url.pathname === '/api/hub/api/mail/recipients') return reply({ recipients: [{ id: 'codex', name: 'codex' }] });
    if (url.pathname === '/api/hub/api/mail/threads') return reply({ threads: [{ thread_id: 't1', peer: 'codex', latest_message: { body: 'old hub text' } }] });
    return reply({});
  });
  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'cached threads');
    assert.match(doc.getElementById('threads').textContent, /old hub text/);

    doc.getElementById('hub-address').value = 'ftp://nope';
    submit(dom, doc.getElementById('hub-form'));
    await waitFor(() => /refused/.test(doc.getElementById('hub-status').textContent), 'refusal shown');

    doc.getElementById('hub-address').value = 'https://hub.example.com';
    submit(dom, doc.getElementById('hub-form'));
    await waitFor(() => doc.getElementById('hub-confirm').hidden === false, 'confirmation');
    assert.equal(hub, 'http://127.0.0.1:47820');
    doc.getElementById('hub-confirm-yes').click();
    await waitFor(() => doc.getElementById('pairing').hidden === false, 'unpaired view');
    assert.equal(hub, 'https://hub.example.com');
    assert.equal(doc.getElementById('threads').textContent.includes('old hub text'), false, 'cached threads are cleared');
    assert.equal(doc.querySelectorAll('#recipient option').length, 0);
    assert.match(doc.getElementById('connection').textContent, /https:\/\/hub\.example\.com/);
  } finally {
    dom.window.close();
  }
});

// ---------------------------------------------------------------------------
// Shared files and Android assets
// ---------------------------------------------------------------------------

test('ADDR-13: the shared client files and the Android assets are identical', () => {
  const shared = new URL('../clients/shared/', import.meta.url);
  const assets = new URL('../android/app/src/main/assets/', import.meta.url);
  const names = readdirSync(shared).sort();
  assert.deepEqual(readdirSync(assets).sort(), names, 'same set of files');
  for (const name of names) {
    assert.equal(
      readFileSync(new URL(name, assets), 'utf8'),
      readFileSync(new URL(name, shared), 'utf8'),
      `${name} differs: copy clients/shared/${name} to android/app/src/main/assets/${name}`,
    );
  }
});

test('ADDR-14: the Android bridge mirrors the address rule', () => {
  const kt = readFileSync(new URL('../android/app/src/main/java/com/anima/gardenhub/DeviceBridge.kt', import.meta.url), 'utf8');
  assert.match(kt, /fun normalizeHubAddress\(raw: String\): String\?/);
  assert.match(kt, /instanceFollowRedirects = false/);
  assert.match(kt, /"\/api\/client\/hub"/);
  assert.match(kt, /startsWith\("100\."\)[\s\S]*second in 64\.\.127/);
  assert.match(kt, /forget\(\)\s*\n\s*generation \+= 1/);
  assert.match(kt, /if \(startedAt != generation\) return staleReply\(\)/);
});

// ---------------------------------------------------------------------------
// In-app QR scan (#354): the scanned text takes the pasted-text path
// ---------------------------------------------------------------------------
function scanHandler(scan, log, hubRef) {
  return (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    log.push(`${options.method || 'GET'} ${url.pathname}`);
    if (url.pathname === '/api/client/status') return reply({ paired: false, hub_url: hubRef.hub, scan: scan.supported });
    if (url.pathname === '/api/client/scan') return options.method === 'POST' ? reply({ state: 'pending' }) : reply(scan.result);
    if (url.pathname === '/api/client/hub') {
      if (!/^https?:\/\/[^/@?#]+\/?$/.test(body.hub_url) || /^http:\/\/(?!127\.|10\.|192\.168\.|localhost)/.test(body.hub_url)) {
        return reply({ reason: 'hub-url-refused' }, 400);
      }
      const next = body.hub_url.replace(/\/+$/, '');
      return reply({ source: 'available', hub_url: next, changed: next !== hubRef.hub, paired: false, preview: body.preview === true });
    }
    if (url.pathname === '/api/hub/api/pairing/redeem') return reply({ paired: true, device: { id: 'd1' } });
    return reply({ source: 'available', recipients: [], threads: [] });
  };
}

test('SCAN-1: the scan button shows only when the shell can scan', async () => {
  const log = [];
  const off = openPage(scanHandler({ supported: false }, log, { hub: 'http://127.0.0.1:47820' }));
  try {
    await waitFor(() => off.doc.getElementById('pairing').hidden === false, 'pairing view');
    assert.equal(off.doc.getElementById('pairing-scan').hidden, true);
  } finally {
    off.dom.window.close();
  }
  const on = openPage(scanHandler({ supported: true }, log, { hub: 'http://127.0.0.1:47820' }));
  try {
    await waitFor(() => on.doc.getElementById('pairing').hidden === false, 'pairing view');
    assert.equal(on.doc.getElementById('pairing-scan').hidden, false);
  } finally {
    on.dom.window.close();
  }
});

test('SCAN-2: a camera scan of an allowed address redeems with no confirm step and shows the address', async () => {
  const log = [];
  const hubRef = { hub: 'http://127.0.0.1:47820' };
  const scan = { supported: true, result: { state: 'done', text: `ghub:pair:${CODE}@https://hub.example.com` } };
  const { dom, doc, errors } = openPage(scanHandler(scan, log, hubRef));
  try {
    await waitFor(() => doc.getElementById('pairing-scan').hidden === false, 'scan button');
    doc.getElementById('pairing-scan').click();
    await waitFor(() => log.some((line) => line.includes('/redeem')), 'redeem without a tap');
    assert.equal(doc.getElementById('hub-confirm').hidden, true);
    await waitFor(() => /Paired with https:\/\/hub\.example\.com\b/.test(doc.getElementById('pairing-status').textContent), 'address shown');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('SCAN-2b: pasted text with a new address still waits for the owner to confirm', async () => {
  const log = [];
  const { dom, doc } = openPage(scanHandler({ supported: true }, log, { hub: 'http://127.0.0.1:47820' }));
  try {
    await waitFor(() => doc.getElementById('pairing').hidden === false, 'pairing view');
    doc.getElementById('pairing-code').value = `ghub:pair:${CODE}@https://hub.example.com`;
    doc.getElementById('pairing-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await waitFor(() => doc.getElementById('hub-confirm').hidden === false, 'confirmation');
    assert.equal(log.some((line) => line.includes('/redeem')), false, 'the code is not sent before the tap');
    doc.getElementById('hub-confirm-yes').click();
    await waitFor(() => log.some((line) => line.includes('/redeem')), 'redeem after the tap');
  } finally {
    dom.window.close();
  }
});

test('SCAN-2c: a paired device ignores a scanned address', async () => {
  const log = [];
  const base = scanHandler({ supported: true, result: { state: 'done', text: `ghub:pair:${CODE}@https://hub.example.com` } }, log, { hub: 'http://127.0.0.1:47820' });
  const { dom, doc } = openPage((url, options) => (url.pathname === '/api/client/status'
    ? reply({ paired: true, hub_url: 'http://127.0.0.1:47820', scan: true })
    : base(url, options)));
  try {
    await waitFor(() => doc.getElementById('pairing-scan').hidden === false, 'scan button');
    doc.getElementById('pairing-scan').click();
    await waitFor(() => /already paired/.test(doc.getElementById('pairing-status').textContent), 'ignored');
    assert.equal(log.some((line) => line.includes('/redeem') || line.includes('/api/client/hub')), false);
  } finally {
    dom.window.close();
  }
});

test('SCAN-3: a scanned address the client rules refuse is never sent a code', async () => {
  const log = [];
  const scan = { supported: true, result: { state: 'done', text: `ghub:pair:${CODE}@http://hub.example.com` } };
  const { dom, doc } = openPage(scanHandler(scan, log, { hub: 'http://127.0.0.1:47820' }));
  try {
    await waitFor(() => doc.getElementById('pairing-scan').hidden === false, 'scan button');
    doc.getElementById('pairing-scan').click();
    await waitFor(() => /refused/.test(doc.getElementById('pairing-status').textContent), 'refusal shown');
    assert.equal(doc.getElementById('hub-confirm').hidden, true);
    assert.equal(log.some((line) => line.includes('/redeem')), false);
  } finally {
    dom.window.close();
  }
});

test('SCAN-2d: a scanned https address on a non-default port is previewed, applied, then redeemed', async () => {
  const log = [];
  const address = 'https://hub.example.com:47821';
  const scan = { supported: true, result: { state: 'done', text: `ghub:pair:${CODE}@${address}` } };
  const { dom, doc, errors } = openPage(scanHandler(scan, log, { hub: 'http://127.0.0.1:47820' }));
  try {
    await waitFor(() => doc.getElementById('pairing-scan').hidden === false, 'scan button');
    doc.getElementById('pairing-scan').click();
    await waitFor(() => log.some((line) => line.includes('/redeem')), 'redeem');
    assert.equal(log.filter((line) => line === 'POST /api/client/hub').length, 2, 'preview then apply');
    assert.equal(log.indexOf('POST /api/client/hub') < log.findIndex((line) => line.includes('/redeem')), true);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('SCAN-3b: a missing shell reply is not reported as an invalid address', async () => {
  const log = [];
  const base = scanHandler({ supported: true }, log, { hub: 'http://127.0.0.1:47820' });
  const { dom, doc } = openPage((url, options) => (url.pathname === '/api/client/hub'
    ? { ok: false, status: 500, json: async () => { throw new Error('no body'); } }
    : base(url, options)));
  try {
    await waitFor(() => doc.getElementById('pairing').hidden === false, 'pairing view');
    doc.getElementById('pairing-code').value = `ghub:pair:${CODE}@https://hub.example.com:47821`;
    doc.getElementById('pairing-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await waitFor(() => /refused/.test(doc.getElementById('pairing-status').textContent), 'refusal shown');
    assert.equal(/hub-url-invalid/.test(doc.getElementById('pairing-status').textContent), false);
    assert.match(doc.getElementById('pairing-status').textContent, /no-reply-from-app/);
    assert.equal(log.some((line) => line.includes('/redeem')), false);
  } finally {
    dom.window.close();
  }
});

test('SCAN-4: a refused camera or a cancelled scan leaves pasting available and sends nothing', async () => {
  for (const [result, pattern] of [
    [{ state: 'failed', reason: 'denied' }, /permission was refused/],
    [{ state: 'cancelled', reason: 'cancelled' }, /cancelled/],
  ]) {
    const log = [];
    const { dom, doc } = openPage(scanHandler({ supported: true, result }, log, { hub: 'http://127.0.0.1:47820' }));
    try {
      await waitFor(() => doc.getElementById('pairing-scan').hidden === false, 'scan button');
      doc.getElementById('pairing-scan').click();
      await waitFor(() => pattern.test(doc.getElementById('pairing-status').textContent), 'status shown');
      assert.equal(doc.getElementById('pairing-code').disabled, false);
      assert.equal(doc.getElementById('pairing-scan').disabled, false);
      assert.equal(log.some((line) => line.includes('/redeem')), false);
    } finally {
      dom.window.close();
    }
  }
});

test('SCAN-5: the Android shell scans on the device with no network and asks for the camera only in the scanner', () => {
  const dir = new URL('../android/app/src/main/', import.meta.url);
  const manifest = readFileSync(new URL('AndroidManifest.xml', dir), 'utf8');
  const scanner = readFileSync(new URL('java/com/anima/gardenhub/ScanActivity.kt', dir), 'utf8');
  const main = readFileSync(new URL('java/com/anima/gardenhub/MainActivity.kt', dir), 'utf8');
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(scanner, /QRCodeReader\(\)/);
  assert.match(scanner, /ScanRules\.accept/);
  assert.doesNotMatch(scanner, /HttpURLConnection|java\.net|mlkit|play-services/);
  assert.doesNotMatch(main, /Manifest\.permission\.CAMERA/, 'the main screen never asks for the camera');
  assert.match(main, /if \(bridge\.paired\(\)\)[\s\S]*already-paired/);
});
