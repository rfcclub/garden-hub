// Paired desktop and mobile clients for colony chat (#236): the client
// decision rules, the operating system's secure storage, the shell bridge that
// keeps the device token out of the page, the desktop host (Windows and macOS
// from one source), the Android app sources, and the shared client page.
// Run: node --test tools/ghub-client.test.mjs
//
// The decision rules live in tools/ghub-client-rules.ts and are proven there
// with gdp-wired; these tests drive the real functions the shells import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { JSDOM, VirtualConsole } from 'jsdom';

import {
  hubUrlAllowed, proxyAllows, storeDecision, tokenVisible,
} from './ghub-client-rules.ts';
import { createSecureStore, SECURE_STORE_ACCOUNT, SECURE_STORE_SERVICE } from './ghub-secure-store.mjs';
import { classifyPath, ClientBridgeError, createClientBridge, isPrivateHost } from './ghub-client.mjs';
import { createDesktopHost, openWindow } from './ghub-desktop.mjs';

const HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../clients/shared/client.css', import.meta.url), 'utf8');
const XSS = '<img id="client-xss" src=x onerror="window.clientXss=true">';

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

function makeTempDir(prefix = 'ghub-client-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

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

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// ---------------------------------------------------------------------------
// 1. Proven decision rules, driven through the real functions
// ---------------------------------------------------------------------------

test('CLIENT-1: the proven client rules are the code that runs (proxy, token visibility, store, hub URL)', () => {
  // proxyAllows: exhaustively over every method, route bucket and token state.
  for (const method of [0, 1, 2]) {
    for (const pathKind of [0, 1, 2, 3, 4, 6, 7]) {
      for (const hasToken of [0, 1]) {
        const result = proxyAllows(method, pathKind, hasToken);
        assert.ok(result === 0 || result === 1);
        if (result === 1) {
          assert.ok([0, 1, 2, 6, 7].includes(pathKind), 'owner-only management is never forwarded');
          if (pathKind === 2) assert.equal(method, 1, 'only POST redeem');
          if (pathKind === 0) assert.equal(method, 0, 'only GET mail reads');
          if (pathKind === 1) assert.equal(method, 1, 'only POST mail sends');
          if (pathKind === 6) assert.equal(method, 1, 'only POST uploads');
          if (pathKind === 7) assert.equal(method, 0, 'only GET reads');
          if (pathKind === 0 || pathKind === 1 || pathKind === 6 || pathKind === 7) assert.equal(hasToken, 1, 'mail and attachments need a stored token');
        }
        if (pathKind === 3) assert.equal(result, 0, 'anything else is refused');
        if (pathKind === 2 && method === 1) assert.equal(result, 1, 'redeem needs no token');
        if ((pathKind === 0 || pathKind === 1 || pathKind === 6 || pathKind === 7) && hasToken === 0) assert.equal(result, 0);
        if (pathKind === 6 && method === 1 && hasToken === 1) assert.equal(result, 1);
        if (pathKind === 7 && method === 0 && hasToken === 1) assert.equal(result, 1);
      }
    }
  }

  // tokenVisible: a body carrying a device token is never handed to the page.
  assert.equal(tokenVisible(1), 0);
  assert.equal(tokenVisible(0), 1);

  // storeDecision: only a successful redeem carrying a token stores it.
  assert.equal(storeDecision(1, 1), 1);
  assert.equal(storeDecision(1, 0), 0);
  assert.equal(storeDecision(0, 1), 0);
  assert.equal(storeDecision(0, 0), 0);

  // hubUrlAllowed: https anywhere; plain http only to a private host.
  assert.equal(hubUrlAllowed(1, 0), 1);
  assert.equal(hubUrlAllowed(1, 1), 1);
  assert.equal(hubUrlAllowed(0, 1), 1);
  assert.equal(hubUrlAllowed(0, 0), 0, 'a public host over plain HTTP is refused');
  for (const https of [0, 1]) {
    for (const privateHost of [0, 1]) {
      const result = hubUrlAllowed(https, privateHost);
      if (https === 0 && privateHost === 0) assert.equal(result, 0);
      else assert.equal(result, 1);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Operating system secure storage: no plaintext fallback
// ---------------------------------------------------------------------------

test('CLIENT-2: the device token is kept in the operating system secure storage, per platform', () => {
  const calls = [];
  const run = (command, args, options = {}) => {
    calls.push({ command, args, input: options.input });
    if (command === 'security' && args[0] === 'find-generic-password') return `${TOKEN}\n`;
    if (command === 'secret-tool' && args[0] === 'lookup') return `${TOKEN}\n`;
    if (command === 'powershell.exe' && args.join(' ').includes('Unprotect')) return TOKEN;
    return '';
  };

  // macOS: Keychain through `security`, never a shell.
  const mac = createSecureStore({ platform: 'darwin', run });
  assert.equal(mac.supported, true);
  assert.deepEqual(mac.save(TOKEN), { ok: true });
  const macSave = calls.at(-1);
  assert.equal(macSave.command, 'security');
  assert.deepEqual(macSave.args.slice(0, 6), ['add-generic-password', '-U', '-a', SECURE_STORE_ACCOUNT, '-s', SECURE_STORE_SERVICE]);
  assert.equal(macSave.args[6], '-w');
  assert.equal(mac.load(), TOKEN);
  assert.deepEqual(calls.at(-1).args.slice(0, 2), ['find-generic-password', '-a']);
  mac.clear();
  assert.deepEqual(calls.at(-1).args.slice(0, 2), ['delete-generic-password', '-a']);

  // Windows: DPAPI ciphertext under %LOCALAPPDATA%, the token only on stdin.
  calls.length = 0;
  const win = createSecureStore({ platform: 'win32', run });
  assert.equal(win.supported, true);
  assert.deepEqual(win.save(TOKEN), { ok: true });
  const winSave = calls.at(-1);
  assert.equal(winSave.command, 'powershell.exe');
  assert.equal(winSave.input, TOKEN, 'the token travels on stdin, never in argv');
  assert.ok(winSave.args.every((arg) => !arg.includes(TOKEN)), 'the token is never in an argument');
  assert.ok(winSave.args.join(' ').includes('ProtectedData'));
  assert.ok(winSave.args.join(' ').includes('CurrentUser'));
  assert.ok(winSave.args.join(' ').includes('device-token.bin'));
  assert.equal(win.load(), TOKEN);
  assert.ok(calls.at(-1).args.join(' ').includes('Unprotect'));

  // Linux: libsecret through `secret-tool`, token on stdin.
  calls.length = 0;
  const linux = createSecureStore({ platform: 'linux', run });
  assert.deepEqual(linux.save(TOKEN), { ok: true });
  assert.equal(calls.at(-1).command, 'secret-tool');
  assert.equal(calls.at(-1).input, TOKEN);
  assert.equal(linux.load(), TOKEN);

  // Any other platform is refused: there is no plaintext fallback.
  const other = createSecureStore({ platform: 'sunos', run });
  assert.equal(other.supported, false);
  assert.deepEqual(other.save(TOKEN), { ok: false, reason: 'platform-unsupported' });
  assert.equal(other.load(), null);
  assert.deepEqual(other.clear(), { ok: false, reason: 'platform-unsupported' });

  // A refused store command is reported, not silently swallowed.
  const failing = createSecureStore({
    platform: 'darwin',
    run: () => { throw new Error('keychain locked'); },
  });
  assert.deepEqual(failing.save(TOKEN), { ok: false, reason: 'secure-store-failed' });
  assert.equal(failing.load(), null);

  // A non-token value is never stored or accepted back.
  const strict = createSecureStore({ platform: 'darwin', run });
  assert.throws(() => strict.save('short'), (error) => error.reason === 'invalid-token');
  const garbage = createSecureStore({ platform: 'darwin', run: () => 'not a token!' });
  assert.equal(garbage.load(), null);
});

// ---------------------------------------------------------------------------
// 3. The shell bridge: token never reaches the page
// ---------------------------------------------------------------------------

test('CLIENT-3: the bridge pairs, keeps the token out of the page, and forwards only allowed routes', async () => {
  const store = memoryStore(null);
  const calls = [];
  let redeemStatus = 200;
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method: options.method ?? 'GET', path: parsed.pathname, body, headers: options.headers ?? {} });
    if (parsed.pathname === '/api/pairing/redeem') {
      if (redeemStatus !== 200) return jsonResponse({ error: 'Pairing refused', reason: 'invalid-code' }, redeemStatus);
      return jsonResponse({ source: 'available', device: { id: 'dev-1', label: 'Laptop' }, token: TOKEN, token_ttl_seconds: 600 });
    }
    if (parsed.pathname === '/api/mail/recipients') {
      return jsonResponse({ source: 'available', actor: 'owner', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }] });
    }
    if (parsed.pathname === '/api/mail/messages') {
      return jsonResponse({ source: 'available', receipt: { id: 'r1', outcome: { to: body.to, status: 'queued', stage: 'accepted' } } });
    }
    if (parsed.pathname === '/api/pairing/code') {
      return jsonResponse({ source: 'available', code: 'ABCD-EFGH-JKLM' });
    }
    return jsonResponse({ error: 'not found' }, 404);
  };
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });

  // Before pairing, mail reads and sends are refused by the proven rule.
  assert.equal(bridge.paired(), false);
  await assert.rejects(() => bridge.request({ method: 'GET', path: '/api/mail/recipients' }),
    (error) => error instanceof ClientBridgeError && error.reason === 'client-refused');
  await assert.rejects(() => bridge.request({ method: 'POST', path: '/api/mail/messages', body: { to: 'codex', body: 'hi' } }),
    (error) => error.reason === 'client-refused');

  // Owner-only pairing management is never forwarded, paired or not.
  for (const path of ['/api/pairing/code', '/api/pairing/devices', '/api/pairing/devices/dev-1']) {
    await assert.rejects(() => bridge.request({ method: path.endsWith('devices') || path.endsWith('code') ? 'POST' : 'DELETE', path }),
      (error) => error.reason === 'client-refused');
  }
  assert.equal(calls.length, 0, 'nothing reached the hub for refused requests');

  // A scanned QR payload is normalised to the code; the token stays in secure storage.
  const paired = await bridge.request({ method: 'POST', path: '/api/pairing/redeem', body: { code: 'ghub:pair:ABCD-EFGH-JKLM', label: 'Laptop' } });
  assert.equal(paired.status, 200);
  assert.equal(paired.body.paired, true);
  assert.equal(JSON.stringify(paired.body).includes(TOKEN), false, 'the page never receives the token');
  assert.equal(paired.body.token, undefined);
  assert.equal(store.peek(), TOKEN, 'the shell stored the token in secure storage');
  const redeemCall = calls.find((call) => call.path === '/api/pairing/redeem');
  assert.equal(redeemCall.body.code, 'ABCD-EFGH-JKLM');
  assert.equal(redeemCall.headers.origin, 'http://127.0.0.1:47820', 'redeem carries the exact Origin');
  assert.equal(redeemCall.headers.authorization, undefined, 'redeem needs no owner credential');
  assert.equal(bridge.paired(), true);

  // After pairing, mail reads and sends carry the bearer token on the shell side.
  const recipients = await bridge.request({ method: 'GET', path: '/api/mail/recipients' });
  assert.equal(recipients.status, 200);
  const readCall = calls.at(-1);
  assert.equal(readCall.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(readCall.headers.origin, 'http://127.0.0.1:47820');

  const sent = await bridge.request({ method: 'POST', path: '/api/mail/messages', body: { commandId: 'cmd-1', to: 'codex', body: 'hello' } });
  assert.equal(sent.status, 200);
  assert.equal(calls.at(-1).headers.authorization, `Bearer ${TOKEN}`);

  // A refused redeem stores nothing.
  store.clear();
  redeemStatus = 401;
  const refused = await bridge.request({ method: 'POST', path: '/api/pairing/redeem', body: { code: 'WRONG-CODE-HERE' } });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.paired, false);
  assert.equal(store.peek(), null);
});

