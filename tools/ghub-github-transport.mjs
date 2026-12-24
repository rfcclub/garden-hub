// Bounded, fixed-origin read transport for dashboard projections.
import https from 'node:https';

const TIMEOUT_MS = 10_000;
const MIN_COOLDOWN_MS = 60_000;
const MAX_FALLBACK_MS = 60 * MIN_COOLDOWN_MS;
const MAX_SERVER_WAIT_MS = 24 * MAX_FALLBACK_MS;
const QUOTA_RESERVE = 6;
const ENDPOINT = /^repos\/([A-Za-z0-9][A-Za-z0-9_.-]{0,98})\/([A-Za-z0-9._-]{1,100})\/(issues\?state=open&per_page=100|milestones\?state=all&per_page=100|pulls\/[1-9]\d{0,8}(?:\/reviews\?per_page=100|\/files\?per_page=100)?)$/;
const CONTENT = /^repos\/([A-Za-z0-9][A-Za-z0-9_.-]{0,98})\/([A-Za-z0-9._-]{1,100})\/contents\/([A-Za-z0-9._/-]+)\?ref=[a-f0-9]{40}$/;
const DEFAULT_INTENT = /^openspec\/changes\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/intent\.md$/;
const REASONS = new Set(['rate-limited', 'auth-failed', 'unavailable']);

export class GithubTransportError extends Error {
  constructor(reason = 'unavailable') {
    super('unavailable');
    this.name = 'GithubTransportError';
    this.reason = REASONS.has(reason) ? reason : 'unavailable';
  }
}

const failed = (reason = 'unavailable') => new GithubTransportError(reason);

function seconds(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const digits = value.replace(/^0+/, '') || '0';
  // Saturate before conversion so even an arbitrarily long header stays finite.
  if (digits.length > 15) return Number.MAX_SAFE_INTEGER;
  const number = Number(digits);
  return Math.min(number * 1000, Number.MAX_SAFE_INTEGER);
}

function remaining(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function createGithubTransport(repositories, intentPattern = DEFAULT_INTENT) {
  const scope = new Set(repositories.map(name => name.toLowerCase()));
  // A dedicated agent forces TLS certificate verification even if the process
  // inherited NODE_TLS_REJECT_UNAUTHORIZED=0.
  const agent = new https.Agent({ rejectUnauthorized: true });
  let blockedUntil = 0;
  let consecutiveLimits = 0;

  function cooldown(headers, fallback) {
    const now = Date.now();
    let wait = fallback;
    const retry = headers['retry-after'];
    if (typeof retry === 'string') {
      const relative = seconds(retry);
      const absolute = relative === null ? Date.parse(retry) - now : relative;
      if (Number.isFinite(absolute) && absolute > 0) wait = Math.max(wait, absolute);
    }
    const reset = seconds(headers['x-ratelimit-reset']);
    if (reset !== null && reset - now > 0) wait = Math.max(wait, reset - now);
    blockedUntil = Math.max(blockedUntil, performance.now() + Math.min(wait, MAX_SERVER_WAIT_MS));
  }

  function noteRateLimit(headers) {
    consecutiveLimits = Math.min(consecutiveLimits + 1, 7);
    const fallback = Math.min(MIN_COOLDOWN_MS * (2 ** (consecutiveLimits - 1)), MAX_FALLBACK_MS);
    cooldown(headers, fallback);
  }

  function noteSuccess(headers) {
    consecutiveLimits = 0;
    const left = remaining(headers['x-ratelimit-remaining']);
    if (left !== null && left <= QUOTA_RESERVE) cooldown(headers, MIN_COOLDOWN_MS);
  }

  return function get(args, limit) {
    if (performance.now() < blockedUntil) return Promise.reject(failed('rate-limited'));
    const [command, path, hostnameFlag, hostname, ...rest] = args;
    const content = typeof path === 'string' ? CONTENT.exec(path) : null;
    const validContent = content && intentPattern?.test(content[3]) &&
      content[3].split('/').every(segment => segment !== '.' && segment !== '..' && segment !== '');
    const match = typeof path === 'string' ? ENDPOINT.exec(path) || (validContent ? content : null) : null;
    const diff = rest.length === 2 && rest[0] === '-H' && rest[1] === 'Accept: application/vnd.github.v3.diff';
    if (command !== 'api' || hostnameFlag !== '--hostname' || hostname !== 'github.com' ||
        !match || ['.', '..'].includes(match[2]) || !scope.has(`${match[1]}/${match[2]}`.toLowerCase()) ||
        (rest.length !== 0 && !diff) || !Number.isSafeInteger(limit) || limit < 1) {
      return Promise.reject(failed());
    }
    const parsed = new URL(`/${path}`, 'https://api.github.com');
    if (parsed.origin !== 'https://api.github.com' || parsed.username || parsed.password || parsed.hash) {
      return Promise.reject(failed());
    }
    const headers = { 'user-agent': 'garden-hub-dashboard',
      accept: diff ? 'application/vnd.github.v3.diff' : 'application/vnd.github+json',
      'accept-encoding': 'identity' };
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (token) headers.authorization = `Bearer ${token}`;
    return new Promise((resolve, reject) => {
      let request, response, done = false, ended = false, bytes = 0;
      const chunks = [];
      const timer = setTimeout(() => finish(failed()), TIMEOUT_MS);
      function finish(error, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (error) {
          response?.destroy();
          request?.destroy();
          reject(error instanceof GithubTransportError ? error : failed());
        } else resolve(value);
      }
      function complete(truncated) {
        if (done) return;
        try {
          const text = new TextDecoder('utf-8', { fatal: true })
            .decode(Buffer.concat(chunks, bytes), { stream: truncated });
          const linkPresent = response.headers.link !== undefined;
          if (!truncated) noteSuccess(response.headers);
          finish(null, { text, truncated, linkPresent });
          // Mark completion before destroying: abort/close may fire synchronously.
          if (truncated) { response.destroy(); request.destroy(); }
        } catch { finish(failed()); }
      }
      try {
        request = https.request({ protocol: 'https:', hostname: 'api.github.com', port: 443,
          method: 'GET', path: parsed.pathname + parsed.search, headers, agent }, res => {
          response = res;
          res.on('error', () => finish(failed()));
          res.on('aborted', () => finish(failed()));
          res.on('close', () => { if (!ended) finish(failed()); });
          if (res.statusCode === 429 || (res.statusCode === 403 &&
              (remaining(res.headers['x-ratelimit-remaining']) === 0 || res.headers['retry-after'] !== undefined))) {
            noteRateLimit(res.headers);
            finish(failed('rate-limited'));
            return;
          }
          if (res.statusCode === 401) {
            finish(failed('auth-failed'));
            return;
          }
          const encoding = res.headers['content-encoding'];
          if (res.statusCode !== 200 || res.headers['content-range'] !== undefined ||
              (encoding !== undefined && (typeof encoding !== 'string' || encoding.toLowerCase().trim() !== 'identity'))) {
            finish(failed());
            return;
          }
          res.on('data', chunk => {
            if (done) return;
            const room = limit - bytes;
            if (room > 0) {
              const part = chunk.subarray(0, room);
              chunks.push(part);
              bytes += part.length;
            }
            if (chunk.length > room) {
              if (diff) complete(true); else finish(failed());
            }
          });
          res.once('end', () => {
            if (done) return;
            ended = true;
            if (!res.complete) return finish(failed());
            complete(false);
          });
        });
        request.on('error', () => finish(failed()));
        request.end();
      } catch { finish(failed()); }
    });
  };
}
