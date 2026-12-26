// ghub-client - the paired-device bridge shared by the desktop and mobile
// clients (#236).
//
// A desktop or mobile client never holds the owner's dashboard credential. It
// pairs once by QR code or typed code, keeps its own device token in the
// operating system's secure storage (ghub-secure-store.mjs), and every request
// the client UI makes goes through this bridge, which attaches the bearer
// token on the shell side and judges the request with the proven `proxyAllows`
// rule. The page never sees the token: a redeem response is stripped of it
// before it is shown, and owner-only pairing management is never forwarded,
// because the shell does not hold the owner credential.
//
// The hub's own rules still apply on the far side: the token is single-device,
// revocable and expiring, and the hub stores only its digest. When the hub
// refuses a token (revoked or expired) the bridge drops it from secure storage
// and reports `pairing-required`, so the UI asks for a new pairing code.

import { createSecureStore, SecureStoreError } from './ghub-secure-store.mjs';
import { approvalTransportAllowed, hubUrlAllowed, pathStable, proxyAllows, storeDecision, tokenVisible } from './ghub-client-rules.ts';

export class ClientBridgeError extends Error {
  constructor(message, reason = 'client-refused', status = 403) {
    super(message);
    this.name = 'ClientBridgeError';
    this.reason = reason;
    this.status = status;
  }
}

const MAIL_READ = /^\/api\/mail\/(?:peers|recipients|threads(?:\/[^/]+)?|commands\/[^/]+|mesh)$/;
const MAIL_SEND = new Set(['/api/mail/messages', '/api/mail/mesh/sync']);

// A path segment that means something different to a URL parser than to the
// route rule: a dot segment, a backslash, a fragment, a doubled slash or an
// encoded separator. Such a path classifies as one route and resolves to
// another, so it is never forwarded.
const UNSAFE_PATH = /\\|#|(^|\/)\.\.?(\/|$)|\/\/|%(?:2f|5c)/i;
const PATH_BASE = 'http://hub.invalid';

/**
 * Resolve a hub path the way the hub's own URL parser will and say whether the
 * path the shell classifies is the path that gets sent. Returns
 * `{ ok, normalized, stable }`; `normalized` and `stable` are the flags the
 * proven `pathStable` rule decides on.
 */
export function resolveHubPath(rawPath) {
  const raw = String(rawPath ?? '');
  if (!raw.startsWith('/api/')) return { ok: false, normalized: 1, stable: 0 };
  const pathPart = raw.split('?')[0];
  let resolved;
  try {
    resolved = new URL(raw, PATH_BASE);
  } catch {
    return { ok: false, normalized: 1, stable: 0 };
  }
  if (resolved.origin !== PATH_BASE) return { ok: false, normalized: 1, stable: 0 };
  const byteIdentical = resolved.pathname + resolved.search === raw;
  const suspicious = UNSAFE_PATH.test(pathPart);
  const stable = byteIdentical && !suspicious;
  return { ok: true, normalized: suspicious || !byteIdentical ? 1 : 0, stable: stable ? 1 : 0 };
}

/** Which rule bucket a hub path falls in; anything unknown is owner-only. */
export function classifyPath(method, path) {
  const clean = String(path).split('?')[0];
  if (method === 'GET' && MAIL_READ.test(clean)) return 0;
  if (method === 'POST' && MAIL_SEND.has(clean)) return 1;
  if (method === 'POST' && clean === '/api/pairing/redeem') return 2;
  if (method === 'GET' && clean === '/api/device/approvals') return 4;
  if (method === 'POST' && clean === '/api/device/approve') return 5;
  return 3;
}

function originOf(hubUrl) {
  const parsed = new URL(hubUrl);
  return `${parsed.protocol}//${parsed.host}`;
}