test('CLIENT-4: a refused token is dropped and reported as pairing-required', async () => {
  const store = memoryStore(TOKEN);
  const fetchImpl = async () => jsonResponse({ error: 'Unauthorized', reason: 'invalid-credentials' }, 401);
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });

  const result = await bridge.request({ method: 'GET', path: '/api/mail/threads' });
  assert.equal(result.status, 401);
  assert.equal(result.body.reason, 'pairing-required');
  assert.equal(store.peek(), null, 'the refused token is removed from secure storage');
  assert.equal(bridge.paired(), false);
});

test('CLIENT-5: a public hub over plain HTTP is refused; private and https hosts are allowed', () => {
  const store = memoryStore(TOKEN);
  const fetchImpl = async () => jsonResponse({});
  assert.throws(
    () => createClientBridge({ hubUrl: 'http://hub.example.com:47820', store, fetchImpl }),
    (error) => error instanceof ClientBridgeError && error.reason === 'hub-url-refused',
  );
  assert.doesNotThrow(() => createClientBridge({ hubUrl: 'https://hub.example.com', store, fetchImpl }));
  for (const hubUrl of [
    'http://127.0.0.1:47820', 'http://localhost:47820', 'http://10.1.2.3:47820',
    'http://172.16.0.9:47820', 'http://172.31.255.1:47820', 'http://192.168.1.20:47820',
    'http://[::1]:47820', 'http://hub:47820',
  ]) {
    assert.doesNotThrow(() => createClientBridge({ hubUrl, store, fetchImpl }), `allowed: ${hubUrl}`);
  }
  assert.equal(isPrivateHost('172.15.0.1'), false);
  assert.equal(isPrivateHost('172.32.0.1'), false);
  assert.equal(isPrivateHost('8.8.8.8'), false);
  assert.equal(isPrivateHost('hub.example.com'), false);

  // classifyPath matches the rule buckets.
  assert.equal(classifyPath('GET', '/api/mail/peers'), 0);
  assert.equal(classifyPath('GET', '/api/mail/threads/thr-1'), 0);
  assert.equal(classifyPath('GET', '/api/mail/commands/cmd-1'), 0);
  assert.equal(classifyPath('GET', '/api/mail/mesh'), 0);
  assert.equal(classifyPath('POST', '/api/mail/messages'), 1);
  assert.equal(classifyPath('POST', '/api/mail/mesh/sync'), 1);
  assert.equal(classifyPath('POST', '/api/pairing/redeem'), 2);
  assert.equal(classifyPath('POST', '/api/pairing/code'), 3);
  assert.equal(classifyPath('GET', '/api/pairing/devices'), 3);
  assert.equal(classifyPath('DELETE', '/api/pairing/devices/dev-1'), 3);
  assert.equal(classifyPath('POST', '/api/mail/messages?x=1'), 1);
});

