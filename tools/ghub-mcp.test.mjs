import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStore } from './ghub-mcp-store.mjs';
import {
  evaluateMergeEligibility,
  parsePullRequestUrl,
  pollWatch,
  submitReview,
  mergePullRequest,
} from './ghub-mcp-github.mjs';
import { createGithubAppAuth, createAppJwt } from './ghub-mcp-github-app.mjs';
import { createMcpServer } from './ghub-mcp-server.mjs';
import '../tests/ghub-mcp-stdio-error-isolation/stdio-regression.node.mjs';

const SERVER = fileURLToPath(new URL('./ghub-mcp-server.mjs', import.meta.url));
const CLIENT_DOC = fileURLToPath(new URL('../docs/collaboration.md', import.meta.url));

function stateRoot() {
  return mkdtempSync(join(tmpdir(), 'garden-hub-mcp-'));
}

function store(root, actor) {
  return createStore({
    root,
    actor,
    peers: ['codex', 'claude-code'],
    now: () => new Date('2026-10-13T12:00:00.000Z'),
  });
}

test('MSG-001: a durable Codex message reaches Claude Code after it was offline', () => {
  const root = stateRoot();
  const peerA = store(root, 'codex');

  const sent = peerA.sendMessage({
    to: 'claude-code',
    body: 'Please review https://github.com/example-org/garden-hub/pull/7',
    from: 'claude-code',
  });

  assert.equal(sent.from, 'codex', 'configured actor must override a forged from');
  const claude = store(root, 'claude-code');
  assert.deepEqual(claude.inbox(), [sent]);
});

test('MSG-002: only the recipient can acknowledge a message', () => {
  const root = stateRoot();
  const peerA = store(root, 'codex');
  const sent = peerA.sendMessage({ to: 'claude-code', body: 'hello' });

  assert.throws(() => peerA.ackMessage({ messageId: sent.id }), /recipient/i);
  assert.deepEqual(store(root, 'claude-code').inbox(), [sent]);

  store(root, 'claude-code').ackMessage({ messageId: sent.id });
  assert.deepEqual(store(root, 'claude-code').inbox(), []);
});

test('MSG-003: a reply preserves the source message thread ID', () => {
  const root = stateRoot();
  const sent = store(root, 'codex').sendMessage({ to: 'claude-code', body: 'ready?' });

  const reply = store(root, 'claude-code').replyMessage({
    messageId: sent.id,
    body: 'ready',
  });

  assert.equal(reply.threadId, sent.threadId);
  assert.equal(reply.replyTo, sent.id);
  assert.deepEqual(store(root, 'codex').inbox(), [reply]);
});

test('MSG-004: message audit records an outcome but not message text', () => {
  const root = stateRoot();
  const peerA = store(root, 'codex');
  peerA.sendMessage({ to: 'claude-code', body: 'token=not-for-audit' });

  const auditPath = join(root, 'audit.jsonl');
  const lines = readFileSync(auditPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const audit = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(audit).sort(), ['action', 'actor', 'at', 'id', 'ok', 'target']);
  assert.equal(audit.actor, 'codex');
  assert.equal(audit.action, 'message_send');
  assert.equal(audit.target, 'claude-code');
  assert.doesNotMatch(readFileSync(auditPath, 'utf8'), /not-for-audit/);
});

test('MCP-002: a server actor outside the peer allowlist cannot create state', () => {
  const root = stateRoot();

  assert.throws(
    () => createStore({ root, actor: 'pretender', peers: ['codex', 'claude-code'] }),
    /not allowed/i,
  );
  assert.deepEqual(readdirSync(root), []);
});

function snapshot({
  head = 'head-a',
  base = 'base-a',
  author = 'coder',
  reviews = [],
  unresolvedThreads = 0,
} = {}) {
  return {
    repo: 'example-org/garden-hub',
    number: 7,
    url: 'https://github.com/example-org/garden-hub/pull/7',
    author,
    head,
    base,
    reviews,
    unresolvedThreads,
  };
}

