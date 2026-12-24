// The dashboard's only GitHub write: put the approval label on one issue the owner listed.
import https from 'node:https';

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1024 * 1024;

export class ApproveError extends Error {
  constructor(reason = 'unavailable') { super('unavailable'); this.reason = reason; }
}

// Twin of ghub-approve-rules.ts (the proven rule). Flags: >= 1 means true.
export function mayApprove(open, pullRequest, approved, parked, requested, unchanged) {
  if (open < 1) return 0;
  if (pullRequest >= 1) return 0;
  if (approved >= 1) return 0;
  if (parked >= 1) return 0;
  if (requested < 1) return 0;
  if (unchanged < 1) return 0;
  return 1;
}

function refusal(flags) {
  if (!flags.open) return 'closed';
  if (flags.pullRequest) return 'pull-request';
  if (flags.approved) return 'already-approved';
  if (flags.parked) return 'parked';
  if (!flags.requested) return 'not-requested';
  return 'changed';
}

export function httpsRequest({ method, path, body }) {
  return new Promise((resolve, reject) => {
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (!token) return reject(new ApproveError('auth-failed'));
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { 'user-agent': 'garden-hub-dashboard', accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`, 'accept-encoding': 'identity' };
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
    const request = https.request({ protocol: 'https:', hostname: 'api.github.com', port: 443, method, path, headers,
      rejectUnauthorized: true, signal: AbortSignal.timeout(TIMEOUT_MS) }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { request.destroy(); reject(new ApproveError()); } else chunks.push(chunk);
      });
      response.on('error', () => reject(new ApproveError()));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', () => reject(new ApproveError()));
    request.end(payload ?? undefined);
  });
}

export function createGithubApprover({ repositories, labels, request = httpsRequest }) {
  const scope = new Map(repositories
    .filter(name => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,98}\/[A-Za-z0-9._-]{1,100}$/.test(name)
      && !['.', '..'].includes(name.split('/')[1]))
    .map(name => [name.toLowerCase(), name]));

  async function call(method, path, body) {
    const response = await request({ method, path, body });
    if (response.status === 401) throw new ApproveError('auth-failed');
    if (response.status === 403 || response.status === 429) throw new ApproveError('forbidden');
    if (response.status !== 200) throw new ApproveError();
    try { return JSON.parse(response.text); } catch { throw new ApproveError(); }
  }

  return {
    has: repo => typeof repo === 'string' && scope.has(repo.toLowerCase()),
    // Reads the issue again right before writing: what the owner saw must still be what gets approved.
    async approve(repo, number, updatedAt) {
      const name = typeof repo === 'string' ? scope.get(repo.toLowerCase()) : undefined;
      if (!name || !Number.isSafeInteger(number) || number < 1 || typeof updatedAt !== 'string') throw new ApproveError('invalid');
      const path = `/repos/${name}/issues/${number}`;
      const issue = await call('GET', path);
      if (!issue || issue.number !== number || !Array.isArray(issue.labels)) throw new ApproveError();
      const names = issue.labels.map(label => String(label?.name ?? '').toLowerCase());
      const has = label => names.includes(label.toLowerCase());
      const flags = {
        open: issue.state === 'open',
        pullRequest: Object.hasOwn(issue, 'pull_request'),
        approved: has(labels.approved),
        parked: labels.skip.some(has),
        requested: [labels.requested, ...labels.also].some(has),
        unchanged: issue.updated_at === updatedAt,
      };
      if (mayApprove(...Object.values(flags).map(Number)) !== 1) return { status: 'refused', reason: refusal(flags) };
      const added = await call('POST', `${path}/labels`, { labels: [labels.approved] });
      if (!Array.isArray(added) || !added.some(label => String(label?.name ?? '').toLowerCase() === labels.approved.toLowerCase())) {
        throw new ApproveError();
      }
      return { status: 'approved' };
    },
  };
}
