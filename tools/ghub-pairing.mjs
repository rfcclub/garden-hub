// ghub-pairing - device pairing for colony chat (#236).
//
// A desktop or mobile client pairs with a short-lived code the owner reads from
// the hub (shown as a QR code). The code is single use and expires after ten
// minutes; the device exchanges it for its own bearer token, kept in the
// operating system's secure storage. The hub keeps only SHA-256 digests of
// codes and tokens, each device can be revoked, and wrong codes are rate
// limited. There are no accounts, logins or passwords.
//
// The decision rules live in ghub-chat-rules.ts and are proven there with
// gdp-wired; this module imports those functions so the proven code is the
// code that runs.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deviceUsable, pairingAttemptAllowed, pairingRedeems } from './ghub-chat-rules.ts';
import { pairingPayload } from './ghub-hub-address.mjs';

const STATE_FILE = 'pairing.json';
const APPROVAL_LOG = 'device-approvals.jsonl';
const STATE_VERSION = 1;
// Crockford-style alphabet without lookalikes (no I, O, 0, 1).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 12;
const MAX_LABEL_CHARS = 80;
const MAX_DEVICES = 32;
const MAX_FAILURE_ENTRIES = 64;

export const PAIRING_CODE_TTL_SECONDS = 600;
export const DEFAULT_WRONG_CODE_LIMIT = 5;
export const DEFAULT_WRONG_CODE_WINDOW_SECONDS = 600;
export const DEFAULT_DEVICE_TOKEN_TTL_SECONDS = 180 * 24 * 3600;

const digest = (value) => createHash('sha256').update(value).digest('hex');

function fail(message) {
  throw new Error(message);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyState() {
  return { version: STATE_VERSION, code: null, devices: {}, failures: [] };
}

function readState(path) {
  if (!existsSync(path)) return { ok: true, state: emptyState() };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!plainObject(parsed) || parsed.version !== STATE_VERSION) return { ok: false };
    if (!plainObject(parsed.devices) || !Array.isArray(parsed.failures)) return { ok: false };
    if (parsed.code !== null && !plainObject(parsed.code)) return { ok: false };
    return { ok: true, state: parsed };
  } catch {
    return { ok: false };
  }
}

function normaliseCode(raw) {
  if (typeof raw !== 'string') return null;
  const compact = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (compact.length !== CODE_LENGTH) return null;
  for (const character of compact) if (!CODE_ALPHABET.includes(character)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8)}`;
}

function generateCode() {
  const bytes = randomBytes(CODE_LENGTH);
  let compact = '';
  for (const byte of bytes) compact += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8)}`;
}

function deviceView(device) {
  return {
    id: device.id,
    label: device.label,
    created_at: device.createdAt,
    expires_at: device.expiresAt ?? null,
    revoked_at: device.revokedAt ?? null,
    last_seen_at: device.lastSeenAt ?? null,
    // Approving issues is a separate permission, off until the operator grants it (#265).
    can_approve: device.canApprove === true,
  };
}