test('PR-001: a new head makes an existing reviewer watch actionable again', () => {
  const root = stateRoot();
  const peerA = store(root, 'codex');
  const watch = {
    key: 'example-org/garden-hub#7:codex',
    repo: 'example-org/garden-hub',
    number: 7,
    mode: 'reviewer',
    actor: 'codex',
    lastHeadSha: 'head-a',
    approvedHeadSha: 'head-a',
    approvedBaseSha: 'base-a',
  };

  const result = pollWatch({ store: peerA, watch, snapshot: snapshot({ head: 'head-b' }) });

  assert.equal(result.state, 'needs_review');
  assert.equal(result.watch.approvedHeadSha, undefined);
  assert.equal(result.watch.approvedBaseSha, undefined);
});

test('PR-003: a reviewer matching the PR author cannot approve it', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    throw new Error(`unexpected command: ${args.join(' ')}`);
  };

  assert.throws(
    () =>
      submitReview({
        run,
        pullRequest: snapshot({ author: 'garden-agent-codex' }),
        event: 'approve',
        body: 'looks good',
        reviewer: 'garden-agent-codex',
      }),
    /author/i,
  );
  assert.deepEqual(calls, [], 'a self-approval must not reach GitHub');
});

test('PR-012: the author identity check never runs the host gh login', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return { stdout: '' };
  };

  const review = submitReview({
    run,
    pullRequest: snapshot({ author: 'garden-agent-codex' }),
    event: 'request_changes',
    body: 'please fix',
    reviewer: 'garden-agent-codex',
  });

  assert.deepEqual(review, { ok: true, event: 'REQUEST_CHANGES', reviewer: 'garden-agent-codex' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].join(' ').includes('api user'), false);
});

test('PR-013: an approval with no known reviewer identity fails closed', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return { stdout: '' };
  };

  assert.throws(
    () => submitReview({ run, pullRequest: snapshot(), event: 'approve', body: 'ok' }),
    /GHUB_MCP_GITHUB_APP_SLUG/,
  );
  assert.deepEqual(calls, []);
});

test('PR-004: an approval for an old head is rejected before merge', () => {
  const calls = [];
  const result = mergePullRequest({
    run: (args) => calls.push(args),
    watch: {
      approvedHeadSha: 'head-a',
      approvedBaseSha: 'base-a',
    },
    snapshot: snapshot({
      head: 'head-b',
      reviews: [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'head-b', submitted_at: '2026-10-13T12:00:00Z' }],
    }),
  });

  assert.deepEqual(result, { ok: false, code: 'approval_stale' });
  assert.deepEqual(calls, []);
});

test('PR-005: a changed base invalidates an already observed approval', () => {
  const result = evaluateMergeEligibility({
    watch: { approvedHeadSha: 'head-a', approvedBaseSha: 'base-a' },
    snapshot: snapshot({
      base: 'base-b',
      reviews: [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'head-a', submitted_at: '2026-10-13T12:00:00Z' }],
    }),
  });

  assert.deepEqual(result, { ok: false, code: 'base_stale' });
});

test('PR-006: eligible approval merges using the expected current head SHA', () => {
  const calls = [];
  const pr = snapshot({
    reviews: [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'head-a', submitted_at: '2026-10-13T12:00:00Z' }],
  });

  const result = mergePullRequest({
    run: (args) => {
      calls.push(args);
      return { stdout: '' };
    },
    watch: { approvedHeadSha: 'head-a', approvedBaseSha: 'base-a' },
    snapshot: pr,
  });

  assert.deepEqual(result, { ok: true, head: 'head-a' });
  assert.deepEqual(calls, [[
    'pr',
    'merge',
    pr.url,
    '--repo',
    pr.repo,
    '--merge',
    '--match-head-commit',
    'head-a',
  ]]);
});

test('PR URL parsing accepts only canonical github pull request URLs', () => {
  assert.deepEqual(parsePullRequestUrl('https://github.com/example-org/garden-hub/pull/7'), {
    repo: 'example-org/garden-hub',
    number: 7,
    url: 'https://github.com/example-org/garden-hub/pull/7',
  });
  assert.throws(() => parsePullRequestUrl('https://example.com/example-org/garden-hub/pull/7'), /GitHub PR URL/i);
});

test('MCP-001: tool arguments cannot impersonate the server actor', () => {
  const root = stateRoot();
  const server = createMcpServer({ root, actor: 'codex', peers: ['codex', 'claude-code'] });

  const reply = server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'message_send',
      arguments: { to: 'claude-code', body: 'hello', from: 'claude-code' },
    },
  });

  assert.equal(reply.result.isError, undefined);
  const message = JSON.parse(reply.result.content[0].text);
  assert.equal(message.from, 'codex');
});

