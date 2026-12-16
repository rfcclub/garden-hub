// ghub-dashboard-mail - owner inbox and chat service over ghub-mcp-store.
//
// Reuses ghub-mcp-store.mjs for all mail messages and acknowledgements and
// protects writes with #23 command-id idempotency backed by a private receipt
// ledger (<mailDir>/owner-mail-receipts.json, mode 0o600). Message bodies,
// prompt text, and credentials are never stored in receipts or ledger entries.
//
// Delivery states are strictly evidence-backed:
//   - 'queued'          (mail-store record exists)
//   - 'acknowledged'    (acknowledgement file exists for recipient)
//   - 'prompt-accepted' (linked transport receipt with stopReason)
//   - 'failed'          (linked transport receipt reporting failure)
//   - 'unknown'         (corrupt acknowledgement file)
// 'delivered' and 'answered' are never claimed and are explicitly listed in
// unavailable_states.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStore } from './ghub-mcp-store.mjs';
import { assertCommandId, receiptFor, TransportHostError } from './ghub-transport-host.mjs';

const LEDGER_FILE = 'owner-mail-receipts.json';
const LEDGER_VERSION = 1;
const MAX_BODY_CHARS = 20_000;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
export const UNAVAILABLE_DELIVERY_STATES = Object.freeze(['delivered', 'answered']);

export class DashboardMailError extends Error {
  constructor(status, message, reason = null) {
    super(message);
    this.name = 'DashboardMailError';
    this.status = status;
    this.reason = reason;
  }
}

function fail(status, message, reason = null) {
  throw new DashboardMailError(status, message, reason);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function assertSafeId(value, field, reason) {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || value.includes('..')) {
    fail(400, `Invalid ${field}`, reason);
  }
  if (Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
    fail(400, `Invalid ${field}`, reason);
  }
  return value;
}

function validateCommandId(value) {
  try {
    return assertCommandId(value);
  } catch (error) {
    if (error instanceof TransportHostError) {
      fail(400, error.message, 'invalid-command-id');
    }
    throw error;
  }
}

function validateLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    fail(400, 'Invalid limit', 'invalid-limit');
  }
  return limit;
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor, requiredKeys) {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor)) {
    fail(400, 'Invalid cursor', 'invalid-cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    fail(400, 'Invalid cursor', 'invalid-cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(400, 'Invalid cursor', 'invalid-cursor');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== requiredKeys.length) {
    fail(400, 'Invalid cursor', 'invalid-cursor');
  }
  for (const key of requiredKeys) {
    if (typeof parsed[key] !== 'string' || parsed[key] === '') {
      fail(400, 'Invalid cursor', 'invalid-cursor');
    }
  }
  return parsed;
}

function readLedgerFile(path) {
  if (!existsSync(path)) return { missing: true };
  try {
    const raw = readFileSync(path, 'utf8');
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return { corrupt: true };
    }
    if (stored.version !== LEDGER_VERSION) return { corrupt: true };
    if (!stored.entries || typeof stored.entries !== 'object' || Array.isArray(stored.entries)) {
      return { corrupt: true };
    }
    return stored;
  } catch {
    return { corrupt: true };
  }
}

function computePayloadHash({ to, body, threadId, replyTo }) {
  return createHash('sha256')
    .update(JSON.stringify({
      to,
      body,
      threadId: threadId ?? null,
      replyTo: replyTo ?? null,
    }))
    .digest('hex');
}

function readTransportReceipts(transportHost) {
  if (!transportHost || typeof transportHost.listReceipts !== 'function') return [];
  try {
    const result = transportHost.listReceipts();
    if (result && result.source === 'available' && Array.isArray(result.receipts)) {
      return result.receipts;
    }
  } catch {
    // Transport host may be unconfigured or temporarily unreadable.
  }
  return [];
}

function findLinkedTransportReceipt(messageId, receipts) {
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== 'object') continue;
    if (receipt.type !== 'session-prompt') continue;
    const outcome = receipt.outcome;
    if (
      (outcome && typeof outcome === 'object' && outcome.message_id === messageId)
      || receipt.command_id === messageId
      || receipt.command_id === `mail-${messageId}`
    ) {
      return receipt;
    }
  }
  return null;
}