// ---------------------------------------------------------------------------
// 4. The desktop host (Windows and macOS from one source)
// ---------------------------------------------------------------------------

// Loopback TCP listen is not available to the tests' sandbox, so the desktop
// host is driven over a Unix socket with the same HTTP server and handlers.
function listen(host, socketPath) {
  return host.listen().then(() => {
    host.server.removeAllListeners('error');
    return { socketPath };
  });
}

// The shell's own page marks every call with its client header; a cross-site
// page cannot add it without a CORS preflight, which the host never answers.
function send(socketPath, path, { method = 'GET', headers = {}, body, page = true } = {}) {
  const baseHeaders = { host: '127.0.0.1:47830' };
  if (page) baseHeaders['x-ghub-client'] = '1';
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: { ...baseHeaders, ...headers },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('CLIENT-6: the desktop host serves the client page and proxies its hub calls with the stored token', async () => {
  const store = memoryStore(null);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method: options.method ?? 'GET', path: parsed.pathname, body, headers: options.headers ?? {} });
    if (parsed.pathname === '/api/pairing/redeem') {
      return jsonResponse({ source: 'available', device: { id: 'dev-1', label: 'Desktop' }, token: TOKEN, token_ttl_seconds: 600 });
    }
    if (parsed.pathname === '/api/mail/recipients') {
      return jsonResponse({ source: 'available', actor: 'owner', colony: '@colony', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }] });
    }
    if (parsed.pathname === '/api/mail/threads') {
      return jsonResponse({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'read', 'answered'] });
    }
    if (parsed.pathname === '/api/mail/messages') {
      return jsonResponse({ source: 'available', receipt: { id: 'r1', outcome: { to: body.to, status: 'queued', stage: 'accepted' } } });
    }
    return jsonResponse({ error: 'not found' }, 404);
  };
  const socketPath = join(makeTempDir('ghub-client-sock-'), 's');
  const host = createDesktopHost({ hubUrl: 'http://127.0.0.1:47820', socketPath, store, fetchImpl });
  const address = await listen(host, socketPath);
  try {
    const port = address.socketPath;
    const origin = 'http://127.0.0.1:47830';

    // The page, script and stylesheet are served from the bundle with a
    // restrictive CSP: no inline script, no foreign connection.
    for (const [path, type] of [['/', 'text/html'], ['/client.js', 'text/javascript'], ['/client.css', 'text/css']]) {
      const res = await send(port, path);
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], new RegExp(type));
      assert.match(res.headers['content-security-policy'], /default-src 'none'/);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }

    // Unknown paths are a plain 404.
    assert.equal((await send(port, '/nope')).status, 404);

    // Unpaired: status says so, and a hub call is refused before it leaves.
    const status = await send(port, '/api/client/status');
    assert.equal(JSON.parse(status.body).paired, false);
    const refused = await send(port, '/api/hub/api/mail/recipients');
    assert.equal(refused.status, 403);
    assert.equal(JSON.parse(refused.body).reason, 'client-refused');
    assert.equal(calls.length, 0);

    // A foreign Origin is refused.
    const foreign = await send(port, '/api/hub/api/pairing/redeem', {
      method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(JSON.parse(foreign.body).reason, 'invalid-origin');

    // Pair through the shell: the token stays in secure storage, never in the reply.
    const paired = await send(port, '/api/hub/api/pairing/redeem', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM', label: 'Desktop' }),
    });
    assert.equal(paired.status, 200);
    assert.equal(paired.body.includes(TOKEN), false, 'the token never reaches the page');
    assert.equal(JSON.parse(paired.body).paired, true);
    assert.equal(store.peek(), TOKEN);

    // Now the page's hub reads and sends work, with the token attached here.
    const recipients = await send(port, '/api/hub/api/mail/recipients');
    assert.equal(recipients.status, 200);
    assert.equal(calls.at(-1).headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(calls.at(-1).headers.origin, 'http://127.0.0.1:47820');

    // Owner-only pairing management is not proxied even when paired.
    const management = await send(port, '/api/hub/api/pairing/devices');
    assert.equal(management.status, 403);
    assert.equal(JSON.parse(management.body).reason, 'client-refused');

    // A POST from the page without the shell's own Origin is refused.
    const noOrigin = await send(port, '/api/hub/api/mail/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-1', to: 'codex', body: 'hi' }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(JSON.parse(noOrigin.body).reason, 'invalid-origin');

    const sent = await send(port, '/api/hub/api/mail/messages', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-1', to: 'codex', body: 'hi' }),
    });
    assert.equal(sent.status, 200);
    assert.equal(JSON.parse(sent.body).receipt.outcome.stage, 'accepted');

    // Unpair clears secure storage; the shell then refuses hub calls again.
    const unpaired = await send(port, '/api/client/unpair', { method: 'POST', headers: { origin }, body: '{}' });
    assert.equal(unpaired.status, 200);
    assert.equal(store.peek(), null);
    assert.equal((await send(port, '/api/hub/api/mail/recipients')).status, 403);
  } finally {
    await host.close();
  }
});

