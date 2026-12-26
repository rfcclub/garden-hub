// ghub-hub-address - the hub address a client talks to and a pairing payload
// carries (#263).
//
// One place decides what a hub address is, so the desktop shell, the dashboard
// that issues a pairing payload and the tests agree. The Android bridge
// (DeviceBridge.kt) mirrors these rules.
//
// A hub address is an http or https URL with no user info, no query and no
// fragment. Trailing slashes are removed. Plain HTTP is allowed only to a
// loopback or private-network host (including the tailnet range 100.64.0.0/10
// and tailnet IPv6 fd7a:115c:a1e0::/48); every other host needs HTTPS.

import { hubUrlAllowed } from './ghub-client-rules.ts';

export const MAX_HUB_ADDRESS_LENGTH = 200;
const PAIR_PREFIX = 'ghub:pair:';

/**
 * Whether a host is loopback or on a private network, where plain HTTP is
 * allowed: 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, the tailnet
 * range 100.64.0.0/10, ::1, fc00::/7 (which holds the tailnet IPv6 range),
 * localhost names and bare single-label names. Public hosts need HTTPS.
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
  const private172 = /^172\.(\d{1,3})\./.exec(lower);
  if (private172) {
    const second = Number(private172[1]);
    return second >= 16 && second <= 31;
  }
  // Tailnet (carrier-grade NAT) range 100.64.0.0/10: second octet 64 to 127.
  const tailnet = /^100\.(\d{1,3})\./.exec(lower);
  if (tailnet) {
    const second = Number(tailnet[1]);
    return second >= 64 && second <= 127;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  // IPv4-mapped IPv6 loopback, e.g. ::ffff:127.0.0.1.
  if (/^::ffff:127\./.test(lower)) return true;
  return false;
}

/**
 * Validate and normalise a hub address.
 * Returns `{ ok: true, url }` or `{ ok: false, reason }`.
 */
export function normalizeHubAddress(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'hub-url-invalid' };
  const text = raw.trim();
  if (text === '' || text.length > MAX_HUB_ADDRESS_LENGTH) return { ok: false, reason: 'hub-url-invalid' };
  // A query or fragment is refused even when empty (`http://hub/?`).
  if (/[?#\\\s]/.test(text)) return { ok: false, reason: 'hub-url-invalid' };
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: 'hub-url-invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'hub-url-invalid' };
  if (parsed.username !== '' || parsed.password !== '' || /^[a-z]+:\/\/[^/]*@/i.test(text)) {
    return { ok: false, reason: 'hub-url-invalid' };
  }
  if (parsed.hostname === '') return { ok: false, reason: 'hub-url-invalid' };
  const https = parsed.protocol === 'https:';
  if (hubUrlAllowed(https ? 1 : 0, isPrivateHost(parsed.hostname) ? 1 : 0) !== 1) {
    return { ok: false, reason: 'hub-url-refused' };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.protocol}//${parsed.host}${path}` };
}

/**
 * Split what a user scans or pastes into the single-use code and the optional
 * hub address: `ghub:pair:CODE@ADDRESS`, `ghub:pair:CODE` or a bare `CODE`.
 * The address is returned as written; the caller validates it and shows it to
 * the user before the code is sent anywhere.
 */
export function parsePairingText(raw) {
  if (typeof raw !== 'string') return { code: null, hub: null };
  let text = raw.trim();
  if (text.toLowerCase().startsWith(PAIR_PREFIX)) text = text.slice(PAIR_PREFIX.length);
  const at = text.indexOf('@');
  const code = (at === -1 ? text : text.slice(0, at)).trim();
  const hub = at === -1 ? null : text.slice(at + 1).trim();
  return { code: code === '' ? null : code, hub: hub === '' ? null : hub };
}

/** The payload a pairing QR code and its text carry. */
export function pairingPayload(code, hubAddress = null) {
  return hubAddress ? `${PAIR_PREFIX}${code}@${hubAddress}` : `${PAIR_PREFIX}${code}`;
}