test('MCP tools complete initialize and discovery without non-protocol state', () => {
  const root = stateRoot();
  const server = createMcpServer({ root, actor: 'codex', peers: ['codex', 'claude-code'] });

  const initialized = server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(initialized.result.protocolVersion, '2025-11-25');
  assert.equal(initialized.result.serverInfo.name, 'garden-hub');

  const tools = server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(
    tools.result.tools.map((tool) => tool.name),
    [
      'message_send',
      'attachment_add',
      'message_inbox',
      'message_ack',
      'message_reply',
      'github_identity',
      'pr_watch',
      'pr_create',
      'pr_poll',
      'pr_review',
      'pr_merge',
      'owner_attribution_verify',
    ],
  );
  assert.deepEqual(readdirSync(root), [], 'read-only protocol calls must not create state');
});

test('MCP-003: Codex and Claude Code servers exchange through a shared state root', () => {
  const root = stateRoot();
  const peers = ['codex', 'claude-code'];
  const peerA = createMcpServer({ root, actor: 'codex', peers });
  const claude = createMcpServer({ root, actor: 'claude-code', peers });

  peerA.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'message_send', arguments: { to: 'claude-code', body: 'review PR 7' } },
  });
  const inbox = claude.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'message_inbox', arguments: {} },
  });
  const [message] = JSON.parse(inbox.result.content[0].text);
  assert.equal(message.body, 'review PR 7');

  const acknowledgement = claude.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'message_ack', arguments: { messageId: message.id } },
  });
  assert.deepEqual(JSON.parse(acknowledgement.result.content[0].text), {
    messageId: message.id,
    actor: 'claude-code',
    acknowledged: true,
  });
});

function runStdioClient(actor, root, requests) {
  const run = spawnSync(process.execPath, [SERVER], {
    input: `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`,
    encoding: 'utf8',
    env: {
      ...process.env,
      GHUB_MCP_ACTOR: actor,
      GHUB_MCP_PEERS: 'codex,claude-code',
      GHUB_MCP_STATE_DIR: root,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('MCP-003: separate Codex and Claude Code stdio processes share a durable inbox', () => {
  const root = stateRoot();
  const peerAReplies = runStdioClient('codex', root, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'message_send', arguments: { to: 'claude-code', body: 'can you review?' } },
    },
  ]);
  assert.equal(peerAReplies[0].result.serverInfo.name, 'garden-hub');

  const claudeReplies = runStdioClient('claude-code', root, [
    { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'message_inbox', arguments: {} } },
  ]);
  const [message] = JSON.parse(claudeReplies[1].result.content[0].text);
  assert.equal(message.from, 'codex');
  assert.equal(message.body, 'can you review?');
});

test('MCP-004: one stdio batch answers every request and notifications stay silent', () => {
  const root = stateRoot();
  const replies = runStdioClient('codex', root, [
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'message_send', arguments: { to: 'claude-code', body: 'batch member' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'pr_create',
          arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Batch' },
        },
      },
    ],
  ]);

  assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3]);
  assert.ok(Array.isArray(replies[0].result.tools));
  assert.equal(JSON.parse(replies[1].result.content[0].text).to, 'claude-code');
  // An asynchronous member resolves on its own instead of swallowing its batch mates.
  assert.equal(replies[2].result.isError, true);
  assert.match(JSON.parse(replies[2].result.content[0].text).error, /not configured/i);
});

test('the collaboration doc covers both client registrations and the actor boundary', () => {
  const readme = readFileSync(CLIENT_DOC, 'utf8');
  assert.match(readme, /codex mcp add garden-hub/);
  assert.match(readme, /claude mcp add garden-hub/);
  assert.match(readme, /GHUB_MCP_ACTOR/);
  assert.match(readme, /restart/i);
  assert.match(readme, /does not distinguish one client from another/i);
  assert.match(readme, /GHUB_MCP_GITHUB_APP_ID/);
  assert.match(readme, /never fall back to the host `gh` login/i);
});

// --- GitHub App identity for write tools -------------------------------------

