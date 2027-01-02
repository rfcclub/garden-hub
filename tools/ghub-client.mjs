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
import {
  approvalTransportAllowed, hubChangeKeepsToken, hubUrlAllowed, pathStable, proxyAllows, replyDelivered, storeDecision, tokenVisible,
} from './ghub-client-rules.ts';
import { isPrivateHost, normalizeHubAddress, parsePairingText } from './ghub-hub-address.mjs';

export { isPrivateHost };

export class ClientBridgeError extends Error {
  constructor(message, reason = 'client-refused', status = 403) {
    super(message);
    this.name = 'ClientBridgeError';
    this.reason = reason;
    this.status = status;
  }
}

const MAIL_READ = /^\/api\/mail\/(?:peers|recipients|threads(?:\/[^/]+)?|commands\/[^/]+|mesh|rooms(?:\/[^/]+)?)$/;
// Room changes (#334) are POSTs: create, rename, delete, members, send, mark read.
const MAIL_ROOM_SEND = /^\/api\/mail\/rooms(?:\/[^/]+\/(?:rename|delete|members\/add|members\/remove|messages|read))?$/;
// Chat attachments (#364): exactly one upload and one read by a 32-hex id, the
// same id shape the hub hands out. The list and every other path stay owner-only.
const ATTACHMENT_READ = /^\/api\/mail\/attachments\/[a-f0-9]{32}$/;
const ATTACHMENT_UPLOAD = '/api/mail/attachments';
/** Most bytes one attachment carries through the bridge; the hub's default (DEFAULT_ATTACHMENT_LIMITS.maxFileBytes). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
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
  if (method === 'POST' && (MAIL_SEND.has(clean) || MAIL_ROOM_SEND.test(clean))) return 1;
  if (method === 'POST' && clean === '/api/pairing/redeem') return 2;
  if (method === 'GET' && clean === '/api/device/approvals') return 4;
  if (method === 'POST' && clean === '/api/device/approve') return 5;
  if (method === 'POST' && clean === ATTACHMENT_UPLOAD) return 6;
  if (method === 'GET' && ATTACHMENT_READ.test(clean)) return 7;
  if (method === 'GET' && (clean === '/api/device/lanes' || clean === '/api/device/forge' || clean === '/api/device/activity')) return 8;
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


// A scanned payload may carry the hub address (`ghub:pair:CODE@ADDRESS`). The
// bridge only ever sends the code: the address was shown to the user and set
// through setHubUrl before this point, so it is never read from here.
function parsePairingCode(raw) {
  return parsePairingText(raw).code;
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
  // The address rule (http or https only, no user info, query or fragment,
  // plain HTTP only to a loopback or private-network host) lives in
  // ghub-hub-address.mjs; the Android bridge mirrors it.
  function checkedAddress(raw) {
    const checked = normalizeHubAddress(String(raw ?? ''));
    if (!checked.ok) {
      throw new ClientBridgeError(
        checked.reason === 'hub-url-refused' ? 'A public hub over plain HTTP is refused' : 'The hub address is not valid',
        checked.reason,
        400,
      );
    }
    return checked.url;
  }
  let base = checkedAddress(hubUrl);
  let hubOrigin = originOf(base);
  // Bumped on every address change. A reply that began under an older
  // generation is dropped, so an answer from the old hub never lands on the
  // new one (proven rule replyDelivered).
  let generation = 0;
  // Approvals write to GitHub for the owner, so plain HTTP is accepted only on this machine.
  const transportFor = (url) => approvalTransportAllowed(isHttps(url) ? 1 : 0, isLoopbackHost(hostOf(url)) ? 1 : 0);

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

  /**
   * Point the client at another hub. `apply: false` only validates and reports
   * what would change. A changed address forgets the stored device token (it is
   * never sent to the new address) and drops replies still in flight; an
   * unchanged address keeps both (proven rule hubChangeKeepsToken).
   */
  function setHubUrl(raw, { apply = true } = {}) {
    const next = checkedAddress(raw);
    const changed = next !== base ? 1 : 0;
    if (apply && changed === 1) {
      if (hubChangeKeepsToken(changed) !== 1) forget();
      generation += 1;
      base = next;
      hubOrigin = originOf(next);
    }
    return { hubUrl: apply ? base : next, changed: changed === 1, paired: paired() };
  }

  async function callHub(method, path, { token = null, body = undefined, origin = null, bytes = undefined, wantBytes = false } = {}) {
    const headers = { accept: wantBytes ? '*/*' : 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (bytes !== undefined) headers['content-type'] = 'application/octet-stream';
    else if (body !== undefined) headers['content-type'] = 'application/json';
    if (origin !== null) headers.origin = origin;
    const target = base;
    let response;
    try {
      response = await fetchImpl(`${target}${path}`, {
        method,
        headers,
        ...(bytes !== undefined ? { body: bytes } : body === undefined ? {} : { body: JSON.stringify(body) }),
        // A redirect could carry the token or the code to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ClientBridgeError('The hub is unreachable', 'hub-unreachable', 503);
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new ClientBridgeError('The hub answered with a redirect, which is not followed', 'redirect-refused', 502);
    }
    if (wantBytes && response.status >= 200 && response.status < 300) {
      let received;
      try {
        received = Buffer.from(await response.arrayBuffer());
      } catch {
        throw new ClientBridgeError('The hub is unreachable', 'hub-unreachable', 503);
      }
      const contentType = typeof response.headers?.get === 'function' ? response.headers.get('content-type') : null;
      return { status: response.status, body: null, bytes: received, contentType };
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
   * An attachment upload (`POST /api/mail/attachments`) takes the file's bytes
   * as `body` (a Buffer or Uint8Array), and a successful attachment read returns
   * `{ status, body: null, bytes, contentType }`; the bytes pass unchanged.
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
    const startedAt = generation;
    const staleReply = () => ({
      status: 409,
      body: { error: 'The hub address changed; this reply was dropped', reason: 'hub-changed' },
    });
    const token = storedToken();
    const hasToken = token !== null ? 1 : 0;
    if (proxyAllows(methodKind, pathKind, hasToken, transportFor(base)) !== 1) {
      throw new ClientBridgeError('The client does not forward this request', 'client-refused', 403);
    }

    // Redeem is the one route that needs no token: the pairing code is the
    // credential. A scanned payload is normalised to the code the hub expects.
    if (pathKind === 2) {
      const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      const code = parsePairingCode(input.code);
      const payload = { code, label: typeof input.label === 'string' ? input.label : undefined };
      const result = await callHub('POST', '/api/pairing/redeem', { body: payload, origin: hubOrigin });
      if (replyDelivered(startedAt === generation ? 1 : 0) !== 1) return staleReply();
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

    const isUpload = pathKind === 6;
    if (isUpload) {
      if (!(body instanceof Uint8Array)) {
        throw new ClientBridgeError('An attachment upload carries the file bytes', 'invalid-body', 400);
      }
      if (body.length > MAX_ATTACHMENT_BYTES) {
        throw new ClientBridgeError('Attachment is too large', 'attachment-too-large', 413);
      }
    }
    const result = await callHub(verb, clean, {
      token,
      origin: hubOrigin,
      ...(isUpload ? { bytes: body } : { body }),
      wantBytes: pathKind === 7,
    });
    if (result.bytes && result.bytes.length > MAX_ATTACHMENT_BYTES) {
      return { status: 502, body: { error: 'Attachment is too large', reason: 'attachment-too-large' } };
    }
    if (replyDelivered(startedAt === generation ? 1 : 0) !== 1) return staleReply();
    if (result.status === 401) {
      // The hub refused the stored token: revoked, expired or unknown. Drop it
      // so the UI asks for a fresh pairing code instead of retrying forever.
      forget();
      return {
        status: 401,
        body: { error: 'Pairing required', reason: 'pairing-required' },
      };
    }
    if (result.bytes) {
      return { status: result.status, body: null, bytes: result.bytes, contentType: result.contentType ?? null };
    }
    return { status: result.status, body: result.body };
  }

  return {
    get hubUrl() { return base; },
    setHubUrl,
    paired,
    forget,
    request,
  };
}
