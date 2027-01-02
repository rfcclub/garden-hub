// ghub-desktop - the desktop client host for colony chat (#236).
//
// The desktop app runs on Windows and macOS from the same source: a small
// loopback HTTP server that serves the client page and forwards its API calls
// to the hub through ghub-client.mjs. The device token lives in the operating
// system's secure storage (ghub-secure-store.mjs: Keychain on macOS, DPAPI on
// Windows, libsecret on Linux) and never reaches the page.
//
// The window is a plain WebView pointed at this host's own loopback URL, so no
// Electron or Tauri runtime is required to use it: `--window` opens the
// system's browser-app window on macOS, or an installed Chromium/Edge in app
// mode on Windows and Linux. Without a window flag it serves only, which is
// what the tests drive.
//
// Run:
//   node tools/ghub-desktop.mjs --hub http://127.0.0.1:47820 [--port 47830]
//
// Pairing: the client page shows a code field and a QR-scan result; the device
// exchanges the single-use code for its own token, kept in secure storage.

import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { homedir, platform as osPlatform } from 'node:os';

import { classifyPath, createClientBridge, ClientBridgeError, isGithubIssueUrl, MAX_ATTACHMENT_BYTES } from './ghub-client.mjs';
import { shellRequestAllowed } from './ghub-client-rules.ts';
import { createSecureStore } from './ghub-secure-store.mjs';
import { createNotifier, createNotifyStore } from './ghub-notify-poll.mjs';
import { createWindowsPoster, parseOpenLink } from './ghub-notify-windows.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLIENT_DIR = join(ROOT, 'clients', 'shared');

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/map.js', ['map.js', 'text/javascript; charset=utf-8']],
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['/client.css', ['client.css', 'text/css; charset=utf-8']],
]);

// The desktop page talks only to this shell's loopback origin. A frame from
// another origin cannot drive it, and no cross-site form post can reach it.
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const MAX_BODY_BYTES = 64 * 1024;

function send(res, status, contentType, body, extra = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': contentType, ...extra });
  res.end(body);
}

function json(res, status, value, extra = {}) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extra);
}

// A file is the one body that may exceed the 64 KiB JSON cap, and only on the
// attachment upload route (#364).
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function readBytes(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ClientBridgeError('Request body too large', 'body-too-large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => reject(new ClientBridgeError('Request failed', 'invalid-body', 400)));
  });
}

async function readBody(req) {
  return (await readBytes(req, MAX_BODY_BYTES)).toString('utf8');
}

function sendBytes(res, status, contentType, bytes) {
  // Only an image type the page can show inline keeps its type; everything else
  // is an opaque download, never something the window could render or run.
  const inline = INLINE_IMAGE_TYPES.has(String(contentType).split(';')[0].trim().toLowerCase());
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': inline ? String(contentType).split(';')[0].trim().toLowerCase() : 'application/octet-stream',
    'Content-Disposition': inline ? 'inline' : 'attachment',
    'Content-Length': String(bytes.length),
  });
  res.end(bytes);
}

function isShellOrigin(origin, expectedOrigin) {
  if (typeof origin !== 'string') return false;
  return origin === expectedOrigin;
}

// The page marks every shell call with this header. A same-origin GET omits
// Origin, so the header is what separates the shell's own page from a
// cross-site no-cors GET; a cross-site page cannot add it without a CORS
// preflight, and this host never answers one.
const CLIENT_HEADER = 'x-ghub-client';

/**
 * The desktop client host: serves the client page on loopback and forwards its
 * `/api/hub/*` calls to the hub through the paired-device bridge.
 *
 * options:
 *   hubUrl   the hub base URL
 *   port     0 picks a free loopback port (tests use 0)
 *   host     bind host, default 127.0.0.1 (loopback only)
 *   store    secure storage adapter (tests inject a fake)
 *   fetchImpl fetch implementation (tests substitute it)
 *   saveHub   called with the hub address after the page changed it, so the
 *             next start (and the background notifier) keeps it
 *   notifier  message notifier, or a function of the bridge that makes one (#353); without one the notification routes
 *             answer 404 and the page hides its Notifications panel
 */
