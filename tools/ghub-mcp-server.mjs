#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, watch } from 'node:fs';

import { createActivityReporter } from './ghub-mcp-activity.mjs';
import { createStore } from './ghub-mcp-store.mjs';
import { createAttachmentStore, referencedAttachmentIds } from './ghub-attachments.mjs';
import { randomUUID } from 'node:crypto';
import { createGithubAppAuth } from './ghub-mcp-github-app.mjs';
import {
  CLAUDE_CHANNEL_CAPABILITY,
  bindDropDirectory,
  CODEX_TRUST_ENV,
  createDropWakePublisher,
  createWakePublisher,
  isTrustedCodexServer,
  resolveWakeAdapter,
  SERVER_NAME,
  WAKE_CAPABILITY,
  WAKE_MODES,
} from './ghub-mcp-wake.mjs';
import {
  createPullRequest,
  getPullRequestSnapshot,
  mergePullRequest,
  parsePullRequestUrl,
  pollWatch,
  submitReview,
} from './ghub-mcp-github.mjs';

const PROTOCOL_VERSION = '2025-11-25';

const tools = [
  {
    name: 'message_send',
    description: 'Send a durable threaded message to the configured peer.',
    inputSchema: {
      type: 'object',
      required: ['to', 'body'],
      properties: {
        to: { type: 'string', enum: ['codex', 'claude-code'] },
        body: { type: 'string' },
        threadId: { type: 'string' },
      },
    },
  },
  {
    name: 'attachment_add',
    description: 'Copy a local file into the hub attachment store and return its attachment id. Put [attachment:<id>] in a message body to show the file to the owner. An id binds to the first message that references it.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' } },
    },
  },
  {
    name: 'message_inbox',
    description: 'Read unacknowledged messages addressed to this configured actor.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'message_ack',
    description: 'Acknowledge one message addressed to this configured actor.',
    inputSchema: {
      type: 'object',
      required: ['messageId'],
      properties: { messageId: { type: 'string' } },
    },
  },
  {
    name: 'message_reply',
    description: 'Reply to an inbox message, preserving its thread ID.',
    inputSchema: {
      type: 'object',
      required: ['messageId', 'body'],
      properties: { messageId: { type: 'string' }, body: { type: 'string' } },
    },
  },
  {
    name: 'github_identity',
    description:
      'Report which GitHub App identity write tools will use for this agent. Read-only; never returns a token.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'pr_watch',
    description: 'Durably watch a GitHub PR as its author or reviewer and return the current state.',
    inputSchema: {
      type: 'object',
      required: ['prUrl', 'mode'],
      properties: {
        prUrl: { type: 'string' },
        mode: { type: 'string', enum: ['author', 'reviewer'] },
      },
    },
  },
  {
    name: 'pr_create',
    description: 'Create a GitHub PR as the configured GitHub App and immediately start an author watch.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'head', 'base', 'title'],
      properties: {
        repo: { type: 'string' },
        head: { type: 'string' },
        base: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
    },
  },
  {
    name: 'pr_poll',
    description: 'Refresh one durable PR watch and report the next safe action.',
    inputSchema: {
      type: 'object',
      required: ['prUrl'],
      properties: { prUrl: { type: 'string' } },
    },
  },
  {
    name: 'pr_review',
    description: 'Submit a comment, change request, or approval as the configured GitHub App.',
    inputSchema: {
      type: 'object',
      required: ['prUrl', 'event'],
      properties: {
        prUrl: { type: 'string' },
        event: { type: 'string', enum: ['comment', 'request_changes', 'approve'] },
        body: { type: 'string' },
      },
    },
  },
  {
    name: 'pr_merge',
    description: 'Merge only after a freshly verified current-head/current-base non-author approval.',
    inputSchema: {
      type: 'object',
      required: ['prUrl'],
      properties: { prUrl: { type: 'string' } },
    },
  },
  {
    name: 'owner_attribution_verify',
    description:
      'Check whether a relayed instruction has a verified owner attestation. Missing, invalid, unavailable, or unverifiable proof returns { verified: false }; caller-supplied verification fields are never trusted.',
    inputSchema: {
      type: 'object',
      required: ['instruction'],
      properties: {
        instruction: { type: 'string' },
        token: { type: 'string' },
        action: { type: 'object' },
      },
    },
  },
];

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