export function createPairingStore({
  dir,
  now = () => new Date(),
  codeTtlSeconds = PAIRING_CODE_TTL_SECONDS,
  tokenTtlSeconds = DEFAULT_DEVICE_TOKEN_TTL_SECONDS,
  wrongCodeLimit = DEFAULT_WRONG_CODE_LIMIT,
  wrongCodeWindowSeconds = DEFAULT_WRONG_CODE_WINDOW_SECONDS,
} = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') fail('pairing store directory is required');
  const root = dir.trim();
  const statePath = () => join(root, STATE_FILE);
  const nowMs = () => {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(instant)) fail('pairing clock is invalid');
    return instant;
  };
  const iso = (ms) => new Date(ms).toISOString();

  let queue = Promise.resolve();
  function withLock(fn) {
    const run = queue.then(fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function load() {
    const read = readState(statePath());
    if (!read.ok) {
      const error = new Error('pairing store unavailable');
      error.code = 'pairing-store-unavailable';
      throw error;
    }
    return read.state;
  }

  function save(state) {
    ensureDir(root);
    writeJsonAtomically(statePath(), state);
  }

  function pruneFailures(state, atMs) {
    const cutoff = atMs - wrongCodeWindowSeconds * 1000;
    state.failures = state.failures
      .filter((entry) => Number.isSafeInteger(entry) && entry > cutoff)
      .slice(-MAX_FAILURE_ENTRIES);
    return state.failures.length;
  }

  // The hub shows one active code at a time; issuing again replaces it, so a
  // screenshot of an older code is never redeemable after the owner refreshes.
  async function issueCode({ hubAddress = null } = {}) {
    return withLock(() => {
      const state = load();
      const atMs = nowMs();
      pruneFailures(state, atMs);
      const code = generateCode();
      state.code = {
        digest: digest(code),
        createdAt: iso(atMs),
        expiresAt: iso(atMs + codeTtlSeconds * 1000),
        usedAt: null,
      };
      save(state);
      return {
        source: 'available',
        code,
        expires_at: state.code.expiresAt,
        expires_in_seconds: codeTtlSeconds,
        // The payload a QR code carries: the code and, when the hub knows its
        // own address, that address after an `@`. Clients also accept the bare
        // code and `ghub:pair:<code>`.
        qr: pairingPayload(code, hubAddress),
      };
    });
  }

  async function redeem({ code, label } = {}) {
    return withLock(() => {
      const state = load();
      const atMs = nowMs();
      const failures = pruneFailures(state, atMs);
      const allowed = pairingAttemptAllowed(failures, wrongCodeLimit);
      if (allowed !== 1) {
        save(state);
        const oldest = state.failures[0] ?? atMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + wrongCodeWindowSeconds * 1000 - atMs) / 1000));
        return { ok: false, status: 429, reason: 'rate-limited', retry_after_seconds: retryAfterSeconds };
      }
      const presented = normaliseCode(code);
      const active = plainObject(state.code) ? state.code : null;
      if (presented === null || active === null || digest(presented) !== active.digest) {
        state.failures.push(atMs);
        save(state);
        return {
          ok: false,
          status: 401,
          reason: 'invalid-code',
          attempts_remaining: Math.max(0, wrongCodeLimit - state.failures.length),
        };
      }
      const used = active.usedAt !== null && active.usedAt !== undefined ? 1 : 0;
      const expired = atMs >= Date.parse(active.expiresAt) ? 1 : 0;
      const attemptsLeft = wrongCodeLimit - state.failures.length;
      const verdict = pairingRedeems(used, expired, attemptsLeft);
      if (verdict !== 1) {
        save(state);
        return { ok: false, status: 410, reason: used === 1 ? 'code-used' : 'code-expired' };
      }
      const cleanLabel = typeof label === 'string' && label.trim() !== ''
        ? label.trim().slice(0, MAX_LABEL_CHARS)
        : 'Paired device';
      const live = Object.values(state.devices).filter((device) => !device.revokedAt).length;
      if (live >= MAX_DEVICES) {
        save(state);
        return { ok: false, status: 409, reason: 'device-limit' };
      }
      const token = randomBytes(32).toString('base64url');
      const id = `dev-${randomUUID()}`;
      const device = {
        id,
        label: cleanLabel,
        tokenDigest: digest(token),
        createdAt: iso(atMs),
        expiresAt: iso(atMs + tokenTtlSeconds * 1000),
        revokedAt: null,
        lastSeenAt: null,
      };
      active.usedAt = iso(atMs);
      state.devices[id] = device;
      save(state);
      return {
        ok: true,
        status: 200,
        device: deviceView(device),
        token,
        token_ttl_seconds: tokenTtlSeconds,
      };
    });
  }

  // A device token authenticates only as the device that owns it: the hub
  // compares the digest of the presented token against the stored digest.
  function authenticate(token) {
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null;
    let state;
    try {
      state = load();
    } catch {
      return null;
    }
    const wanted = digest(token);
    for (const device of Object.values(state.devices)) {
      if (!plainObject(device) || typeof device.tokenDigest !== 'string') continue;
      if (device.tokenDigest !== wanted) continue;
      const revoked = device.revokedAt ? 1 : 0;
      const expiresAt = device.expiresAt ? Date.parse(device.expiresAt) : Infinity;
      const expired = nowMs() >= expiresAt ? 1 : 0;
      if (deviceUsable(revoked, expired) !== 1) return null;
      return deviceView(device);
    }
    return null;
  }

  function listDevices() {
    let state;
    try {
      state = load();
    } catch {
      return { source: 'unavailable', devices: [] };
    }
    const atMs = nowMs();
    const devices = Object.values(state.devices)
      .filter(plainObject)
      .map((device) => {
        const view = deviceView(device);
        const expired = device.expiresAt ? atMs >= Date.parse(device.expiresAt) : false;
        return { ...view, expired, active: !view.revoked_at && !expired };
      })
      .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
    return { source: 'available', devices };
  }

  async function revoke(deviceId) {
    return withLock(() => {
      if (typeof deviceId !== 'string' || deviceId === '') return { ok: false, status: 400, reason: 'invalid-device' };
      const state = load();
      const device = state.devices[deviceId];
      if (!plainObject(device)) return { ok: false, status: 404, reason: 'device-not-found' };
      if (!device.revokedAt) device.revokedAt = iso(nowMs());
      save(state);
      return { ok: true, status: 200, device: deviceView(device) };
    });
  }

  // The operator grants or withdraws the approval permission for one device.
  async function setApproval(deviceId, enabled) {
    return withLock(() => {
      if (typeof deviceId !== 'string' || deviceId === '' || typeof enabled !== 'boolean') return { ok: false, status: 400, reason: 'invalid-request' };
      const state = load();
      const device = state.devices[deviceId];
      if (!plainObject(device)) return { ok: false, status: 404, reason: 'device-not-found' };
      if (device.revokedAt) return { ok: false, status: 409, reason: 'device-revoked' };
      const expired = device.expiresAt ? nowMs() >= Date.parse(device.expiresAt) : false;
      if (expired) return { ok: false, status: 409, reason: 'device-expired' };
      device.canApprove = enabled;
      save(state);
      return { ok: true, status: 200, device: deviceView(device) };
    });
  }

  // One line per approval attempt: who (device id and label), what, and the result. Never the token.
  function recordApproval(device, entry) {
    ensureDir(root);
    const line = { at: iso(nowMs()), device_id: device.id, device_label: device.label, ...entry };
    appendFileSync(join(root, APPROVAL_LOG), JSON.stringify(line) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  return { issueCode, redeem, authenticate, listDevices, revoke, setApproval, recordApproval };
}