test('CLIENT-6b: the desktop host refuses cross-site reads, foreign hosts and unresolved paths', async () => {
  const store = memoryStore(TOKEN);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET' });
    return jsonResponse({ source: 'available', threads: [] });
  };
  const socketPath = join(makeTempDir('ghub-client-sock-'), 's');
  const host = createDesktopHost({ hubUrl: 'http://127.0.0.1:47820', socketPath, store, fetchImpl });
  await listen(host, socketPath);
  try {
    const origin = 'http://127.0.0.1:47830';

    // A no-cors GET from another site carries no Origin and no client header:
    // it must not be answered with the paired owner's mail.
    const noHeader = await send(socketPath, '/api/hub/api/mail/threads', { page: false });
    assert.equal(noHeader.status, 403);
    assert.equal(JSON.parse(noHeader.body).reason, 'invalid-request');

    // A foreign Origin is refused on GET as well as POST, and the accepted
    // origin is the bound address, not the client-supplied Host header.
    const foreignOrigin = await send(socketPath, '/api/hub/api/mail/threads', {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(JSON.parse(foreignOrigin.body).reason, 'invalid-origin');
    const rebound = await send(socketPath, '/api/hub/api/mail/threads', {
      page: false, headers: { host: 'evil.example', origin: 'http://evil.example' },
    });
    assert.equal(rebound.status, 403);
    assert.equal(JSON.parse(rebound.body).reason, 'invalid-origin');
    const reboundHost = await send(socketPath, '/api/hub/api/mail/threads', { headers: { host: 'evil.example' } });
    assert.equal(reboundHost.status, 403);
    assert.equal(JSON.parse(reboundHost.body).reason, 'invalid-host');

    // A write without an Origin is refused even with the page's client header.
    const writeNoOrigin = await send(socketPath, '/api/hub/api/mail/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(writeNoOrigin.status, 403);
    assert.equal(JSON.parse(writeNoOrigin.body).reason, 'invalid-origin');

    // Nothing above reached the hub.
    assert.equal(calls.length, 0);

    // The shell's own page call still works.
    const ok = await send(socketPath, '/api/hub/api/mail/threads', { headers: { origin } });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);

    // A path that resolves to another route than the one it classifies as is
    // refused before it is forwarded: dot segments, encoded dot segments,
    // backslashes, doubled slashes, fragments and encoded separators.
    for (const hostile of [
      '/api/hub/api/mail/threads/../pairing/devices?x',
      '/api/hub/api/mail/threads/%2e%2e/pairing/devices',
      '/api/hub/api/mail/threads/x\\..\\..\\pairing\\devices?y',
      '/api/hub/api/mail/threads/..%2f..%2fpairing%2fdevices',
      '/api/hub/api/mail/threads//pairing/devices',
      '/api/hub/api/mail/recipients%23',
      '/api/hub/api/mail/threads/./x',
    ]) {
      const res = await send(socketPath, hostile, { headers: { origin } });
      assert.equal(res.status, 403, `${hostile} must be refused`);
      assert.equal(JSON.parse(res.body).reason, 'client-refused', `${hostile} is refused by the path rule`);
    }
    assert.equal(calls.length, 1, 'no hostile path reached the hub');

    // An ordinary query and an encoded thread id still work.
    const page = await send(socketPath, '/api/hub/api/mail/threads?limit=20', { headers: { origin } });
    assert.equal(page.status, 200);
    const thread = await send(socketPath, '/api/hub/api/mail/threads/thread%2E1', { headers: { origin } });
    assert.equal(thread.status, 200);
    assert.equal(calls.length, 3);
  } finally {
    await host.close();
  }
});

test('CLIENT-6c: the bridge refuses a path that resolves to another route than it classifies as', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET' });
    return jsonResponse({ source: 'available' });
  };
  const bridge = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store: memoryStore(TOKEN), fetchImpl });
  for (const hostile of [
    '/api/mail/threads/../pairing/devices',
    '/api/mail/threads/%2e%2e/pairing/devices',
    '/api/mail/threads/x\\..\\..\\pairing\\devices?y',
    '/api/mail/threads/..%2f..%2fpairing%2fdevices',
    '/api/mail/recipients#',
    '/api/mail/threads//x',
  ]) {
    await assert.rejects(
      () => bridge.request({ method: 'GET', path: hostile }),
      (error) => error instanceof ClientBridgeError && error.reason === 'client-refused',
      hostile,
    );
  }
  await assert.rejects(
    () => bridge.request({ method: 'POST', path: '/api/mail/messages/../pairing/code', body: {} }),
    (error) => error.reason === 'client-refused',
  );
  assert.equal(calls.length, 0, 'no hostile path reached the hub');

  // The routes the page really uses are still forwarded.
  await bridge.request({ method: 'GET', path: '/api/mail/threads?limit=20' });
  await bridge.request({ method: 'GET', path: '/api/mail/threads/thread%2E1' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:47820/api/mail/threads?limit=20');
});

