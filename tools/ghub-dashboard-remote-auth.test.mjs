// Issue #74: authenticated remote access tests (config, tokenFile, session
// exchange, full-surface auth gate, JSDOM UI error handling, and headless Chrome).
// Run: node --test tools/ghub-dashboard-remote-auth.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  createDashboardServer,
  DashboardConfigError,
  readTokenFile,
} from './ghub-dashboard.mjs';
import { teardownChildTree } from './ghub-child-teardown.mjs';

const DASHBOARD_DIR = fileURLToPath(new URL('../dashboard/', import.meta.url));
const ENTRY = fileURLToPath(new URL('./ghub-dashboard.mjs', import.meta.url));

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghub-r74-${name}-`));
}

function writeSecretTokenFile(dir, name, content, mode = 0o600) {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  chmodSync(path, mode);
  return path;
}

async function startUnix(options) {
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

function sendUnix(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: 'hub.lan:47820', ...headers } },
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

async function withUnixServer(options, fn) {
  const running = await startUnix(options);
  try {
    return await fn(running);
  } finally {
    await running.close();
  }
}

async function freeLoopbackPort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function launchChrome(chromePath, profileDir) {
  const proc = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });

  let stderr = '';
  const debugPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools: ${stderr.slice(0, 400)}`)), 15_000);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)); });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });

  let wsUrl = null;
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (res.ok) {
      const targets = await res.json();
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(wsUrl, 'Failed to locate Chrome page DevTools target');
  return { proc, wsUrl };
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connection timed out')), 10_000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
      return;
    }
    const handlers = listeners.get(msg.method);
    if (handlers) {
      for (const handler of handlers) handler(msg.params);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(method, handler) {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(handler);
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page evaluation failed: ${result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }

  async function waitForExpr(expression, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await evaluate(expression);
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  return { ws, send, on, evaluate, waitForExpr };
}

// --- 1. Loopback default unchanged ----------------------------------------

test('REMOTE-AUTH-1: loopback default remains open without allowlist and refuses foreign hosts', async () => {
  await withUnixServer({}, async ({ socketPath }) => {
    const ok = await sendUnix(socketPath, '/api/works', { headers: { host: '127.0.0.1:47820' } });
    assert.equal(ok.status, 200);

    const foreign = await sendUnix(socketPath, '/api/works', { headers: { host: 'hub.lan:47820' } });
    assert.equal(foreign.status, 403);
    assert.equal(JSON.parse(foreign.body).reason, 'invalid-origin');
  });
});

// --- 2. readTokenFile & fail-closed configuration -------------------------

test('REMOTE-AUTH-2: readTokenFile enforces 0600 regular file without symlinks, empty content, or whitespace', () => {
  const dir = tmpdirFor('token');
  const secret = 'tok-0600-valid-secret-value';

  const valid = writeSecretTokenFile(dir, 'valid.tok', `${secret}\n`, 0o600);
  assert.equal(readTokenFile(valid), secret);

  const strict = writeSecretTokenFile(dir, 'strict.tok', secret, 0o400);
  assert.equal(readTokenFile(strict), secret);

  const groupReadable = writeSecretTokenFile(dir, 'group.tok', `${secret}\n`, 0o640);
  assert.throws(
    () => readTokenFile(groupReadable),
    (err) => err instanceof DashboardConfigError && /0600/.test(err.message) && !err.message.includes(secret),
  );

  const worldReadable = writeSecretTokenFile(dir, 'world.tok', `${secret}\n`, 0o644);
  assert.throws(
    () => readTokenFile(worldReadable),
    (err) => err instanceof DashboardConfigError && /0600/.test(err.message) && !err.message.includes(secret),
  );

  const link = join(dir, 'link.tok');
  symlinkSync(valid, link);
  assert.throws(
    () => readTokenFile(link),
    (err) => err instanceof DashboardConfigError && /symlink/.test(err.message) && !err.message.includes(secret),
  );

  assert.throws(
    () => readTokenFile(dir),
    (err) => err instanceof DashboardConfigError && /regular file/.test(err.message),
  );

  const empty = writeSecretTokenFile(dir, 'empty.tok', '\n', 0o600);
  assert.throws(
    () => readTokenFile(empty),
    (err) => err instanceof DashboardConfigError && /empty/.test(err.message),
  );

  const wsSecret = 'secret with space';
  const withWs = writeSecretTokenFile(dir, 'ws.tok', `${wsSecret}\n`, 0o600);
  assert.throws(
    () => readTokenFile(withWs),
    (err) => err instanceof DashboardConfigError && /whitespace/.test(err.message) && !err.message.includes(wsSecret),
  );
});

test('REMOTE-AUTH-3: remote allowlist and bindHost fail closed on invalid entries or missing token', () => {
  // Missing token with remote allowlist
  assert.throws(
    () => createDashboardServer({ allowedHosts: ['hub.lan:47820'] }),
    DashboardConfigError,
  );
  // Non-loopback bind without allowedHosts
  assert.throws(
    () => createDashboardServer({ bindHost: '0.0.0.0', sessionToken: 'valid-token' }),
    DashboardConfigError,
  );
  // Reject wildcards, schemes, paths, whitespace
  for (const badHost of ['*.lan', '*', 'http://hub.lan', 'hub.lan/path', ' hub.lan', 'hub.lan ', 'hub .lan', 'hub.lan:0', 'hub.lan:99999']) {
    assert.throws(
      () => createDashboardServer({ allowedHosts: [badHost], sessionToken: 'valid-token' }),
      (err) => err instanceof DashboardConfigError && !err.message.includes(badHost),
      `expected rejection for allowedHosts entry ${JSON.stringify(badHost)}`,
    );
  }
  for (const badOrigin of ['https://*.lan', 'hub.lan', 'ftp://hub.lan', 'https://hub.lan/', 'https://hub.lan/foo', ' https://hub.lan']) {
    assert.throws(
      () => createDashboardServer({ allowedOrigins: [badOrigin], sessionToken: 'valid-token' }),
      (err) => err instanceof DashboardConfigError && !err.message.includes(badOrigin),
      `expected rejection for allowedOrigins entry ${JSON.stringify(badOrigin)}`,
    );
  }
  assert.throws(
    () => createDashboardServer({ bindHost: '0.0.0.0/24', allowedHosts: ['hub.lan'], sessionToken: 'valid-token' }),
    DashboardConfigError,
  );
  assert.throws(
    () => createDashboardServer({ sessionTtlSeconds: 0, allowedHosts: ['hub.lan'], sessionToken: 'valid-token' }),
    DashboardConfigError,
  );
  assert.throws(
    () => createDashboardServer({ secureCookies: 'yes', allowedHosts: ['hub.lan'], sessionToken: 'valid-token' }),
    DashboardConfigError,
  );
});

test('REMOTE-AUTH-3b: allowedHosts entries carry an optional port that reaches port validation', async () => {
  const token = 'valid-token';

  // A host with an explicit port is an accepted allowlist entry, so the exact
  // `Host: hub.lan:47820` header from the README unlocks the dashboard.
  await withUnixServer({
    allowedHosts: ['hub.lan:47820'],
    allowedOrigins: ['https://hub.lan:47820'],
    sessionToken: token,
  }, async ({ socketPath }) => {
    const allowed = await sendUnix(socketPath, '/api/works', {
      headers: { host: 'hub.lan:47820', authorization: `Bearer ${token}` },
    });
    assert.equal(allowed.status, 200);

    // The allowlist compares the full `host:port` text, so a different port is
    // not silently accepted.
    const otherPort = await sendUnix(socketPath, '/api/works', {
      headers: { host: 'hub.lan:47821', authorization: `Bearer ${token}` },
    });
    assert.equal(otherPort.status, 403);
  });

  // Ports outside 1-65535 are rejected, which means the capture group reached
  // validatePortText rather than being silently ignored.
  for (const badPort of ['hub.lan:65536', 'hub.lan:00080', 'hub.lan:']) {
    assert.throws(
      () => createDashboardServer({ allowedHosts: [badPort], sessionToken: token }),
      (err) => err instanceof DashboardConfigError && !err.message.includes(badPort),
      `expected rejection for allowedHosts entry ${JSON.stringify(badPort)}`,
    );
  }
});

// --- 3. Credential precedence ---------------------------------------------

test('REMOTE-AUTH-4: credential precedence is options.sessionToken > tokenFile > GHUB_DASHBOARD_TOKEN', async () => {
  const dir = tmpdirFor('prec');
  const fileToken = 'token-from-0600-file';
  const envToken = 'token-from-env-var';
  const optToken = 'token-from-options';
  const tokenFile = writeSecretTokenFile(dir, 't.tok', `${fileToken}\n`, 0o600);

  const prevEnv = process.env.GHUB_DASHBOARD_TOKEN;
  process.env.GHUB_DASHBOARD_TOKEN = envToken;
  try {
    // 1. options.sessionToken beats tokenFile and env
    await withUnixServer({
      allowedHosts: ['hub.lan:47820'],
      allowedOrigins: ['https://hub.lan:47820'],
      sessionToken: optToken,
      tokenFile,
    }, async ({ socketPath }) => {
      const ok = await sendUnix(socketPath, '/api/works', { headers: { authorization: `Bearer ${optToken}` } });
      assert.equal(ok.status, 200);
      const wrong = await sendUnix(socketPath, '/api/works', { headers: { authorization: `Bearer ${fileToken}` } });
      assert.equal(wrong.status, 401);
    });

    // 2. tokenFile beats GHUB_DASHBOARD_TOKEN
    await withUnixServer({
      allowedHosts: ['hub.lan:47820'],
      allowedOrigins: ['https://hub.lan:47820'],
      tokenFile,
    }, async ({ socketPath }) => {
      const ok = await sendUnix(socketPath, '/api/works', { headers: { authorization: `Bearer ${fileToken}` } });
      assert.equal(ok.status, 200);
      const wrong = await sendUnix(socketPath, '/api/works', { headers: { authorization: `Bearer ${envToken}` } });
      assert.equal(wrong.status, 401);
    });

    // 3. GHUB_DASHBOARD_TOKEN used when neither options.sessionToken nor tokenFile is set
    await withUnixServer({
      allowedHosts: ['hub.lan:47820'],
      allowedOrigins: ['https://hub.lan:47820'],
    }, async ({ socketPath }) => {
      const ok = await sendUnix(socketPath, '/api/works', { headers: { authorization: `Bearer ${envToken}` } });
      assert.equal(ok.status, 200);
    });
  } finally {
    if (prevEnv === undefined) delete process.env.GHUB_DASHBOARD_TOKEN;
    else process.env.GHUB_DASHBOARD_TOKEN = prevEnv;
  }
});

// --- 4. Full-surface auth gate, distinct statuses, no secret leakage ------

test('REMOTE-AUTH-5: full-surface gate, distinct 401/400/410/403 statuses, cookie flags, and no token leakage', async () => {
  const dir = tmpdirFor('gate');
  const secret = 'never-leak-this-secret-token-74';
  const tokenFile = writeSecretTokenFile(dir, 'secret.tok', `${secret}\n`, 0o600);
  let nowMs = 1_750_000_000_000;

  await withUnixServer({
    allowedHosts: ['hub.lan:47820'],
    allowedOrigins: ['https://hub.lan:47820'],
    tokenFile,
    sessionTtlSeconds: 120,
    secureCookies: true,
    now: () => new Date(nowMs),
  }, async ({ socketPath }) => {
    // Public auth assets are served with strict CSP without authentication
    for (const [path, ct] of [
      ['/auth', /^text\/html/], ['/auth.js', /^text\/javascript/], ['/auth.css', /^text\/css/],
      ['/favicon.svg', /^image\/svg\+xml/], ['/favicon.ico', /^image\/x-icon/],
    ]) {
      const res = await sendUnix(socketPath, path);
      assert.equal(res.status, 200, `expected 200 for ${path}`);
      assert.match(res.headers['content-type'], ct);
      assert.match(res.headers['content-security-policy'], /form-action 'none'/);
      assert.match(res.headers['content-security-policy'], /script-src 'self'/);
      assert.equal(res.body.includes(secret), false);
      if (path === '/auth') assert.match(res.body, /<link rel="icon"[^>]*href="\/favicon\.svg"/);
    }

    // Wrong Host / wrong Origin -> 403 invalid-origin
    const badHost = await sendUnix(socketPath, '/api/works', { headers: { host: 'other.lan:47820' } });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).reason, 'invalid-origin');

    const badOrigin = await sendUnix(socketPath, '/api/works', { headers: { origin: 'http://hub.lan:47820' } });
    assert.equal(badOrigin.status, 403);
    assert.equal(JSON.parse(badOrigin.body).reason, 'invalid-origin');

    // Every non-auth route refuses unauthenticated remote requests with 401 missing-session
    for (const path of [
      '/', '/index.html', '/app.js', '/styles.css',
      '/api/works', '/api/events', '/api/queue', '/api/sessions',
      '/api/work-overview', '/api/github/repos', '/api/assignments',
      '/api/transport/capabilities', '/does-not-exist',
    ]) {
      const res = await sendUnix(socketPath, path);
      assert.equal(res.status, 401, `expected 401 on ${path}, got ${res.status}`);
      assert.equal(JSON.parse(res.body).reason, 'missing-session', `expected missing-session on ${path}`);
      assert.equal(res.body.includes(secret), false);
    }

    // POST /api/session requires exact Origin
    const noOriginLogin = await sendUnix(socketPath, '/api/session', {
      method: 'POST',
      body: JSON.stringify({ token: secret }),
    });
    assert.equal(noOriginLogin.status, 403);
    assert.equal(JSON.parse(noOriginLogin.body).reason, 'invalid-origin');

    // Wrong credentials -> 401 invalid-credentials
    const badCreds = await sendUnix(socketPath, '/api/session', {
      method: 'POST',
      headers: { origin: 'https://hub.lan:47820' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    assert.equal(badCreds.status, 401);
    assert.equal(JSON.parse(badCreds.body).reason, 'invalid-credentials');
    assert.equal(badCreds.body.includes(secret), false);

    // Bearer tokens of unequal lengths must return 401 invalid-credentials
    // rather than an unhandled 500 from crypto.timingSafeEqual.
    const mismatchedTokens = [
      'x',
      secret.slice(0, -1),
      `${secret}x`,
      't'.repeat(4000),
    ];
    for (const candidate of mismatchedTokens) {
      const worksRes = await sendUnix(socketPath, '/api/works', {
        headers: { authorization: `Bearer ${candidate}` },
      });
      assert.equal(worksRes.status, 401, `expected 401 on /api/works for length ${candidate.length}, got ${worksRes.status}`);
      assert.equal(JSON.parse(worksRes.body).reason, 'invalid-credentials');
      assert.equal(worksRes.body.includes(secret), false);

      const sessionRes = await sendUnix(socketPath, '/api/session', {
        method: 'POST',
        headers: { origin: 'https://hub.lan:47820' },
        body: JSON.stringify({ token: candidate }),
      });
      assert.equal(sessionRes.status, 401, `expected 401 on /api/session for length ${candidate.length}, got ${sessionRes.status}`);
      assert.equal(JSON.parse(sessionRes.body).reason, 'invalid-credentials');
      assert.equal(sessionRes.body.includes(secret), false);
    }

    // Valid exchange -> 200 + HttpOnly; SameSite=Strict; Path=/; Max-Age=120; Secure
    const login = await sendUnix(socketPath, '/api/session', {
      method: 'POST',
      headers: { origin: 'https://hub.lan:47820' },
      body: JSON.stringify({ token: secret }),
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.includes(secret), false);
    const setCookie = login.headers['set-cookie'][0];
    assert.match(setCookie, /^ghub_session=[^;]+;/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=120/);
    assert.match(setCookie, /Secure/);
    assert.equal(setCookie.includes(secret), false);
    const cookie = setCookie.split(';')[0];

    // Valid cookie unlocks dashboard assets, /api/works, /api/sessions, and GET /api/session
    for (const path of ['/', '/api/works', '/api/sessions', '/api/session']) {
      const res = await sendUnix(socketPath, path, { headers: { cookie } });
      assert.equal(res.status, 200, `expected 200 with valid cookie on ${path}`);
      assert.equal(res.body.includes(secret), false);
    }

    // Tampered cookie -> 400 tampered-session
    const tamperedCookie = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
    const tampered = await sendUnix(socketPath, '/api/works', { headers: { cookie: tamperedCookie } });
    assert.equal(tampered.status, 400);
    assert.equal(JSON.parse(tampered.body).reason, 'tampered-session');

    // Malformed cookies whose signature part differs in length from the
    // expected HMAC must be refused with 400, not turn into an unhandled 500
    // from crypto.timingSafeEqual's ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH.
    const malformedCookies = [
      'ghub_session=aaaaaaaaaaaaaaaa.1750000000.tooshort',
      `ghub_session=aaaaaaaaaaaaaaaa.1750000000.${'A'.repeat(44)}`,
      `ghub_session=aaaaaaaaaaaaaaaa.1750000000.${'A'.repeat(42)}`,
      'ghub_session=aaaaaaaaaaaaaaaa.1750000000.',
      'ghub_session=aaaaaaaaaaaaaaaa.1750000000',
      `ghub_session=${'a'.repeat(16)}.1750000000.${'A'.repeat(4000)}`,
    ];
    for (const malformedCookie of malformedCookies) {
      const res = await sendUnix(socketPath, '/api/works', { headers: { cookie: malformedCookie } });
      assert.equal(res.status, 400, `expected 400 for ${malformedCookie.slice(0, 60)}, got ${res.status}`);
      assert.equal(JSON.parse(res.body).reason, 'tampered-session');
    }

    // A malformed cookie is refused on the status route too, which uses the
    // same verifier outside the full-surface gate.
    const malformedStatus = await sendUnix(socketPath, '/api/session', {
      headers: { cookie: 'ghub_session=aaaaaaaaaaaaaaaa.1750000000.tooshort' },
    });
    assert.equal(malformedStatus.status, 400);
    assert.equal(JSON.parse(malformedStatus.body).reason, 'tampered-session');

    // Logout requires Origin
    const noOriginLogout = await sendUnix(socketPath, '/api/session/logout', {
      method: 'POST',
      headers: { cookie },
    });
    assert.equal(noOriginLogout.status, 403);
    assert.equal(JSON.parse(noOriginLogout.body).reason, 'invalid-origin');

    // Logout revokes sid and clears cookie -> replaying stale cookie returns 410 replayed-session
    const logout = await sendUnix(socketPath, '/api/session/logout', {
      method: 'POST',
      headers: { origin: 'https://hub.lan:47820', cookie },
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);

    const replayed = await sendUnix(socketPath, '/api/works', { headers: { cookie } });
    assert.equal(replayed.status, 410);
    assert.equal(JSON.parse(replayed.body).reason, 'replayed-session');

    const replayedStatus = await sendUnix(socketPath, '/api/session', { headers: { cookie } });
    assert.equal(replayedStatus.status, 410);
    assert.equal(JSON.parse(replayedStatus.body).reason, 'replayed-session');

    // Fresh login + clock advance -> 401 session-expired
    const login2 = await sendUnix(socketPath, '/api/session', {
      method: 'POST',
      headers: { origin: 'https://hub.lan:47820' },
      body: JSON.stringify({ token: secret }),
    });
    const cookie2 = login2.headers['set-cookie'][0].split(';')[0];
    nowMs += 121_000;
    const expired = await sendUnix(socketPath, '/api/works', { headers: { cookie: cookie2 } });
    assert.equal(expired.status, 401);
    assert.equal(JSON.parse(expired.body).reason, 'session-expired');
  });
});

// --- 5. CLI startup fail-closed without leaking secret --------------------

test('REMOTE-AUTH-6: CLI fails closed without echoing token or invalid config value to stderr', async () => {
  const dir = tmpdirFor('cli');
  const secret = 'cli-secret-must-not-appear-in-stderr';
  const badTokenFile = writeSecretTokenFile(dir, 'open.tok', `${secret}\n`, 0o644);
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GHUB_DASHBOARD_PORT: '0',
      GHUB_DASHBOARD_ALLOWED_HOSTS: 'hub.lan:47820',
      GHUB_DASHBOARD_TOKEN_FILE: badTokenFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += String(c); });
  child.stderr.on('data', (c) => { stderr += String(c); });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /0600/);
  assert.equal(stderr.includes(secret), false);
});

// --- 6. JSDOM UI auth-banner & logout handling ----------------------------

test('REMOTE-AUTH-7: JSDOM dashboard shows honest #auth-banner on 400/401/403/410 without boot /api/session fetch', async () => {
  const html = readFileSync(join(DASHBOARD_DIR, 'index.html'), 'utf8');
  const script = readFileSync(join(DASHBOARD_DIR, 'app.js'), 'utf8');

  async function mountWithFetch(fetchImpl) {
    const dom = new JSDOM(html, { url: 'http://hub.lan:47820/', runScripts: 'outside-only' });
    dom.window.fetch = fetchImpl;
    dom.window.eval(script);
    await new Promise((resolve) => setTimeout(resolve, 30));
    return dom;
  }

  // Case A: Authenticated boot (/api/sessions returns 200) -> #session-logout shown, no /api/session fetch on boot
  const bootPaths = [];
  const domOk = await mountWithFetch(async (url) => {
    const pathname = new URL(String(url)).pathname;
    bootPaths.push(pathname);
    if (pathname === '/api/sessions') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ source: 'available', complete: true, incomplete_reasons: [], sessions: [], unsupported: [] }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ source: 'unavailable', events: [], works: [], categories: [], repositories: [] }),
    };
  });
  try {
    assert.equal(bootPaths.includes('/api/session'), false, 'must not unconditionally fetch /api/session on boot');
    assert.equal(domOk.window.document.getElementById('session-logout').hidden, false);
    assert.equal(domOk.window.document.getElementById('auth-banner').hidden, true);
  } finally {
    domOk.window.close();
  }

  // Case B: Distinct session errors (401 expired, 400 tampered, 410 replayed, 403 invalid-origin)
  for (const [status, reason, expectedText] of [
    [401, 'session-expired', /expired/i],
    [400, 'tampered-session', /invalid/i],
    [410, 'replayed-session', /signed out|reused/i],
    [403, 'invalid-origin', /origin|host/i],
  ]) {
    const domErr = await mountWithFetch(async () => ({
      ok: false,
      status,
      json: async () => ({ error: 'Auth failed', reason }),
    }));
    try {
      const banner = domErr.window.document.getElementById('auth-banner');
      const text = domErr.window.document.getElementById('auth-banner-text').textContent;
      assert.equal(banner.hidden, false, `expected #auth-banner visible for ${status} ${reason}`);
      assert.match(text, expectedText);
      assert.equal(domErr.window.document.getElementById('session-logout').hidden, true);
    } finally {
      domErr.window.close();
    }
  }

  // Case C: Recovery — initial 401 session-expired shows #auth-banner,
  // subsequent 200 response hides #auth-banner and clears dataset.reason
  let recovered = false;
  let recoveryRequests = 0;
  const domRecover = await mountWithFetch(async () => {
    if (!recovered) {
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: 'Unauthorized', reason: 'session-expired' }),
      };
    }
    recoveryRequests += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ source: 'available', repositories: [], events: [], works: [], categories: [] }),
    };
  });
  try {
    const banner = domRecover.window.document.getElementById('auth-banner');
    assert.equal(banner.hidden, false, 'expected #auth-banner visible after initial 401');
    assert.equal(banner.dataset.reason, 'session-expired');

    recovered = true;
    domRecover.window.document.getElementById('overview-milestone-refresh').click();
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(recoveryRequests > 0, 'expected a subsequent dashboard fetch after recovery');
    assert.equal(banner.hidden, true, 'expected #auth-banner hidden after subsequent 200 response');
    assert.equal(banner.dataset.reason, undefined, 'expected dataset.reason cleared on recovery');
  } finally {
    domRecover.window.close();
  }
});