export function createDesktopHost({
  hubUrl = 'http://127.0.0.1:47820',
  port = 47830,
  host = '127.0.0.1',
  socketPath = null,
  store = createSecureStore(),
  fetchImpl = globalThis.fetch,
  openExternal = (target) => openInBrowser(target),
  notifier = null,
  saveHub = null,
} = {}) {
  const bridge = createClientBridge({ hubUrl, store, fetchImpl });
  // A notifier may be given as a function of the bridge it will poll through.
  const notify = typeof notifier === 'function' ? notifier(bridge) : notifier;
  // The origin this host actually listens on. A Host header is chosen by the
  // client, so comparing an Origin against it proves nothing; the authority
  // comes from the bound address instead. Until the server is listening, the
  // configured host and port are the authority.
  let authority = `${host}:${port}`;

  const server = createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${host}`);
    } catch {
      json(res, 400, { error: 'Bad request' });
      return;
    }
    const hostHeader = req.headers.host;
    const origin = req.headers.origin;
    const expectedOrigin = `http://${authority}`;

    // Every shell API call comes from the shell's own page: the Host names the
    // address this host listens on (a rebinding host does not), an Origin when
    // present is exactly that origin (a cross-site GET or POST carries one),
    // and a request without Origin carries the page's own client header.
    if (url.pathname.startsWith('/api/')) {
      const originPresent = origin !== undefined ? 1 : 0;
      const originMatches = originPresent === 1 && isShellOrigin(origin, expectedOrigin) ? 1 : 0;
      const clientHeader = req.headers[CLIENT_HEADER] !== undefined ? 1 : 0;
      const hostMatches = typeof hostHeader === 'string'
        && hostHeader.toLowerCase() === authority.toLowerCase() ? 1 : 0;
      const safeMethod = req.method === 'GET' || req.method === 'HEAD' ? 1 : 0;
      if (shellRequestAllowed(originPresent, originMatches, clientHeader, hostMatches, safeMethod) !== 1) {
        // A foreign Origin and a write with no Origin are both refused as
        // invalid-origin; a rebinding Host is invalid-host; a cross-site read
        // (no Origin, no client header) is invalid-request.
        const reason = (originPresent === 1 && originMatches !== 1) || (originPresent === 0 && safeMethod !== 1)
          ? 'invalid-origin'
          : hostMatches !== 1
            ? 'invalid-host'
            : 'invalid-request';
        return json(res, 403, { error: 'Forbidden', reason });
      }
    }

    if (url.pathname === '/api/client/status') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return json(res, 200, { source: 'available', paired: bridge.paired(), hub_url: bridge.hubUrl });
    }

    // POST /api/client/hub { hub_url, preview? }: set the hub address. With
    // `preview` the address is only validated and normalised, so the page can
    // show it to the user and ask before anything is sent to it.
    if (url.pathname === '/api/client/hub') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      let input;
      try {
        const text = await readBody(req);
        input = text.trim() === '' ? {} : JSON.parse(text);
      } catch (error) {
        return json(res, error instanceof ClientBridgeError ? error.status : 400, {
          error: error instanceof ClientBridgeError ? error.message : 'Invalid request body',
          reason: error instanceof ClientBridgeError ? error.reason : 'invalid-body',
        });
      }
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      try {
        const result = bridge.setHubUrl(input.hub_url, { apply: input.preview !== true });
        if (input.preview !== true && saveHub !== null) {
          try { saveHub(result.hubUrl); } catch { /* the address still applies for this run */ }
        }
        return json(res, 200, {
          source: 'available',
          hub_url: result.hubUrl,
          changed: result.changed,
          paired: result.paired,
          preview: input.preview === true,
        });
      } catch (error) {
        if (error instanceof ClientBridgeError) {
          return json(res, error.status, { error: error.message, reason: error.reason });
        }
        return json(res, 500, { error: 'Client request failed' });
      }
    }

    // Message notifications (#353): the setting, and the conversation a
    // clicked notification named, handed to the page once.
    if (notify !== null && url.pathname === '/api/client/notify') {
      if (req.method === 'GET') return json(res, 200, notify.view());
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
      let input;
      try {
        const text = await readBody(req);
        input = text.trim() === '' ? {} : JSON.parse(text);
      } catch {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      return json(res, 200, notify.change(input));
    }
    if (notify !== null && url.pathname === '/api/client/pending-thread') {
      if (req.method === 'GET') return json(res, 200, notify.takePending());
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
      let input;
      try {
        input = JSON.parse(await readBody(req));
      } catch {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      notify.setPending(input);
      return json(res, 200, { source: 'available' });
    }

    if (url.pathname === '/api/client/unpair') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      bridge.forget();
      return json(res, 200, { source: 'available', paired: false });
    }

    // Open a GitHub issue link in the system browser, never inside the shell's
    // own window (#265). Only an issue link on github.com is opened.
    if (url.pathname === '/api/client/open') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      let target = null;
      try {
        target = JSON.parse(await readBody(req))?.url;
      } catch {
        return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
      }
      if (!isGithubIssueUrl(target)) return json(res, 400, { error: 'Only GitHub issue links open', reason: 'invalid-link' });
      const opened = await openExternal(target);
      return json(res, opened ? 200 : 502, { source: 'available', opened: opened === true });
    }

    // The page's hub calls: /api/hub/<hub path>. The bridge decides what may
    // be forwarded and attaches the bearer token on the shell side. The raw
    // request target is what the bridge judges, so a path that only becomes
    // another route once resolved is refused rather than silently normalised.
    const rawTarget = typeof req.url === 'string' ? req.url : '';
    if (rawTarget.startsWith('/api/hub/')) {
      const hubPath = rawTarget.slice('/api/hub'.length);
      const method = String(req.method ?? 'GET').toUpperCase();
      let body;
      const kind = classifyPath(method, hubPath);
      if (kind === 6) {
        // The file's bytes, unchanged, up to the attachment limit.
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
          return json(res, 413, { error: 'Attachment is too large', reason: 'attachment-too-large' });
        }
        try {
          body = await readBytes(req, MAX_ATTACHMENT_BYTES);
        } catch (error) {
          const tooLarge = error instanceof ClientBridgeError && error.status === 413;
          return json(res, tooLarge ? 413 : 400, tooLarge
            ? { error: 'Attachment is too large', reason: 'attachment-too-large' }
            : { error: 'Invalid request', reason: 'invalid-body' });
        }
      } else if (method === 'POST') {
        let text;
        try {
          text = await readBody(req);
        } catch (error) {
          return json(res, error instanceof ClientBridgeError ? error.status : 400, {
            error: error instanceof ClientBridgeError ? error.message : 'Invalid request',
            ...(error instanceof ClientBridgeError ? { reason: error.reason } : {}),
          });
        }
        if (text.trim() !== '') {
          try {
            body = JSON.parse(text);
          } catch {
            return json(res, 400, { error: 'Invalid request body', reason: 'invalid-body' });
          }
        }
      }
      try {
        const result = await bridge.request({ method, path: hubPath, body });
        if (result.bytes) return sendBytes(res, result.status, result.contentType ?? '', result.bytes);
        return json(res, result.status, result.body ?? { error: 'No response' });
      } catch (error) {
        if (error instanceof ClientBridgeError) {
          return json(res, error.status, { error: error.message, reason: error.reason });
        }
        return json(res, 500, { error: 'Client request failed' });
      }
    }

    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });

    const asset = ASSETS.get(url.pathname);
    if (asset) {
      let body;
      try {
        body = readFileSync(join(CLIENT_DIR, asset[0]));
      } catch {
        return json(res, 503, { error: 'Client assets unavailable' });
      }
      return send(res, 200, asset[1], body);
    }

    return json(res, 404, { error: 'Not found' });
  });

  return {
    server,
    bridge,
    notifier: notify,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        if (socketPath !== null) {
          server.listen(socketPath, () => resolve(server.address()));
          return;
        }
        server.listen(port, host, () => {
          const address = server.address();
          if (address && typeof address === 'object') authority = `${host}:${address.port}`;
          resolve(address);
        });
      });
    },
    close() {
      if (notify !== null) notify.stop();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Open a native app window on this host's own loopback URL. Uses the system
 * window on macOS and an installed Chromium/Edge in app mode elsewhere; never
 * a browser tab, so there is no address bar or shared profile.
 */
export async function openWindow(url, { platform = osPlatform(), spawnImpl = spawn } = {}) {
  if (platform === 'darwin') {
    const script = `tell application "System Events" to open location ${JSON.stringify(url)}`;
    if (await spawnQuietly(spawnImpl, 'osascript', ['-e', script])) {
      return { opened: true, via: 'macos-open-location' };
    }
    return { opened: false, via: null };
  }
  const candidates = platform === 'win32'
    ? [['msedge', ['--app=' + url]], ['chrome', ['--app=' + url]]]
    : [['chromium', ['--app=' + url]], ['google-chrome', ['--app=' + url]]];
  for (const [command, args] of candidates) {
    if (await spawnQuietly(spawnImpl, command, args)) return { opened: true, via: command };
  }
  return { opened: false, via: null };
}

/** Open a link in the system's default browser. */
export async function openInBrowser(target, { platform = osPlatform(), spawnImpl = spawn } = {}) {
  if (!isGithubIssueUrl(target)) return false;
  if (platform === 'darwin') return spawnQuietly(spawnImpl, 'open', [target]);
  if (platform === 'win32') return spawnQuietly(spawnImpl, 'rundll32', ['url.dll,FileProtocolHandler', target]);
  return spawnQuietly(spawnImpl, 'xdg-open', [target]);
}

// child_process.spawn reports a missing executable through an asynchronous
// 'error' event, not a throw, so an unhandled listener would terminate the
// whole host process and the fallback candidates would never be tried. Wait
// for the 'spawn' event to confirm the window opened; an 'error' event (or a
// synchronous throw) means this candidate is unavailable.
function spawnQuietly(spawnImpl, command, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    if (!child || typeof child.on !== 'function') {
      if (child && typeof child.unref === 'function') child.unref();
      resolve(true);
      return;
    }
    let settled = false;
    const settle = (opened) => {
      if (settled) return;
      settled = true;
      if (opened && typeof child.unref === 'function') child.unref();
      resolve(opened);
    };
    child.once('error', () => settle(false));
    child.once('spawn', () => settle(true));
  });
}