test('CLIENT-7: the desktop window uses the system window on macOS and an installed app window elsewhere', async () => {
  const spawned = [];
  const spawnImpl = (command, args) => {
    spawned.push({ command, args });
    return { unref() {} };
  };
  const mac = await openWindow('http://127.0.0.1:47830/', { platform: 'darwin', spawnImpl });
  assert.equal(mac.opened, true);
  assert.equal(spawned.at(-1).command, 'osascript');
  assert.ok(spawned.at(-1).args.join(' ').includes('http://127.0.0.1:47830/'));

  // Windows: Edge (or Chrome) in app mode, never a tab in the shared profile.
  const win = await openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl });
  assert.equal(win.opened, true);
  assert.equal(spawned.at(-1).command, 'msedge');
  assert.deepEqual(spawned.at(-1).args, ['--app=http://127.0.0.1:47830/']);

  // A failed spawn falls through to the next candidate, then reports honestly.
  // child_process.spawn reports a missing executable through an asynchronous
  // 'error' event, so the fallback has to survive that, not only a throw.
  const attempts = [];
  const failing = (command, args) => {
    attempts.push(command);
    if (command === 'msedge') throw new Error('not installed');
    return { unref() {} };
  };
  const fallback = await openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl: failing });
  assert.equal(fallback.opened, true);
  assert.equal(fallback.via, 'chrome');
  assert.deepEqual(attempts, ['msedge', 'chrome']);

  const none = await openWindow('http://127.0.0.1:47830/', {
    platform: 'win32', spawnImpl: () => { throw new Error('not installed'); },
  });
  assert.deepEqual(none, { opened: false, via: null });

  // A real missing executable is an async 'error' event: it must not crash the
  // host, and the next candidate is still tried.
  const emitters = [];
  const asyncFail = (command, args) => {
    attempts.push(command);
    const child = new EventEmitter();
    child.unref = () => {};
    emitters.push({ command, child });
    return child;
  };
  attempts.length = 0;
  const pending = openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl: asyncFail });
  assert.deepEqual(attempts, ['msedge']);
  emitters.at(-1).child.emit('error', new Error('spawn msedge ENOENT'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(attempts, ['msedge', 'chrome'], 'the error event falls through to the next candidate');
  emitters.at(-1).child.emit('spawn');
  const recovered = await pending;
  assert.deepEqual(recovered, { opened: true, via: 'chrome' });

  // Every candidate missing: the async error on each one is absorbed and the
  // host reports that no window could be opened instead of dying.
  attempts.length = 0;
  emitters.length = 0;
  let settled = null;
  openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl: asyncFail })
    .then((value) => { settled = value; });
  // Each candidate fails with an async 'error' event; the host moves on to the
  // next one and finally reports that no window could be opened.
  for (let i = 0; i < 20 && settled === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const fresh = emitters.filter((entry) => !entry.emitted);
    for (const entry of fresh) {
      entry.emitted = true;
      entry.child.emit('error', new Error('ENOENT'));
    }
  }
  assert.deepEqual(settled, { opened: false, via: null });
  assert.deepEqual(attempts, ['msedge', 'chrome']);

  // The real child_process.spawn reports a missing executable through its
  // asynchronous 'error' event, not a throw: drive it for real so the host
  // survives and reports honestly instead of dying on an unhandled error.
  const realAttempts = [];
  const missing = (command, args, options) => {
    realAttempts.push(command);
    return spawn(join(tmpdir(), 'ghub-no-such-browser'), args, options);
  };
  const realMissing = await openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl: missing });
  assert.deepEqual(realMissing, { opened: false, via: null });
  assert.deepEqual(realAttempts, ['msedge', 'chrome'], 'both candidates are tried after a real ENOENT');

  // And a real executable that does spawn is confirmed through its 'spawn'
  // event before the window is reported open.
  const present = (command, args, options) => spawn(process.execPath, ['-e', '0'], options);
  const realOpened = await openWindow('http://127.0.0.1:47830/', { platform: 'win32', spawnImpl: present });
  assert.deepEqual(realOpened, { opened: true, via: 'msedge' });
});

// ---------------------------------------------------------------------------
// 5. The Android app sources
// ---------------------------------------------------------------------------