// --- 7. Headless Chrome CDP browser walkthrough ---------------------------

test('REMOTE-AUTH-8: headless Chrome walkthrough: gate -> /auth sign-in -> HttpOnly cookie -> dashboard -> sign-out', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome/Chromium binary not found (set CHROME_PATH to run real browser check)');
    return;
  }

  const dir = tmpdirFor('chrome');
  const secret = 'chrome-walkthrough-secret-74';
  const tokenFile = writeSecretTokenFile(dir, 'chrome.tok', `${secret}\n`, 0o600);
  const port = await freeLoopbackPort();
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;

  const server = createDashboardServer({
    allowedHosts: [host],
    allowedOrigins: [origin],
    tokenFile,
    eventsDir: dir,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const profileDir = tmpdirFor('chrome-profile');
  let chrome = null;
  let cdp = null;
  try {
    chrome = await launchChrome(chromePath, profileDir);
    cdp = await connectCdp(chrome.wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    const pageErrors = [];
    const cspErrors = [];
    cdp.on('Runtime.exceptionThrown', (params) => {
      pageErrors.push(params.exceptionDetails?.text || 'exception');
    });
    cdp.on('Log.entryAdded', (params) => {
      const text = params.entry?.text || '';
      if (/Content Security Policy/i.test(text)) cspErrors.push(text);
    });

    // 1. Unauthenticated GET / is refused (401 JSON, not dashboard HTML)
    await cdp.send('Page.navigate', { url: `${origin}/` });
    await cdp.waitForExpr(
      `document.body && document.body.innerText.includes('missing-session')`,
      'unauthenticated 401 JSON on /',
    );

    // 2. Navigate to /auth and verify strict-CSP page renders
    await cdp.send('Page.navigate', { url: `${origin}/auth` });
    // The page script is `defer`: it runs before the load event. Wait for
    // `complete` so the submit handler is bound; a click that lands earlier is a
    // native form submit that reloads the page and never shows the status.
    await cdp.waitForExpr(
      `Boolean(document.getElementById('auth-token') && document.getElementById('auth-submit')) && document.readyState === 'complete'`,
      '/auth form ready',
    );

    // 3. Submit wrong token -> honest rejection, input cleared, secret not leaked
    await cdp.evaluate(`(() => {
      document.getElementById('auth-token').value = 'wrong-token-value';
      document.getElementById('auth-submit').click();
    })()`);
    await cdp.waitForExpr(
      `/rejected/i.test(document.getElementById('auth-status').textContent)`,
      'invalid-credentials status message',
    );
    const clearedAfterFail = await cdp.evaluate(`document.getElementById('auth-token').value`);
    assert.equal(clearedAfterFail, '');

    // 4. Submit valid token -> exchanges for HttpOnly cookie -> redirects to /
    await cdp.evaluate(`(() => {
      document.getElementById('auth-token').value = ${JSON.stringify(secret)};
      document.getElementById('auth-submit').click();
    })()`);
    await cdp.waitForExpr(
      `location.pathname === '/' && Boolean(document.getElementById('floorTitle'))`,
      'redirect to authenticated dashboard /',
    );

    // HttpOnly check: document.cookie must not expose ghub_session or secret
    const docCookie = await cdp.evaluate(`document.cookie`);
    assert.equal(docCookie.includes('ghub_session'), false, 'session cookie must be HttpOnly');
    assert.equal(docCookie.includes(secret), false);
    assert.equal((await cdp.evaluate(`location.href`)).includes(secret), false);

    // #session-logout becomes visible once /api/sessions succeeds with the HttpOnly cookie
    await cdp.waitForExpr(
      `document.getElementById('session-logout') && document.getElementById('session-logout').hidden === false`,
      '#session-logout visible on authenticated dashboard',
    );
    assert.equal(await cdp.evaluate(`document.getElementById('auth-banner').hidden`), true);

    // 5. Click #session-logout -> revokes session -> navigates to /auth
    await cdp.evaluate(`document.getElementById('session-logout').click()`);
    await cdp.waitForExpr(
      `location.pathname === '/auth' && Boolean(document.getElementById('auth-form'))`,
      'redirect to /auth after logout',
    );

    // 6. Navigating back to / is refused again (401 missing-session)
    await cdp.send('Page.navigate', { url: `${origin}/` });
    await cdp.waitForExpr(
      `document.body && document.body.innerText.includes('missing-session')`,
      'post-logout 401 on /',
    );

    assert.deepEqual(cspErrors, [], `unexpected CSP violations: ${cspErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `unexpected page exceptions: ${pageErrors.join('; ')}`);
  } finally {
    if (cdp?.ws) {
      try { cdp.ws.close(); } catch { /* ignore */ }
    }
    if (chrome?.proc) {
      await teardownChildTree({ proc: chrome.proc, dir: profileDir });
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