function parseArgs(argv) {
  const out = { hub: process.env.GHUB_HUB_URL ?? 'http://127.0.0.1:47820', port: 47830, window: false, background: false, open: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--hub' && argv[i + 1]) out.hub = argv[++i];
    else if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg === '--window') out.window = true;
    else if (arg === '--background') out.background = true;
    else if (arg === '--open' && argv[i + 1]) out.open = argv[++i];
  }
  // The link handler never needs these; a quote in the link must not inject them.
  if (out.open !== null) {
    out.hub = process.env.GHUB_HUB_URL ?? 'http://127.0.0.1:47820';
    out.port = 47830;
  }
  return out;
}

/** Where the chosen hub address is kept between runs; holds no secret. */
export function hubStatePath(options) {
  return join(dirname(notifyStatePath(options)), 'hub.json');
}

function readSavedHub(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value.hub_url === 'string' ? value.hub_url : null;
  } catch {
    return null;
  }
}

/** Where the notifier keeps its setting and cursor; holds no secret. */
export function notifyStatePath({ platform = osPlatform(), env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'garden-hub', 'notify.json');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'garden-hub', 'notify.json');
}

/** The notifier a Windows desktop host runs; other systems have no toast poster yet. */
export function createWindowsNotifier(bridge, { poster = createWindowsPoster(), statePath = notifyStatePath() } = {}) {
  return createNotifier({
    store: createNotifyStore(statePath),
    paired: () => bridge.paired(),
    hubUrl: () => bridge.hubUrl,
    fetchJson: (path) => bridge.request({ method: 'GET', path }),
    post: poster,
  });
}