function isHttps(hubUrl) {
  try {
    return new URL(hubUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

function hostOf(hubUrl) {
  try {
    return new URL(hubUrl).hostname;
  } catch {
    return '';
  }
}

/**
 * Whether a hub host is loopback or on the owner's private network, where the
 * plain-HTTP default listener is safe. Public hosts need https.
 */
export function isPrivateHost(host) {
  if (typeof host !== 'string' || host === '') return false;
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (lower === '::1') return true;
  // A bare single-label name (for example a LAN hostname like `hub`) is only
  // resolvable inside the private network.
  if (!lower.includes('.') && !lower.includes(':')) return true;
  if (/^127\./.test(lower)) return true;
  if (/^10\./.test(lower)) return true;
  if (/^192\.168\./.test(lower)) return true;
  const match = /^172\.(\d{1,3})\./.exec(lower);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  // IPv4-mapped IPv6 loopback, e.g. ::ffff:127.0.0.1.
  if (/^::ffff:127\./.test(lower)) return true;
  return false;
}

/** Whether a host is this machine: the only place plain HTTP may carry an approval. */
export function isLoopbackHost(host) {
  if (typeof host !== 'string' || host === '') return false;
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1'
    || /^127\./.test(lower) || /^::ffff:127\./.test(lower);
}

// A link the client may open: an issue on github.com, nothing else. Shared by
// the desktop shell, which opens it in the system browser (#265).
const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_.-]{0,98}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,9}$/;
export function isGithubIssueUrl(value) {
  return typeof value === 'string' && value.length <= 300 && GITHUB_ISSUE_URL.test(value);
}

function parsePairingCode(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  // A scanned QR carries the payload `ghub:pair:XXXX-XXXX-XXXX`; a typed code
  // may omit the prefix. Both name the same single-use code.
  if (text.toLowerCase().startsWith('ghub:pair:')) text = text.slice('ghub:pair:'.length);
  return text === '' ? null : text;
}

/**
 * The bridge between the client UI and the hub.
 *
 * options:
 *   hubUrl    the hub's base URL (default http://127.0.0.1:47820)
 *   store     secure storage adapter (default createSecureStore())
 *   fetchImpl fetch implementation (tests substitute it)
 *   timeoutMs per-request timeout
 */
export function createClientBridge({
  hubUrl = 'http://127.0.0.1:47820',
  store = createSecureStore(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new ClientBridgeError('fetchImpl must be a function', 'invalid-fetch');
  if (!store || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw new ClientBridgeError('secure storage adapter is required', 'invalid-store');
  }
  const base = String(hubUrl).replace(/\/+$/, '');
  if (hubUrlAllowed(isHttps(base) ? 1 : 0, isPrivateHost(hostOf(base)) ? 1 : 0) !== 1) {
    throw new ClientBridgeError('A public hub over plain HTTP is refused', 'hub-url-refused', 400);
  }
  const hubOrigin = originOf(base);
  // Approvals write to GitHub for the owner, so plain HTTP is accepted only on this machine.
  const secureTransport = approvalTransportAllowed(isHttps(base) ? 1 : 0, isLoopbackHost(hostOf(base)) ? 1 : 0);

  function storedToken() {
    try {
      return store.load();
    } catch {
      return null;
    }
  }

  /** Whether the shell currently holds a device token (never the token itself). */
  function paired() {
    return storedToken() !== null;
  }

  function forget() {
    try {
      store.clear();
    } catch {
      // A failed clear leaves the token unusable at the hub once revoked; the
      // UI still reports the device as unpaired.
    }
  }

  async function callHub(method, path, { token = null, body = undefined, origin = null } = {}) {
    const headers = { accept: 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (origin !== null) headers.origin = origin;
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A redirect would carry the bearer token to another place.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ClientBridgeError('The hub is unreachable', 'hub-unreachable', 503);
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new ClientBridgeError('The hub answered with a redirect, which is not followed', 'redirect-refused', 502);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, body: payload };
  }

  /**
   * Handle one UI request. `path` is a hub path (`/api/...`); `body` is the
   * parsed JSON body for a POST. Returns `{ status, body }` for the page.
   */
  async function request({ method = 'GET', path, body = undefined } = {}) {
    const verb = String(method).toUpperCase();
    const clean = String(path ?? '');
    const resolution = resolveHubPath(clean);
    if (!resolution.ok) {
      throw new ClientBridgeError('Only hub API paths are forwarded', 'invalid-path', 400);
    }
    // The path the shell classifies must be the path the hub receives: a dot
    // segment or an encoded separator would classify as a mail read and arrive
    // as pairing management.
    if (pathStable(resolution.normalized, resolution.stable) !== 1) {
      throw new ClientBridgeError('The client does not forward this request', 'client-refused', 403);
    }
    const pathKind = classifyPath(verb, clean);
    const methodKind = verb === 'GET' ? 0 : verb === 'POST' ? 1 : 2;
    const token = storedToken();
    const hasToken = token !== null ? 1 : 0;
    if (proxyAllows(methodKind, pathKind, hasToken, secureTransport) !== 1) {
      throw new ClientBridgeError('The client does not forward this request', 'client-refused', 403);
    }

    // Redeem is the one route that needs no token: the pairing code is the
    // credential. A scanned payload is normalised to the code the hub expects.
    if (pathKind === 2) {
      const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      const code = parsePairingCode(input.code);
      const payload = { code, label: typeof input.label === 'string' ? input.label : undefined };
      const result = await callHub('POST', '/api/pairing/redeem', { body: payload, origin: hubOrigin });
      const issued = result.status >= 200 && result.status < 300 && result.body && typeof result.body === 'object'
        ? result.body
        : null;
      const deviceToken = issued && typeof issued.token === 'string' ? issued.token : null;
      const decision = storeDecision(issued ? 1 : 0, deviceToken !== null ? 1 : 0);
      if (decision === 1) {
        try {
          store.save(deviceToken);
        } catch (error) {
          throw new ClientBridgeError(
            error instanceof SecureStoreError ? error.message : 'Secure storage refused the device token',
            'secure-store-failed',
            500,
          );
        }
      }
      // The page must never receive the token: strip it from the body before
      // it is returned, keeping only the device view.
      const refusedBody = result.body && typeof result.body === 'object'
        ? { ...result.body, paired: false }
        : { error: 'Pairing refused', paired: false };
      const safeBody = issued === null
        ? refusedBody
        : {
            source: issued.source ?? 'available',
            device: issued.device ?? null,
            token_ttl_seconds: issued.token_ttl_seconds ?? null,
            paired: decision === 1,
          };
      // tokenVisible: the page may only be handed a body that carries no
      // token. The safe view has no `token` field, so the proven rule permits
      // it; a view that somehow still carried one would be refused here.
      const safeCarriesToken = Object.prototype.hasOwnProperty.call(safeBody, 'token') ? 1 : 0;
      if (tokenVisible(safeCarriesToken) !== 1) {
        throw new ClientBridgeError('The client cannot hand a token to the page', 'client-refused', 500);
      }
      return { status: result.status, body: safeBody };
    }

    const result = await callHub(verb, clean, { token, body, origin: hubOrigin });
    if (result.status === 401) {
      // The hub refused the stored token: revoked, expired or unknown. Drop it
      // so the UI asks for a fresh pairing code instead of retrying forever.
      forget();
      return {
        status: 401,
        body: { error: 'Pairing required', reason: 'pairing-required' },
      };
    }
    return { status: result.status, body: result.body };
  }

  return {
    hubUrl: base,
    paired,
    forget,
    request,
  };
}