export function createDashboardMail({
  mailDir,
  actor = 'owner',
  peers = [],
  transportHost = null,
  now = () => new Date(),
} = {}) {
  const normalizedActor = typeof actor === 'string' ? actor.trim() : '';
  if (normalizedActor === '') {
    throw new Error('actor must be a non-empty string');
  }
  if (!Array.isArray(peers) || !peers.every((peer) => typeof peer === 'string' && peer.trim() !== '')) {
    throw new Error('peers must be an array of non-empty actor names');
  }

  if (mailDir === undefined || mailDir === null || (typeof mailDir === 'string' && mailDir.trim() === '')) {
    const unavailable = () => fail(503, 'Mail store unavailable', 'mail-unavailable');
    return {
      configured: false,
      actor: normalizedActor,
      peers: [],
      listPeers: unavailable,
      send: async () => unavailable(),
      sendMessage: async () => unavailable(),
      listThreads: unavailable,
      getThreadHistory: unavailable,
      getReceipt: unavailable,
    };
  }

  if (typeof mailDir !== 'string') {
    throw new Error('mailDir must be a non-empty string');
  }
  const normalizedMailDir = mailDir.trim();

  const peerSet = new Set(peers.map((peer) => peer.trim()));
  peerSet.add(normalizedActor);
  const recipientPeers = [...peerSet].filter((peer) => peer !== normalizedActor);

  const store = createStore({
    root: normalizedMailDir,
    actor: normalizedActor,
    peers: [...peerSet],
    now,
  });

  function clockIso() {
    const value = typeof now === 'function' ? now() : now;
    const instant = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(instant)) fail(500, 'Mail clock is invalid', 'clock-invalid');
    return new Date(instant).toISOString();
  }

  function ledgerPath() {
    return join(normalizedMailDir, LEDGER_FILE);
  }

  function loadLedger() {
    const state = readLedgerFile(ledgerPath());
    if (state.corrupt) fail(503, 'Mail receipt ledger unavailable', 'ledger-corrupt');
    if (state.missing) return { version: LEDGER_VERSION, entries: {} };
    return state;
  }

  function saveLedger(state) {
    ensureDir(normalizedMailDir);
    writeJsonAtomically(ledgerPath(), state);
  }

  const inflight = new Map();
  let ledgerQueue = Promise.resolve();

  function withLedgerLock(fn) {
    const run = ledgerQueue.then(fn);
    ledgerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  function deliveryFor(message, transportReceipts) {
    const ack = store.readAcknowledgement(message.id, message.to);
    if (ack && ack.corrupt === true) {
      return {
        state: 'unknown',
        provenance: 'acknowledgement-file',
        observed_at: null,
      };
    }
    if (ack && typeof ack.acknowledgedAt === 'string') {
      return {
        state: 'acknowledged',
        provenance: 'acknowledgement-file',
        observed_at: ack.acknowledgedAt,
      };
    }
    const linked = findLinkedTransportReceipt(message.id, transportReceipts);
    if (linked && linked.outcome && typeof linked.outcome.stopReason === 'string' && linked.outcome.stopReason.trim() !== '') {
      const stopReason = linked.outcome.stopReason.trim();
      const isFailure = stopReason === 'failed' || stopReason === 'error';
      return {
        state: isFailure ? 'failed' : 'prompt-accepted',
        provenance: 'transport-receipt',
        observed_at: typeof linked.recorded_at === 'string' ? linked.recorded_at : null,
      };
    }
    return {
      state: 'queued',
      provenance: 'mail-store',
      observed_at: message.createdAt,
    };
  }

  function projectMessage(message, transportReceipts) {
    return {
      id: message.id,
      thread_id: message.threadId,
      from: message.from,
      to: message.to,
      body: message.body,
      created_at: message.createdAt,
      ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
      delivery: deliveryFor(message, transportReceipts),
    };
  }

  async function sendMessage({ commandId, to, body, threadId, replyTo } = {}) {
    const id = validateCommandId(commandId);

    if (typeof body !== 'string' || body.trim() === '') {
      fail(400, 'Message body must not be empty', 'empty-body');
    }
    if (body.length > MAX_BODY_CHARS) {
      fail(400, `Message body exceeds ${MAX_BODY_CHARS} characters`, 'body-too-long');
    }

    let normalizedThreadId = null;
    if (threadId !== undefined && threadId !== null) {
      normalizedThreadId = assertSafeId(threadId, 'threadId', 'invalid-thread-id');
    }

    let normalizedReplyTo = null;
    let original = null;
    if (replyTo !== undefined && replyTo !== null) {
      normalizedReplyTo = assertSafeId(replyTo, 'replyTo', 'invalid-reply-to');
      const { messages } = store.listMessages();
      const found = messages.find((message) => message.id === normalizedReplyTo) ?? null;
      if (!found || (found.from !== normalizedActor && found.to !== normalizedActor)) {
        fail(404, 'Original message not found', 'message-not-found');
      }
      original = found;
    }

    let resolvedTo;
    let resolvedThreadId;
    if (original && original.to === normalizedActor) {
      if (to !== undefined && to !== null && String(to).trim() !== '') {
        const candidate = String(to).trim();
        if (candidate === normalizedActor) {
          fail(400, 'Cannot send a message to yourself', 'self-addressed');
        }
        if (!peerSet.has(candidate)) {
          fail(400, 'Invalid recipient', 'invalid-recipient');
        }
        if (candidate !== original.from) {
          fail(400, 'Recipient does not match original message sender', 'recipient-mismatch');
        }
      }
      if (normalizedThreadId !== null && normalizedThreadId !== original.threadId) {
        fail(400, 'Thread id does not match original message', 'thread-mismatch');
      }
      resolvedTo = original.from;
      resolvedThreadId = original.threadId;
    } else if (original) {
      if (to !== undefined && to !== null && String(to).trim() !== '') {
        const candidate = String(to).trim();
        if (candidate === normalizedActor) {
          fail(400, 'Cannot send a message to yourself', 'self-addressed');
        }
        if (!peerSet.has(candidate)) {
          fail(400, 'Invalid recipient', 'invalid-recipient');
        }
        if (candidate !== original.to) {
          fail(400, 'Recipient does not match original message', 'recipient-mismatch');
        }
      }
      if (normalizedThreadId !== null && normalizedThreadId !== original.threadId) {
        fail(400, 'Thread id does not match original message', 'thread-mismatch');
      }
      resolvedTo = original.to;
      resolvedThreadId = original.threadId;
    } else {
      resolvedTo = typeof to === 'string' ? to.trim() : '';
      resolvedThreadId = normalizedThreadId;
    }

    if (resolvedTo === normalizedActor) {
      fail(400, 'Cannot send a message to yourself', 'self-addressed');
    }
    if (resolvedTo === '' || !peerSet.has(resolvedTo)) {
      fail(400, 'Invalid recipient', 'invalid-recipient');
    }

    const payloadHash = computePayloadHash({
      to: resolvedTo,
      body,
      threadId: resolvedThreadId,
      replyTo: normalizedReplyTo,
    });

    const running = inflight.get(id);
    if (running) {
      if (running.payloadHash !== payloadHash) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const receipt = await running.promise;
      return { ...receipt, duplicate: true };
    }

    const task = (async () => {
      const existing = await withLedgerLock(() => loadLedger().entries[id] ?? null);
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          fail(409, 'Command id already used with different payload', 'command-id-conflict');
        }
        return { ...existing.receipt, duplicate: true };
      }

      const msg = original && original.to === normalizedActor
        ? store.replyMessage({ messageId: original.id, body })
        : store.sendMessage({
            to: resolvedTo,
            body,
            ...(resolvedThreadId === null ? {} : { threadId: resolvedThreadId }),
            ...(normalizedReplyTo === null ? {} : { replyTo: normalizedReplyTo }),
          });

      const at = clockIso();
      const receipt = receiptFor(
        id,
        'mail-send',
        {
          message_id: msg.id,
          thread_id: msg.threadId,
          to: msg.to,
          status: 'queued',
        },
        at,
      );

      return withLedgerLock(() => {
        const state = loadLedger();
        const already = state.entries[id];
        if (already) {
          if (already.payload_hash !== payloadHash) {
            fail(409, 'Command id already used with different payload', 'command-id-conflict');
          }
          return { ...already.receipt, duplicate: true };
        }
        state.entries[id] = {
          receipt: { ...receipt },
          payload_hash: payloadHash,
        };
        saveLedger(state);
        return receipt;
      });
    })();

    inflight.set(id, { payloadHash, promise: task });
    const settled = () => { inflight.delete(id); };
    task.then(settled, settled);
    return task;
  }

  function listThreads({ limit = DEFAULT_PAGE_LIMIT, cursor = null } = {}) {
    const pageLimit = validateLimit(limit);
    const after = decodeCursor(cursor, ['latest_at', 'thread_id']);
    const { messages, dropped } = store.listMessages();
    const transportReceipts = readTransportReceipts(transportHost);

    const groups = new Map();
    for (const message of messages) {
      if (message.from !== normalizedActor && message.to !== normalizedActor) continue;
      const existing = groups.get(message.threadId);
      if (!existing) {
        groups.set(message.threadId, {
          thread_id: message.threadId,
          message_count: 1,
          latest_msg: message,
        });
      } else {
        existing.message_count += 1;
        existing.latest_msg = message;
      }
    }

    const sorted = [...groups.values()]
      .map((entry) => {
        const latest = entry.latest_msg;
        const peer = latest.from === normalizedActor ? latest.to : latest.from;
        return {
          thread_id: entry.thread_id,
          peer,
          message_count: entry.message_count,
          latest_at: latest.createdAt,
          latest_message: projectMessage(latest, transportReceipts),
        };
      })
      .sort((left, right) => right.latest_at.localeCompare(left.latest_at) || left.thread_id.localeCompare(right.thread_id));

    const filtered = after === null
      ? sorted
      : sorted.filter((thread) => {
          const cmp = thread.latest_at.localeCompare(after.latest_at);
          if (cmp < 0) return true;
          if (cmp > 0) return false;
          return thread.thread_id.localeCompare(after.thread_id) > 0;
        });

    const page = filtered.slice(0, pageLimit);
    const hasMore = filtered.length > pageLimit;
    const next = hasMore
      ? encodeCursor({
          latest_at: page[page.length - 1].latest_at,
          thread_id: page[page.length - 1].thread_id,
        })
      : null;

    const incomplete_reasons = [];
    if (next !== null) incomplete_reasons.push('paginated');
    if (dropped > 0) incomplete_reasons.push('corrupt-records');

    return {
      source: 'available',
      actor: normalizedActor,
      threads: page,
      next,
      complete: next === null && dropped === 0,
      incomplete_reasons,
      dropped,
      unavailable_states: [...UNAVAILABLE_DELIVERY_STATES],
    };
  }

  function getThreadHistory(threadId, { limit = DEFAULT_PAGE_LIMIT, cursor = null } = {}) {
    const safeThreadId = assertSafeId(threadId, 'threadId', 'invalid-thread-id');
    const pageLimit = validateLimit(limit);
    const after = decodeCursor(cursor, ['created_at', 'id']);
    const { messages, dropped } = store.listMessages();
    const transportReceipts = readTransportReceipts(transportHost);

    const threadMessages = messages.filter(
      (message) => message.threadId === safeThreadId && (message.from === normalizedActor || message.to === normalizedActor),
    );
    const filtered = after === null
      ? threadMessages
      : threadMessages.filter((message) => {
          const cmp = message.createdAt.localeCompare(after.created_at);
          if (cmp > 0) return true;
          if (cmp < 0) return false;
          return message.id.localeCompare(after.id) > 0;
        });

    const page = filtered.slice(0, pageLimit);
    const hasMore = filtered.length > pageLimit;
    const next = hasMore
      ? encodeCursor({
          created_at: page[page.length - 1].createdAt,
          id: page[page.length - 1].id,
        })
      : null;

    const incomplete_reasons = [];
    if (next !== null) incomplete_reasons.push('paginated');
    if (dropped > 0) incomplete_reasons.push('corrupt-records');

    return {
      source: 'available',
      actor: normalizedActor,
      thread_id: safeThreadId,
      messages: page.map((message) => projectMessage(message, transportReceipts)),
      next,
      complete: next === null && dropped === 0,
      incomplete_reasons,
      dropped,
      unavailable_states: [...UNAVAILABLE_DELIVERY_STATES],
    };
  }

  function getReceipt(commandId) {
    const id = validateCommandId(commandId);
    const entry = loadLedger().entries[id];
    return entry ? { ...entry.receipt } : null;
  }

  function listPeers() {
    return {
      source: 'available',
      actor: normalizedActor,
      peers: [...recipientPeers],
    };
  }

  return {
    configured: true,
    actor: normalizedActor,
    peers: [...recipientPeers],
    listPeers,
    send: sendMessage,
    sendMessage,
    listThreads,
    getThreadHistory,
    getReceipt,
  };
}