function appConfigured() {
  const fakeToken = 'ghs_installationtokenvalue0001';
  const calls = [];
  const githubApp = {
    describe: () => ({
      githubApp: {
        configured: true,
        appId: '1234',
        slug: 'garden-agent-codex',
        noreply: '1234+garden-agent-codex@users.noreply.github.com',
        requiredPermissions: { contents: 'write', pull_requests: 'write' },
      },
    }),
    mintToken: async ({ repo }) => {
      calls.push(repo);
      return fakeToken;
    },
  };
  return { githubApp, fakeToken, calls };
}

test('APP-001: pr_create writes with the app token and never returns it', async () => {
  const root = stateRoot();
  const { githubApp, fakeToken, calls } = appConfigured();
  const seen = [];
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp,
    github: {
      createPullRequest: (args) => {
        seen.push(args);
        return {
          repo: args.repo,
          number: 7,
          url: 'https://github.com/example-org/garden-hub/pull/7',
        };
      },
      getPullRequestSnapshot: () => snapshot(),
      mergePullRequest: () => ({ ok: true }),
      parsePullRequestUrl: () => {
        throw new Error('not used');
      },
      pollWatch: ({ store, watch, snapshot: current }) => {
        const saved = store.saveWatch({ ...watch, lastHeadSha: current.head });
        return { state: saved.state, watch: saved };
      },
      submitReview: () => ({ ok: true }),
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_create',
      arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Feature' },
    },
  });

  assert.equal(reply.result.isError, undefined);
  assert.deepEqual(calls, ['example-org/garden-hub']);
  assert.deepEqual(seen[0].env, { GH_TOKEN: fakeToken });
  assert.doesNotMatch(reply.result.content[0].text, new RegExp(fakeToken));
});

test('APP-002: a write without an app configuration fails closed and writes nothing', async () => {
  const root = stateRoot();
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp: {
      describe: () => ({ githubApp: { configured: false } }),
      mintToken: async () => {
        throw new Error('GitHub App identity is not configured for this agent');
      },
    },
    github: {
      createPullRequest: () => {
        throw new Error('a write must not run without an app token');
      },
      getPullRequestSnapshot: () => {
        throw new Error('a write must not run without an app token');
      },
      mergePullRequest: () => {
        throw new Error('a write must not run without an app token');
      },
      parsePullRequestUrl: () => {
        throw new Error('not used');
      },
      pollWatch: () => {
        throw new Error('a write must not run without an app token');
      },
      submitReview: () => {
        throw new Error('a write must not run without an app token');
      },
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_create',
      arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Feature' },
    },
  });

  assert.equal(reply.result.isError, true);
  assert.match(JSON.parse(reply.result.content[0].text).error, /not configured/i);
  assert.deepEqual(readdirSync(root), []);
});

test('APP-003: a failed write never surfaces the minted token', async () => {
  const root = stateRoot();
  const { githubApp, fakeToken } = appConfigured();
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp,
    github: {
      createPullRequest: (args) => {
        throw new Error(`gh failed with authorization: token ${args.env.GH_TOKEN}`);
      },
      getPullRequestSnapshot: () => snapshot(),
      mergePullRequest: () => ({ ok: true }),
      parsePullRequestUrl: () => {
        throw new Error('not used');
      },
      pollWatch: ({ watch }) => ({ state: 'awaiting_review', watch }),
      submitReview: () => ({ ok: true }),
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_create',
      arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Feature' },
    },
  });

  assert.equal(reply.result.isError, true);
  assert.doesNotMatch(reply.result.content[0].text, new RegExp(fakeToken));
  assert.doesNotMatch(JSON.stringify(reply), /gh[sru]_[A-Za-z0-9]{8,}/);
});