// Another copy of the app may already be running (started at sign-in, or from
// the Start menu). Ask it before starting a second host on the same port.
async function runningHost(port) {
  const base = `http://127.0.0.1:${port}`;
  try {
    const reply = await fetch(`${base}/api/client/status`, { headers: { 'x-ghub-client': '1' }, signal: AbortSignal.timeout(2000) });
    if (reply.ok && (await reply.json()).source === 'available') return base;
  } catch {
    // No host answers on this port.
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const hubFile = hubStatePath();
  // An address given on the command line or in the environment wins; otherwise the one the owner chose last.
  const explicitHub = (args.open === null && process.argv.includes('--hub')) || process.env.GHUB_HUB_URL !== undefined;
  const hubUrl = explicitHub ? args.hub : (readSavedHub(hubFile) ?? args.hub);
  const target = args.open !== null ? parseOpenLink(args.open) : null;
  const pending = target && target.kind !== null ? target : null;

  const existing = await runningHost(args.port);
  if (existing !== null) {
    if (pending !== null) {
      await fetch(`${existing}/api/client/pending-thread`, {
        method: 'POST',
        headers: { origin: existing, 'content-type': 'application/json', 'x-ghub-client': '1' },
        body: JSON.stringify(pending),
      }).catch(() => {});
    }
    if (!args.background) {
      const opened = await openWindow(`${existing}/`);
      if (!opened.opened) console.log(`No app window could be opened; paste ${existing}/ into a browser.`);
    }
    return;
  }

  const host = createDesktopHost({
    hubUrl,
    port: args.port,
    saveHub: (value) => {
      mkdirSync(dirname(hubFile), { recursive: true });
      writeFileSync(hubFile, JSON.stringify({ hub_url: value }));
    },
    notifier: osPlatform() === 'win32' ? (bridge) => createWindowsNotifier(bridge) : null,
  });
  const address = await host.listen();
  const url = `http://127.0.0.1:${address.port}/`;
  console.log(`Garden Hub desktop: ${url}`);
  if (host.notifier) {
    if (pending !== null) host.notifier.setPending(pending);
    host.notifier.start();
  }
  if (args.window && !args.background) {
    const opened = await openWindow(url);
    if (!opened.opened) console.log('No app window could be opened; paste the URL above into a browser.');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Desktop client failed');
    process.exitCode = 1;
  });
}