test('CLIENT-8: the Android client keeps its token in EncryptedSharedPreferences and forwards only allowed routes', () => {
  const root = new URL('../android/', import.meta.url);
  const activity = readFileSync(new URL('app/src/main/java/com/anima/gardenhub/MainActivity.kt', root), 'utf8');
  const bridge = readFileSync(new URL('app/src/main/java/com/anima/gardenhub/DeviceBridge.kt', root), 'utf8');
  const manifest = readFileSync(new URL('app/src/main/AndroidManifest.xml', root), 'utf8');
  const gradle = readFileSync(new URL('app/build.gradle.kts', root), 'utf8');

  // The token is in EncryptedSharedPreferences (Android Keystore), never a plain file.
  assert.match(bridge, /EncryptedSharedPreferences\.create/);
  assert.match(bridge, /MasterKey\.Builder/);
  assert.match(bridge, /AES256_GCM/);
  assert.equal(/getSharedPreferences\([^)]*TOKEN|TOKEN_KEY[^\n]*getSharedPreferences/.test(bridge), false);

  // The page is served from the app's own assets under the virtual origin and
  // never has file access or a foreign origin.
  assert.match(activity, /WebViewAssetLoader/);
  assert.match(activity, /allowFileAccess = false/);
  assert.match(activity, /addWebMessageListener\(\s*webView,\s*"ghubPort"/);
  assert.ok(manifest.includes('android:allowBackup="false"'), 'the token is never backed up');
  assert.ok(gradle.includes('androidx.security:security-crypto'), 'EncryptedSharedPreferences dependency');

  // The Kotlin route rule mirrors the proven rule: redeem needs no token, mail
  // needs a token, owner-only pairing management is absent.
  assert.match(bridge, /"\/api\/pairing\/redeem"/);
  assert.match(bridge, /READ_PATTERN/);
  assert.match(bridge, /SEND_PATHS/);
  assert.equal(bridge.includes('"/api/pairing/code"'), false, 'owner-only pairing code is never forwarded');
  assert.equal(bridge.includes('"/api/pairing/devices"'), false, 'owner-only device management is never forwarded');

  // The token in a redeem response is stripped before the page sees it.
  assert.match(bridge, /deviceToken/);
  assert.match(bridge, /putString\(TOKEN_KEY, deviceToken\)/);
  assert.match(bridge, /"paired", issued && deviceToken != null/);
  assert.equal(/envelope\(status, parsed\)/.test(bridge.split('redeemResponse')[1] ?? ''), false,
    'a redeem response is never returned raw');

  // The shared page is bundled in the app assets, byte-identical to clients/shared.
  const assets = new URL('app/src/main/assets/', root);
  assert.equal(readFileSync(new URL('index.html', assets), 'utf8'), HTML);
  assert.equal(readFileSync(new URL('client.js', assets), 'utf8'), SCRIPT);
  assert.equal(readFileSync(new URL('client.css', assets), 'utf8'), CSS);

  // The manifest allows the private network over cleartext only as the hub
  // URL rule allows; there is no broad usesCleartextTraffic flag.
  assert.equal(manifest.includes('usesCleartextTraffic="true"'), false);

  // Blocking HttpURLConnection I/O never runs on the WebView/main thread: the
  // bridge call is handed to a background executor and the reply is posted
  // back through the reply proxy.
  assert.match(activity, /Executors\.newSingleThreadExecutor\(\)/);
  assert.match(activity, /worker\.execute\s*\{/);
  assert.match(activity, /mainHandler\.post\s*\{\s*replyProxy\.postMessage/);
  const listener = activity.slice(activity.indexOf('addWebMessageListener'));
  const inline = listener.indexOf('val reply = handleMessage(data)');
  const offloaded = listener.indexOf('worker.execute');
  assert.ok(offloaded !== -1 && inline > offloaded,
    'handleMessage runs inside the worker executor, never inline in the listener');

  // A launch intent may not repoint an already-paired app: the launcher
  // activity is exported, so any installed app could otherwise hand it a
  // hostile hub URL and the stored device token would travel there as Bearer.
  assert.match(activity, /val paired = \(storedBridge \?: DeviceBridge\(applicationContext, DEFAULT_HUB_URL\)\)\.paired\(\)/);
  assert.match(activity, /!paired\s*$/m);
  assert.match(activity, /val hubUrl = if \(requestedAllowed\) requestedHub!! else storedHub/);
  assert.equal(/val hubUrl = intent\?\.getStringExtra\(\"hubUrl\"\)/.test(activity), false,
    'an intent extra is never taken as the hub URL unconditionally');
  // A stored hub URL an older build accepted must not crash onCreate: the
  // bridge construction is guarded and a rejected value falls back to the default.
  assert.match(activity, /runCatching \{ DeviceBridge\(applicationContext, savedHub\) \}\.getOrNull\(\)/);
  assert.match(activity, /val storedHub = if \(storedBridge != null\) savedHub else DEFAULT_HUB_URL/);

  // The Android bridge resolves a path before judging it, like the desktop
  // bridge: a dot segment cannot classify as mail and arrive as management.
  assert.match(bridge, /private fun pathStable\(rawPath: String\): Boolean/);
  assert.match(bridge, /if \(!pathStable\(path\)\) return false/);
  assert.match(bridge, /UNSAFE_PATH/);
});

// ---------------------------------------------------------------------------
// 6. The shared client page: pairing, group/colony, stages, threads
// ---------------------------------------------------------------------------

// Recent, so the list does not treat the thread as archived.
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

function openClientDom(handler, { port = null } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, {
    url: 'http://127.0.0.1:47830/',
    runScripts: 'outside-only',
    virtualConsole,
  });
  dom.window.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url), 'http://127.0.0.1:47830/');
    if (port) return port(parsed, options);
    return handler(parsed, options);
  };
  dom.window.eval(SCRIPT);
  return { dom, doc: dom.window.document, errors };
}

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function replyJson(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

test('CLIENT-UI-1: the client page pairs, shows accepted-is-not-delivered, and keeps hostile text inert', async () => {
  let paired = false;
  const posted = [];
  const { dom, doc, errors } = openClientDom((url, options) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/hub/api/pairing/redeem' && options.method === 'POST') {
      paired = true;
      return replyJson({ source: 'available', device: { id: 'dev-1' }, paired: true });
    }
    if (url.pathname === '/api/hub/api/mail/recipients') {
      return replyJson({
        source: 'available', actor: 'owner', colony: '@colony',
        recipients: [
          { id: 'codex', name: `codex ${XSS}`, kind: 'peer', state: 'unknown', online: null },
          { id: 'worker-alpha', name: 'Alpha', kind: 'agent', state: 'working', online: true },
        ],
        unavailable_states: ['delivered', 'read', 'answered'],
      });
    }
    if (url.pathname === '/api/hub/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'read', 'answered'] });
    }
    if (url.pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      posted.push(payload);
      return replyJson({ source: 'available', receipt: { id: 'r1', outcome: { to: payload.to, status: 'queued', stage: 'accepted' } } });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.getElementById('pairing').hidden === false, 'pairing view shown');
    assert.equal(doc.getElementById('chat').hidden, true);

    // Pair with a typed code.
    doc.getElementById('pairing-code').value = 'ABCD-EFGH-JKLM';
    doc.getElementById('pairing-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => doc.getElementById('chat').hidden === false, 'chat view shown after pairing');
    await waitFor(() => doc.querySelectorAll('#recipient option').length === 2, 'recipients listed');

    // Hostile recipient text is inserted as text, never HTML.
    assert.equal(doc.querySelector('#client-xss'), null);
    assert.equal(dom.window.clientXss, undefined);

    // Send to one recipient: the stage reads accepted — not delivered.
    const body = doc.getElementById('compose-body');
    body.value = 'hello';
    body.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.length === 1, 'message posted');
    assert.equal(posted[0].to, 'codex');
    await waitFor(() => /accepted is not delivered/i.test(doc.getElementById('compose-status').textContent), 'send status shown');
    assert.match(doc.getElementById('compose-status').textContent, /accepted is not delivered/i);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CLIENT-UI-2: the client page addresses a group or the whole colony with a result per recipient', async () => {
  const posted = [];
  const { dom, doc, errors } = openClientDom((url, options) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/hub/api/mail/recipients') {
      return replyJson({
        source: 'available', actor: 'owner', colony: '@colony',
        recipients: [
          { id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null },
          { id: 'claude', name: 'claude', kind: 'peer', state: 'unknown', online: null },
          { id: 'worker-alpha', name: 'Alpha', kind: 'agent', state: 'working', online: true },
        ],
        unavailable_states: ['delivered', 'read', 'answered'],
      });
    }
    if (url.pathname === '/api/hub/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'read', 'answered'] });
    }
    if (url.pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      posted.push(payload);
      const recipients = Array.isArray(payload.to) ? payload.to : payload.to === '@colony' ? ['codex', 'claude', 'worker-alpha'] : [payload.to];
      return replyJson({
        source: 'available',
        receipt: { id: 'r1', command_id: payload.commandId, type: 'mail-fanout', outcome: { recipients: recipients.map((to) => ({ to, ok: true, stage: 'accepted' })), count: recipients.length } },
        results: recipients.map((to) => ({ to, ok: true, delivery: { stage: 'accepted', state: 'queued', provenance: 'mail-store' } })),
      });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.querySelectorAll('#group-list .group-item').length === 3, 'group choices listed');
    const boxes = [...doc.querySelectorAll('#group-list input[type=checkbox]')];
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const body = doc.getElementById('compose-body');
    body.value = 'group hello';
    body.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => doc.getElementById('fanout-results').hidden === false, 'fan-out results shown');
    const items = [...doc.querySelectorAll('#fanout-results li')];
    assert.equal(items.length, 2);
    const text = doc.getElementById('fanout-results').textContent;
    assert.match(text, /codex: accepted/);
    assert.match(text, /claude: accepted/);
    assert.match(text, /not delivered/);
    assert.deepEqual([...posted[0].to].sort(), ['claude', 'codex']);

    // Whole colony addresses the colony marker.
    doc.getElementById('group-colony').checked = true;
    doc.getElementById('group-colony').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    body.value = 'colony hello';
    body.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.length === 2, 'colony post');
    assert.equal(posted[1].to, '@colony');
    await waitFor(() => doc.querySelectorAll('#fanout-results li').length === 3, 'colony results per recipient');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CLIENT-UI-3: the client page reads durable threads and shows recorded delivery stages', async () => {
  const replies = [];
  const { dom, doc, errors } = openClientDom((url, options) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/hub/api/mail/recipients') {
      return replyJson({ source: 'available', actor: 'owner', colony: '@colony', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }], unavailable_states: [] });
    }
    if (url.pathname === '/api/hub/api/mail/threads') {
      return replyJson({
        source: 'available', actor: 'owner', complete: true, next: null, incomplete_reasons: [], dropped: 0, unavailable_states: [],
        threads: [{
          thread_id: 'thr-1', peer: 'codex', message_count: 2, latest_at: minutesAgo(8),
          latest_message: { id: 'm2', thread_id: 'thr-1', from: 'codex', to: 'owner', body: 'on it', created_at: minutesAgo(8), delivery: { stage: 'answered', state: 'answered', provenance: 'mesh-conversation', observed_at: minutesAgo(8) } },
        }],
      });
    }
    if (url.pathname === '/api/hub/api/mail/threads/thr-1') {
      return replyJson({
        source: 'available', actor: 'owner', thread_id: 'thr-1', complete: true, next: null, incomplete_reasons: [], dropped: 0, unavailable_states: [],
        messages: [
          { id: 'm1', thread_id: 'thr-1', from: 'owner', to: 'codex', body: 'stand-up?', created_at: minutesAgo(10), delivery: { stage: 'delivered', state: 'delivered', provenance: 'mesh-conversation', observed_at: minutesAgo(9) } },
          { id: 'm2', thread_id: 'thr-1', from: 'codex', to: 'owner', body: 'on it', created_at: minutesAgo(8), reply_to: 'm1', delivery: { stage: 'answered', state: 'answered', provenance: 'mesh-conversation', observed_at: minutesAgo(8) } },
        ],
      });
    }
    if (url.pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      replies.push(payload);
      return replyJson({ source: 'available', receipt: { id: 'r1', outcome: { to: 'codex', status: 'queued', stage: 'accepted' } } });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'thread listed');
    doc.querySelector('#threads .thread').click();
    await waitFor(() => doc.querySelectorAll('#messages .message').length === 2, 'thread history shown');
    const stages = [...doc.querySelectorAll('#messages .stage')].map((node) => node.dataset.stage);
    assert.deepEqual(stages, ['delivered', 'answered']);
    assert.equal(doc.getElementById('reply-form').hidden, false);

    const replyBody = doc.getElementById('reply-body');
    replyBody.value = 'thanks';
    replyBody.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('reply-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => replies.length === 1, 'reply posted');
    assert.equal(replies[0].to, 'codex');
    assert.equal(replies[0].threadId, 'thr-1');
    assert.ok(replies[0].replyTo, 'the reply names the message it answers');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CLIENT-UI-SCREENS: one screen at a time; the pairing screen is gone once paired and back after unpair', async () => {
  const { dom, doc, errors } = openClientDom((url) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/client/unpair') return replyJson({ source: 'available' });
    if (url.pathname === '/api/hub/api/mail/recipients') return replyJson({ recipients: [{ id: 'codex', name: 'codex' }] });
    if (url.pathname === '/api/hub/api/mail/threads') return replyJson({ threads: [{ thread_id: 'thr-1', peer: 'codex' }] });
    if (url.pathname === '/api/hub/api/mail/threads/thr-1') {
      return replyJson({ messages: [
        { id: 'm1', from: 'owner', to: 'codex', body: 'stand-up?', delivery: { stage: 'delivered' } },
        { id: 'm2', from: 'codex', to: 'owner', body: 'on it', delivery: { stage: 'answered' } },
      ] });
    }
    return replyJson({}, 404);
  });
  const view = () => doc.body.dataset.view;

  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 1, 'thread listed');
    assert.equal(view(), 'map');
    assert.equal(doc.getElementById('pairing').hidden, true);
    doc.querySelector('#tabs [data-tab="chats"]').click();

    doc.querySelector('#threads .thread').click();
    assert.equal(view(), 'thread');
    assert.equal(doc.getElementById('appbar-title').textContent, 'Codex');
    await waitFor(() => doc.querySelectorAll('#messages .message').length === 2, 'history shown');
    assert.deepEqual([...doc.querySelectorAll('#messages .message')].map((node) => node.classList.contains('out')), [true, false]);

    // The list is behind the menu; the system back button closes it.
    doc.getElementById('nav-menu').click();
    assert.equal(doc.body.dataset.sheet, 'drawer');
    dom.window.history.back();
    await waitFor(() => doc.body.dataset.sheet === '', 'list closed');
    assert.equal(view(), 'thread');

    // A screen opened from the list goes back to the conversation.
    doc.getElementById('nav-menu').click();
    doc.querySelector('#drawer [data-view="settings"]').click();
    assert.equal(view(), 'settings');
    assert.equal(doc.body.dataset.sheet, '');
    doc.getElementById('nav-back').click();
    await waitFor(() => view() === 'thread', 'back to the conversation');
    doc.getElementById('nav-menu').click();
    doc.querySelector('#drawer [data-view="settings"]').click();
    doc.getElementById('unpair').click();
    await waitFor(() => view() === 'pairing', 'pairing screen back');
    assert.equal(doc.getElementById('pairing').hidden, false);
    assert.equal(doc.getElementById('chat').hidden, true);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CLIENT-UI-LATE: a late reply for the last conversation never replaces the one on screen', async () => {
  const held = [];
  const sent = [];
  const room = (id) => ({ id, name: `Room ${id}`, members: ['codex'], unread: 0, messages: [] });
  const { dom, doc, errors } = openClientDom((url, options) => {
    if (url.pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (url.pathname === '/api/hub/api/mail/recipients') return replyJson({ recipients: [{ id: 'codex', name: 'codex' }] });
    if (url.pathname === '/api/hub/api/mail/threads') return replyJson({ threads: [{ thread_id: 'thr-a', peer: 'anna' }, { thread_id: 'thr-b', peer: 'bob' }] });
    if (url.pathname === '/api/hub/api/mail/threads/thr-a') {
      return new Promise((resolve) => held.push(() => resolve(replyJson({ messages: [{ id: 'm1', from: 'anna', to: 'owner', body: 'from anna' }] }))));
    }
    if (url.pathname === '/api/hub/api/mail/threads/thr-b') return replyJson({ messages: [{ id: 'm2', from: 'bob', to: 'owner', body: 'from bob' }] });
    if (url.pathname === '/api/hub/api/mail/rooms') return replyJson({ rooms: [room('a'), room('b')] });
    if (url.pathname === '/api/hub/api/mail/rooms/a') return new Promise((resolve) => held.push(() => resolve(replyJson({ room: room('a') }))));
    if (url.pathname === '/api/hub/api/mail/rooms/b') return replyJson({ room: room('b') });
    if (options.method === 'POST') {
      sent.push(url.pathname);
      return replyJson({});
    }
    return replyJson({}, 404);
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const submit = (id) => doc.getElementById(id).dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  try {
    await waitFor(() => doc.querySelectorAll('#threads .thread').length === 2 && doc.querySelectorAll('#rooms-list .thread').length === 2, 'lists shown');

    doc.querySelectorAll('#threads .thread')[0].click();
    doc.querySelectorAll('#threads .thread')[1].click();
    await waitFor(() => /from bob/.test(doc.getElementById('messages').textContent), 'second thread shown');
    held.shift()();
    await settle();
    assert.doesNotMatch(doc.getElementById('messages').textContent, /from anna/);

    doc.querySelectorAll('#rooms-list .thread')[0].click();
    doc.getElementById('room-send-body').value = 'draft for a';
    doc.querySelectorAll('#rooms-list .thread')[1].click();
    await waitFor(() => doc.getElementById('room-title').textContent === 'Room b', 'second room shown');
    held.shift()();
    await settle();
    assert.equal(doc.getElementById('room-title').textContent, 'Room b');
    assert.equal(doc.getElementById('room-send-body').value, '');
    sent.length = 0;
    doc.getElementById('room-send-body').value = 'hello';
    submit('room-send-form');
    await waitFor(() => sent.some((path) => path.endsWith('/messages')), 'message posted');
    assert.deepEqual(sent.filter((path) => path.endsWith('/messages')), ['/api/hub/api/mail/rooms/b/messages']);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CLIENT-UI-4: the Android shell transport carries requests over the injected port', async () => {
  const posted = [];
  let listener = null;
  const port = {
    postMessage(text) {
      const message = JSON.parse(text);
      posted.push(message);
      // The shell answers asynchronously with the same id.
      setTimeout(() => {
        if (message.path === '/api/hub/api/mail/messages') {
          listener({ data: JSON.stringify({ id: message.id, status: 200, body: { source: 'available', receipt: { outcome: { stage: 'accepted' } } } }) });
        } else if (message.path === '/api/client/status') {
          listener({ data: JSON.stringify({ id: message.id, status: 200, body: { paired: true, hub_url: 'http://127.0.0.1:47820', version: '0.1.0 (2027-01-01 19:00Z, abc1234)' } }) });
        } else {
          listener({ data: JSON.stringify({ id: message.id, status: 200, body: { source: 'available', threads: [], recipients: [] } }) });
        }
      }, 0);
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
    await waitFor(() => doc.getElementById('chat').hidden === false, 'chat view shown over the port');
    await waitFor(() => posted.some((m) => m.path.split('?')[0] === '/api/hub/api/mail/threads'), 'hub call over the port');
    const status = posted.find((m) => m.path === '/api/client/status');
    assert.ok(status, 'status asked over the port');
    assert.equal(status.method, 'GET');
    assert.equal(doc.getElementById('build').textContent, '0.1.0 (2027-01-01 19:00Z, abc1234)', 'the installed build is shown');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});