test('APP-012: pr_review uses the configured app identity instead of the host login', async () => {
  const root = stateRoot();
  const { githubApp, fakeToken } = appConfigured();
  const calls = [];
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp,
    github: {
      createPullRequest: () => {
        throw new Error('not used');
      },
      // The PR was opened by the same app the server is configured for.
      getPullRequestSnapshot: () => snapshot({ author: 'garden-agent-codex' }),
      mergePullRequest: () => ({ ok: true }),
      parsePullRequestUrl: () => ({
        repo: 'example-org/garden-hub',
        number: 7,
        url: 'https://github.com/example-org/garden-hub/pull/7',
      }),
      pollWatch: () => ({ state: 'awaiting_review' }),
      submitReview: (args) => {
        calls.push(args);
        return { ok: true, event: 'REQUEST_CHANGES', reviewer: args.reviewer };
      },
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_review',
      arguments: {
        prUrl: 'https://github.com/example-org/garden-hub/pull/7',
        event: 'request_changes',
        body: 'needs work',
      },
    },
  });

  assert.equal(reply.result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reviewer, 'garden-agent-codex');
  assert.deepEqual(calls[0].env, { GH_TOKEN: fakeToken });
  assert.doesNotMatch(JSON.stringify(reply), new RegExp(fakeToken));
});

test('APP-013: the app cannot approve its own pull request and no write happens', async () => {
  const root = stateRoot();
  const { githubApp } = appConfigured();
  const calls = [];
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp,
    github: {
      createPullRequest: () => {
        throw new Error('not used');
      },
      getPullRequestSnapshot: () => snapshot({ author: 'garden-agent-codex' }),
      mergePullRequest: () => ({ ok: true }),
      parsePullRequestUrl: () => ({
        repo: 'example-org/garden-hub',
        number: 7,
        url: 'https://github.com/example-org/garden-hub/pull/7',
      }),
      pollWatch: () => ({ state: 'awaiting_review' }),
      submitReview,
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_review',
      arguments: {
        prUrl: 'https://github.com/example-org/garden-hub/pull/7',
        event: 'approve',
        body: 'ship it',
      },
    },
  });

  assert.equal(reply.result.isError, true);
  assert.match(JSON.parse(reply.result.content[0].text).error, /author/i);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(root, 'audit.jsonl')), false, 'a refused review must not be audited');
});

test('APP-004: github_identity reports the app actor without a token', () => {
  const root = stateRoot();
  const { githubApp, fakeToken } = appConfigured();
  const server = createMcpServer({ root, actor: 'codex', peers: ['codex', 'claude-code'], githubApp });

  const reply = server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'github_identity', arguments: {} },
  });

  assert.equal(reply.result.isError, undefined);
  const identity = JSON.parse(reply.result.content[0].text);
  assert.equal(identity.actor, 'codex');
  assert.equal(identity.githubApp.configured, true);
  assert.equal(identity.githubApp.slug, 'garden-agent-codex');
  assert.doesNotMatch(JSON.stringify(identity), new RegExp(fakeToken));
  assert.deepEqual(readdirSync(root), []);
});

// --- GitHub App auth module --------------------------------------------------

function appKeyPair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  });
}

test('APP-005: the app JWT is signed with the app key and never contains a token', () => {
  const privateKey = appKeyPair();
  const jwt = createAppJwt({ appId: '1234', privateKey, now: () => 1_700_000_000_000 });
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, '1234');
  assert.equal(claims.iat, 1_699_999_940);
  assert.equal(claims.exp, 1_700_000_480);
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  assert.equal(verifier.verify(createPublicKey(privateKey), Buffer.from(signature, 'base64url'), 'base64url'), true);
  assert.doesNotMatch(jwt, /gh[sru]_[A-Za-z0-9]{8,}/);
});

test('APP-006: an agent without an app configuration refuses before any GitHub call', async () => {
  const requested = [];
  const auth = createGithubAppAuth({
    env: {},
    fetchImpl: (...args) => {
      requested.push(args);
      throw new Error('offline');
    },
  });
  assert.deepEqual(auth.describe().githubApp.configured, false);
  await assert.rejects(auth.mintToken({ repo: 'example-org/garden-hub' }), (error) => {
    assert.match(error.message, /not configured/i);
    assert.match(error.message, /GHUB_MCP_GITHUB_APP_ID/);
    assert.match(error.message, /fall back/i);
    return true;
  });
  assert.deepEqual(requested, []);
});