function protocolError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function textResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function watchKey(ref, actor) {
  return `${ref.repo}#${ref.number}:${actor}`;
}

export function createMcpServer({
  root = process.env.GHUB_MCP_STATE_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', '.garden-hub-mcp'),
  actor = process.env.GHUB_MCP_ACTOR,
  peers = (process.env.GHUB_MCP_PEERS || 'codex,claude-code').split(',').filter(Boolean),
  wakeAdapter = process.env.GHUB_MCP_WAKE_ADAPTER,
  wakeDropDir = process.env.GHUB_MCP_WAKE_DROP_DIR,
  serverName = process.env.GHUB_MCP_SERVER_NAME || SERVER_NAME,
  trustedCodexServer = process.env[CODEX_TRUST_ENV],
  emitNotification = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`),
  onWakeError = (error) => process.stderr.write(`garden-hub wake failed: ${error.message}\n`),
  watchDirectory = watch,
  dropFileOps,
  dropTempToken,
  githubApp,
  ownerAttributionVerifier,
  activityReporter = createActivityReporter(process.env.MESH_SIDECAR_SOCKET),
  github = {
    createPullRequest,
    getPullRequestSnapshot,
    mergePullRequest,
    parsePullRequestUrl,
    pollWatch,
    submitReview,
  },
} = {}) {
  const wakeMode = wakeAdapter || 'auto';
  if (!WAKE_MODES.includes(wakeMode)) {
    throw new Error(`GHUB_MCP_WAKE_ADAPTER must be one of ${WAKE_MODES.join(', ')}, or empty for auto`);
  }
  const store = createStore({ root, actor, peers });
  const attachments = createAttachmentStore({ dir: join(root, 'attachments') });

  // A body that references [attachment:<id>] binds each id to the message it
  // creates. A second message that references a bound id is refused.
  function sendWithAttachments(body, send) {
    const ids = referencedAttachmentIds(body);
    if (ids.length === 0) return send();
    const owner = `mcp-${randomUUID()}`;
    attachments.claim(ids, owner);
    let sent;
    try {
      sent = send();
    } catch (error) {
      attachments.release(ids, owner);
      throw error;
    }
    attachments.finalize(ids, owner, sent.id);
    return sent;
  }
  let appAuthInstance;
  function appAuth() {
    appAuthInstance ??= githubApp ?? createGithubAppAuth();
    return appAuthInstance;
  }
  let adapter = '';
  let negotiated = false;
  let initialized = false;
  let watcher;
  let dropBinding;
  let publishDrop;
  let dropFailed = false;
  let closed = false;
  const publish = createWakePublisher({ inbox: store.inbox, emit: emitNotification, adapter: () => adapter });
  function disableDrop(error) {
    if (dropFailed) return;
    dropFailed = true;
    watcher?.close();
    onWakeError(error);
  }
  function scan() {
    if (closed || (adapter === 'drop' && dropFailed)) return;
    try {
      if (adapter === 'drop') publishDrop?.();
      else publish();
    } catch (error) {
      if (adapter === 'drop') disableDrop(error);
      else onWakeError(error);
    }
  }
  function startWake() {
    if (!negotiated || initialized || closed) return;
    initialized = true;
    const messagesDir = join(root, 'messages');
    try {
      if (adapter === 'drop') {
        dropBinding = bindDropDirectory(root, wakeDropDir);
        watcher = watchDirectory(dropBinding.messages, scan);
        watcher.on('error', disableDrop);
        publishDrop = createDropWakePublisher({ binding: dropBinding, inbox: store.inbox, onError: onWakeError, fileOps: dropFileOps, tempToken: dropTempToken });
        scan();
        return;
      }
      mkdirSync(messagesDir, { recursive: true, mode: 0o700 });
      watcher = watchDirectory(messagesDir, scan);
      watcher.on('error', onWakeError);
      scan();
    } catch (error) {
      if (adapter === 'drop') disableDrop(error);
      else onWakeError(error);
    }
  }
  function close() {
    closed = true;
    watcher?.close();
  }

  function snapshotFor(ref) {
    return github.getPullRequestSnapshot({ pullRequest: ref });
  }

  function ensureWatch(ref) {
    const watch = store.loadWatch(watchKey(ref, actor));
    if (!watch) throw new Error('PR is not watched by this actor; call pr_watch first');
    return watch;
  }

  async function withAppToken(ref, write) {
    if (typeof ref.repo !== 'string' || ref.repo.trim() === '') {
      throw new Error('repo is required');
    }
    // The token exists only inside this call: it is never returned, logged or
    // stored, and both the result and any error are scrubbed of it.
    const token = await appAuth().mintToken({ repo: ref.repo });
    const redact = (value) => String(value).split(token).join('[redacted]');
    let written;
    try {
      written = await write({ GH_TOKEN: token });
    } catch (error) {
      throw new Error(redact(error?.message ?? error));
    }
    if (redact(JSON.stringify(written)) !== JSON.stringify(written)) {
      throw new Error('the GitHub write result contained a credential and was discarded');
    }
    return written;
  }

  async function reportActivity(activity, state, ref) {
    if (!activityReporter || typeof ref.repo !== 'string' ||
        !/^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(ref.repo) ||
        !Number.isSafeInteger(ref.pr) || ref.pr < 1) return;
    try {
      const evidence = /^[0-9a-f]{40}$/.test(ref.merge_sha ?? "") ? { merge_sha: ref.merge_sha } : {};
      await activityReporter({ activity, state, repo: ref.repo, pr: ref.pr, ...evidence });
    } catch {
      // Reporting must not change the operation outcome.
    }
  }

  function callTool(name, args = {}) {
    switch (name) {
      case 'message_send':
        return sendWithAttachments(args.body, () => store.sendMessage(args));
      case 'attachment_add': {
        const stored = attachments.addFromPath(args.path);
        return { ...stored, reference: `[attachment:${stored.id}]` };
      }
      case 'message_inbox':
        return store.inbox();
      case 'message_ack': {
        const acknowledged = store.ackMessage(args);
        if (adapter === 'drop' && initialized && !dropFailed) scan();
        return acknowledged;
      }
      case 'message_reply':
        return sendWithAttachments(args.body, () => store.replyMessage(args));
      case 'pr_watch': {
        if (!['author', 'reviewer'].includes(args.mode)) throw new Error('mode must be author or reviewer');
        const ref = github.parsePullRequestUrl(args.prUrl);
        const existing = store.loadWatch(watchKey(ref, actor));
        const watch = existing ?? {
          key: watchKey(ref, actor),
          repo: ref.repo,
          number: ref.number,
          url: ref.url,
          actor,
          mode: args.mode,
          createdAt: new Date().toISOString(),
        };
        return github.pollWatch({ store, watch, snapshot: snapshotFor(ref) });
      }
      case 'github_identity':
        return { actor, ...appAuth().describe() };
      case 'pr_create': {
        const repo = args.repo;
        return withAppToken({ repo }, async (env) => {
          const ref = github.createPullRequest({ ...args, env });
          if (typeof repo === 'string' && ref.repo?.toLowerCase() === repo.toLowerCase()) {
            await reportActivity('pr_opened', 'working', { repo: ref.repo, pr: ref.number });
          }
          const watch = {
            key: watchKey(ref, actor),
            repo: ref.repo,
            number: ref.number,
            url: ref.url,
            actor,
            mode: 'author',
            createdAt: new Date().toISOString(),
          };
          return github.pollWatch({ store, watch, snapshot: snapshotFor(ref) });
        });
      }
      case 'pr_poll': {
        const ref = github.parsePullRequestUrl(args.prUrl);
        return github.pollWatch({ store, watch: ensureWatch(ref), snapshot: snapshotFor(ref) });
      }
      case 'pr_review': {
        const ref = github.parsePullRequestUrl(args.prUrl);
        // The reviewer identity is the configured App, never the host `gh` login.
        const reviewer = appAuth().describe()?.githubApp?.slug;
        return withAppToken(ref, async (env) => {
          const review = github.submitReview({
            pullRequest: snapshotFor(ref),
            event: args.event,
            body: args.body,
            env,
            reviewer,
          });
          store.audit('pr_review', `${ref.repo}#${ref.number}`);
          return review;
        });
      }
      case 'pr_merge': {
        const ref = github.parsePullRequestUrl(args.prUrl);
        return withAppToken(ref, async (env) => {
          let receipt;
          const merged = github.mergePullRequest({
            watch: ensureWatch(ref),
            snapshot: snapshotFor(ref),
            env,
            ...(activityReporter ? { onMergeConfirmed: (value) => { receipt = value; } } : {}),
          });
          if (merged.ok && receipt) await reportActivity('merged', 'completed', receipt);
          store.audit('pr_merge', `${ref.repo}#${ref.number}`, merged.ok);
          return merged;
        });
      }
      case 'owner_attribution_verify': {
        // Fail closed: absent, malformed, forged, unavailable, or unverifiable
        // proof is an unverified result, never a tool error and never trusted
        // from caller-supplied fields such as verified/ownerVerified.
        if (typeof args?.instruction !== 'string') {
          return { verified: false };
        }
        if (typeof ownerAttributionVerifier !== 'function') {
          return { verified: false };
        }
        return Promise.resolve()
          .then(() => ownerAttributionVerifier({
            actor,
            instruction: args.instruction,
            token: args.token,
            action: args.action,
          }))
          .then(
            (outcome) => ({ verified: outcome?.verified === true }),
            () => ({ verified: false }),
          );
      }
      default:
        throw new Error(`unknown tool "${name}"`);
    }
  }

  function handle(request) {
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return protocolError(request?.id, -32600, 'invalid JSON-RPC request');
    }
    const { id, method, params } = request;
    if (method === 'notifications/initialized') {
      startWake();
      return undefined;
    }
    if (method === 'initialize') {
      adapter = resolveWakeAdapter(wakeMode, params, wakeDropDir);
      // codex/user-input is native ingress: fail closed unless the operator explicitly
      // opted in to this exact advertised server name.
      if (adapter === 'codex' && !isTrustedCodexServer(serverName, trustedCodexServer)) adapter = '';
      negotiated = Boolean(adapter);
      // Forced common advertises the capability even when the client did not negotiate it.
      const advertised = adapter === 'drop' ? '' : (adapter || (wakeMode === 'common' ? 'common' : ''));
      return result(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: {},
          ...(advertised ? { experimental: {
            [WAKE_CAPABILITY]: { version: 1 },
            ...(adapter === 'claude' ? { [CLAUDE_CHANNEL_CAPABILITY]: {} } : {}),
          } } : {}),
        },
        serverInfo: { name: serverName, version: '0.1.0' },
      });
    }
    if (method === 'tools/list') return result(id, { tools });
    if (method === 'tools/call') {
      let value;
      try {
        value = callTool(params?.name, params?.arguments);
      } catch (error) {
        return result(id, textResult({ error: error.message }, true));
      }
      if (value && typeof value.then === 'function') {
        return value.then(
          (resolved) => result(id, textResult(resolved)),
          (error) => result(id, textResult({ error: error.message }, true)),
        );
      }
      return result(id, textResult(value));
    }
    return protocolError(id, -32601, `method not found: ${method}`);
  }

  return { actor, handle, tools, close };
}

export function runStdio(server = createMcpServer()) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('close', () => server.close());
  // Notifications resolve to undefined and must write nothing; every other response,
  // synchronous or asynchronous, is written once it is available.
  const send = (value) => {
    if (value === undefined) return;
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  const dispatch = (request) => {
    const fail = () => request !== null && typeof request === 'object' &&
      Object.hasOwn(request, 'id')
      ? protocolError(request.id, -32603, 'Internal error')
      : undefined;
    try {
      return Promise.resolve(server.handle(request)).catch(fail);
    } catch {
      return Promise.resolve(fail());
    }
  };
  lines.on('line', (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send(protocolError(null, -32700, 'parse error'));
      return;
    }
    if (Array.isArray(request)) {
      Promise.all(request.map((member) => dispatch(member))).then((responses) => {
        for (const response of responses) send(response);
      });
      return;
    }
    dispatch(request).then(send);
  });
}

function isMainInvocation() {
  return process.argv[1] === fileURLToPath(import.meta.url);
}

if (isMainInvocation()) {
  try {
    runStdio();
  } catch (error) {
    process.stderr.write(`garden-hub MCP failed to start: ${error.message}\n`);
    process.exitCode = 1;
  }
}