test('APP-007: minting names a missing installation permission and never leaks the token', () => {
  const fakeToken = 'ghs_installationtokenvalue0002';
  const responses = [
    new Response(JSON.stringify({ id: 99 }), { status: 200 }),
    new Response(JSON.stringify({ token: fakeToken, permissions: { contents: 'read' } }), { status: 200 }),
  ];
  const calls = [];
  const auth = createGithubAppAuth({
    env: {
      GHUB_MCP_GITHUB_APP_ID: '1234',
      GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem',
      GHUB_MCP_GITHUB_APP_SLUG: 'garden-agent-codex',
    },
    readFile: () => appKeyPair(),
    fetchImpl: (url, options) => {
      calls.push({ url, options });
      return Promise.resolve(responses.shift());
    },
  });

  return auth.mintToken({ repo: 'example-org/garden-hub' }).then(
    () => assert.fail('minting must fail when a permission is missing'),
    (error) => {
      assert.match(error.message, /missing a required permission/i);
      assert.match(error.message, /Contents: write/);
      assert.match(error.message, /Pull requests: write/);
      assert.doesNotMatch(error.message, new RegExp(fakeToken));
      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, 'https://api.github.com/repos/example-org/garden-hub/installation');
      assert.doesNotMatch(String(calls[0].options.headers.authorization), /gh[sru]_/);
    },
  );
});

test('APP-008: a usable installation yields a token that only the tool call sees', async () => {
  const fakeToken = 'ghs_installationtokenvalue0003';
  const responses = [
    new Response(JSON.stringify({ id: 99 }), { status: 200 }),
    new Response(
      JSON.stringify({ token: fakeToken, permissions: { contents: 'write', pull_requests: 'write' } }),
      { status: 200 },
    ),
  ];
  const auth = createGithubAppAuth({
    env: {
      GHUB_MCP_GITHUB_APP_ID: '1234',
      GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem',
    },
    readFile: () => appKeyPair(),
    fetchImpl: () => Promise.resolve(responses.shift()),
  });

  assert.equal(await auth.mintToken({ repo: 'example-org/garden-hub' }), fakeToken);
  assert.doesNotMatch(JSON.stringify(auth.describe()), new RegExp(fakeToken));
});

test('APP-009: unreachable GitHub and unreadable keys fail with an app-specific error', async () => {
  const offline = createGithubAppAuth({
    env: { GHUB_MCP_GITHUB_APP_ID: '1234', GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem' },
    readFile: () => appKeyPair(),
    fetchImpl: () => Promise.reject(new Error('connect ECONNREFUSED')),
  });
  await assert.rejects(offline.mintToken({ repo: 'example-org/garden-hub' }), /minting failed: the GitHub API is unreachable/);

  const unreadable = (code, pattern) =>
    createGithubAppAuth({
      env: { GHUB_MCP_GITHUB_APP_ID: '1234', GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem' },
      readFile: () => {
        throw Object.assign(new Error('read failed'), { code });
      },
      fetchImpl: () => Promise.reject(new Error('must not be called')),
    });

  await assert.rejects(
    unreadable('ENOENT').mintToken({ repo: 'example-org/garden-hub' }),
    (error) => {
      assert.match(error.message, /private key file for app 1234 does not exist/);
      assert.match(error.message, /GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE/);
      assert.doesNotMatch(error.message, /keys\/app\.pem|ENOENT|read failed/);
      return true;
    },
  );

  await assert.rejects(
    unreadable('EACCES').mintToken({ repo: 'example-org/garden-hub' }),
    (error) => {
      assert.match(error.message, /private key file for app 1234 is not readable \(permission denied\)/);
      assert.match(error.message, /GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE/);
      assert.doesNotMatch(error.message, /keys\/app\.pem|EACCES/);
      return true;
    },
  );

  const brokenRead = createGithubAppAuth({
    env: { GHUB_MCP_GITHUB_APP_ID: '1234', GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem' },
    readFile: () => {
      throw new Error('input/output error');
    },
    fetchImpl: () => Promise.reject(new Error('must not be called')),
  });
  await assert.rejects(brokenRead.mintToken({ repo: 'example-org/garden-hub' }), (error) => {
    assert.match(error.message, /private key file for app 1234 could not be read/);
    assert.match(error.message, /GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE/);
    assert.doesNotMatch(error.message, /keys\/app\.pem|input\/output error/);
    return true;
  });

  const emptyKey = createGithubAppAuth({
    env: { GHUB_MCP_GITHUB_APP_ID: '1234', GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE: '/keys/app.pem' },
    readFile: () => '   \n',
    fetchImpl: () => Promise.reject(new Error('must not be called')),
  });
  await assert.rejects(emptyKey.mintToken({ repo: 'example-org/garden-hub' }), (error) => {
    assert.match(error.message, /private key file for app 1234 is empty/);
    assert.match(error.message, /GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE/);
    assert.doesNotMatch(error.message, /keys\/app\.pem/);
    return true;
  });
});

test('APP-010: a stdio write without app configuration fails closed and prints no token', () => {
  const root = stateRoot();
  const replies = runStdioClient('codex', root, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'pr_create',
        arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Feature' },
      },
    },
  ]);

  assert.equal(replies[0].result.isError, true);
  const error = JSON.parse(replies[0].result.content[0].text).error;
  assert.match(error, /not configured/i);
  assert.match(error, /GHUB_MCP_GITHUB_APP_PRIVATE_KEY_FILE/);
  assert.match(error, /fall back/i);
  assert.doesNotMatch(JSON.stringify(replies), /gh[sru]_[A-Za-z0-9]{8,}/);
  assert.deepEqual(readdirSync(root), [], 'a refused write must not create watch state');
});

test('APP-011: a write result that echoes the token is scrubbed instead of returned', async () => {
  const root = stateRoot();
  const { githubApp, fakeToken } = appConfigured();
  const server = createMcpServer({
    root,
    actor: 'codex',
    peers: ['codex', 'claude-code'],
    githubApp,
    github: {
      createPullRequest: (args) => ({
        repo: 'example-org/garden-hub',
        number: 7,
        // A misbehaving runner that echoes its environment must not leak it.
        url: `https://github.com/example-org/garden-hub/pull/7?token=${args.env.GH_TOKEN}`,
      }),
      getPullRequestSnapshot: () => snapshot(),
      mergePullRequest: () => ({ ok: true }),
      parsePullRequestUrl: () => {
        throw new Error('not used');
      },
      pollWatch: ({ watch }) => ({ state: 'awaiting_review', watch }),
      submitReview: () => ({ ok: true }),
    },
  });

  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pr_create',
      arguments: { repo: 'example-org/garden-hub', head: 'feature', base: 'main', title: 'Feature' },
    },
  });

  assert.equal(reply.result.isError, true);
  assert.doesNotMatch(JSON.stringify(reply), new RegExp(fakeToken));
  assert.doesNotMatch(JSON.stringify(reply), /gh[sru]_[A-Za-z0-9]{8,}/);
});

test('OP-215-1 confirmed PR creation reports bounded activity', async () => {
  const { githubApp } = appConfigured();
  const reports = [];
  const ref = parsePullRequestUrl('https://github.com/example-org/garden-hub/pull/7');
  const server = createMcpServer({
    root: stateRoot(), actor: 'codex', peers: ['codex', 'claude-code'], githubApp,
    activityReporter: async (observation) => reports.push(observation),
    github: {
      createPullRequest: () => ref,
      getPullRequestSnapshot: () => snapshot(),
      pollWatch: () => ({ state: 'awaiting_review' }),
    },
  });
  const result = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'pr_create', arguments: { repo: ref.repo, head: 'feature', base: 'main', title: 'private title' } } });
  assert.equal(result.result.isError, undefined);
  assert.deepEqual(reports, [{ activity: 'pr_opened', state: 'working', repo: ref.repo, pr: 7 }]);
});

test('OP-215-2 guarded merge reports only matching repository evidence', () => {
  const pr = snapshot({ head: 'a'.repeat(40), reviews: [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'a'.repeat(40) }] });
  const evidence = { number: pr.number, merged: true, head: { sha: pr.head }, base: { repo: { full_name: pr.repo } }, merge_commit_sha: 'b'.repeat(40) };
  for (const [candidate, expected] of [[evidence, true], [{ ...evidence, merged: false }, false],
    [{ ...evidence, number: 99 }, false], [{ ...evidence, head: { sha: 'c'.repeat(40) } }, false],
    [{ ...evidence, base: { repo: { full_name: 'other/repo' } } }, false], [{ ...evidence, merge_commit_sha: null }, false]]) {
    const receipts = [];
    const env = { GH_TOKEN: 'synthetic' };
    const result = mergePullRequest({ watch: { approvedHeadSha: pr.head, approvedBaseSha: pr.base }, snapshot: pr, env,
      run: (args, options) => {
        assert.deepEqual(options.env, env);
        return { stdout: args[0] === 'api' ? JSON.stringify(candidate) : '' };
      }, onMergeConfirmed: (receipt) => receipts.push(receipt) });
    assert.equal(result.ok, true);
    assert.deepEqual(receipts, expected ? [{ repo: pr.repo, pr: pr.number, merge_sha: evidence.merge_commit_sha }] : []);
  }
});

test('OP-215-3 sidecar rejection preserves successful create; failed create reports nothing', async () => {
  const { githubApp } = appConfigured();
  const ref = parsePullRequestUrl('https://github.com/example-org/garden-hub/pull/7');
  let reports = 0;
  let fail = false;
  const server = createMcpServer({
    root: stateRoot(), actor: 'codex', peers: ['codex', 'claude-code'], githubApp,
    activityReporter: async () => { reports++; throw new Error('unavailable'); },
    github: { createPullRequest: () => { if (fail) throw new Error('failed write'); return ref; },
      getPullRequestSnapshot: () => snapshot(), pollWatch: () => ({ state: 'awaiting_review' }) },
  });
  const call = () => server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'pr_create', arguments: { repo: ref.repo, head: 'feature', base: 'main', title: 'Feature' } } });
  assert.equal((await call()).result.isError, undefined);
  assert.equal(reports, 1);
  fail = true;
  assert.equal((await call()).result.isError, true);
  assert.equal(reports, 1);
});

test('OP-215-4 explicit socket receives the actual HTTP observation', async () => {
  const { createServer } = await import('node:http');
  const { rmSync } = await import('node:fs');
  const { createActivityReporter } = await import('./ghub-mcp-activity.mjs');
  const dir = mkdtempSync('/tmp/ghub-op-');
  const socket = join(dir, 's');
  const requests = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200).end();
  });
  try {
    await new Promise((resolve) => http.listen(socket, resolve));
    const ref = parsePullRequestUrl('https://github.com/example-org/garden-hub/pull/7');
    const server = createMcpServer({
      root: stateRoot(), actor: 'codex', peers: ['codex', 'claude-code'], githubApp: appConfigured().githubApp,
      activityReporter: createActivityReporter(socket),
      github: { createPullRequest: () => ref, getPullRequestSnapshot: () => snapshot(), pollWatch: () => ({ state: 'awaiting_review' }) },
    });
    const result = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'pr_create', arguments: { repo: ref.repo, head: 'feature', base: 'main', title: 'title' } } });
    assert.equal(result.result.isError, undefined);
    assert.deepEqual(requests, [{ path: '/activity', method: 'POST', body: { activity: 'pr_opened', state: 'working', repo: ref.repo, pr: 7 } }]);
    assert.equal(createActivityReporter(undefined), undefined);
    await assert.rejects(createActivityReporter(join(dir, 'missing'))({ activity: 'merged' }));
  } finally {
    await new Promise((resolve) => http.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OP-215-5 MCP merge projects confirmed receipt and ignores failed merge', async () => {
  const ref = parsePullRequestUrl('https://github.com/example-org/garden-hub/pull/7');
  const reports = [];
  let eligible = true;
  const server = createMcpServer({
    root: stateRoot(), actor: 'codex', peers: ['codex', 'claude-code'], githubApp: appConfigured().githubApp,
    activityReporter: async (observation) => reports.push(observation),
    github: {
      parsePullRequestUrl,
      getPullRequestSnapshot: () => snapshot(),
      pollWatch: ({ store, watch }) => { store.saveWatch(watch); return {}; },
      mergePullRequest: ({ onMergeConfirmed }) => {
        if (eligible) onMergeConfirmed({ repo: ref.repo, pr: 7, merge_sha: 'b'.repeat(40) });
        return { ok: eligible };
      },
    },
  });
  const call = (name, args) => server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { prUrl: ref.url, ...args } } });
  await call('pr_watch', { mode: 'author' });
  assert.equal((await call('pr_merge')).result.isError, undefined);
  assert.deepEqual(reports, [{ activity: 'merged', state: 'completed', repo: ref.repo, pr: 7, merge_sha: 'b'.repeat(40) }]);
  eligible = false;
  await call('pr_merge');
  assert.equal(reports.length, 1);
});
