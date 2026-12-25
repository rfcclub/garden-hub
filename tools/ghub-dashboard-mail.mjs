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
// Each message also carries a `stage` from the issue's vocabulary: accepted,
// delivered, read, answered, unavailable. Only 'accepted' has an evidence path,
// so that is all a message ever claims; 'delivered', 'read' and 'answered' are
// listed in unavailable_states and never returned as a stage.
//
// Fan-out (#236) sends one message per recipient, each with its own receipt
// and its own delivery state. A message is addressed to a configured peer or
// to any agent/lane worker the caller can name. Text is stored only in the
// mail store, bounded by MAX_BODY_CHARS and pruned by retention on each send;
// bodies never enter receipts, the ledger, the audit log or events.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStore } from './ghub-mcp-store.mjs';
import { assertCommandId, receiptFor, TransportHostError } from './ghub-transport-host.mjs';
import { deliveryLevel, fanoutCommand, fanoutCount } from './ghub-chat-rules.ts';

const LEDGER_FILE = 'owner-mail-receipts.json';
const LEDGER_VERSION = 1;
const MAX_BODY_CHARS = 20_000;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_FANOUT = 64;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_STORED_MESSAGES = 2000;
export const UNAVAILABLE_DELIVERY_STATES = Object.freeze(['delivered', 'read', 'answered']);
export const COLONY_RECIPIENT = '@colony';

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
  recipientProvider = null,
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxStoredMessages = DEFAULT_MAX_STORED_MESSAGES,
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
      listRecipients: unavailable,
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

  const configuredPeers = new Set(peers.map((peer) => peer.trim()));
  configuredPeers.add(normalizedActor);
  const recipientPeers = [...configuredPeers].filter((peer) => peer !== normalizedActor);

  // Recipients are the configured peers plus any agent or lane worker the
  // operator's status view currently knows about (when a provider is wired).
  // Every name is validated as a safe id before it can be addressed, so a
  // provider cannot smuggle a path or an unconfigured actor into the store.
  function providerNames() {
    if (typeof recipientProvider !== 'function') return [];
    let value;
    try {
      value = recipientProvider();
    } catch {
      return [];
    }
    if (!Array.isArray(value)) return [];
    const names = [];
    for (const entry of value) {
      const name = typeof entry === 'string' ? entry.trim() : (entry && typeof entry.id === 'string' ? entry.id.trim() : '');
      if (name === '' || name === normalizedActor) continue;
      if (!SAFE_ID_PATTERN.test(name) || name.includes('..')) continue;
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  function currentPeers() {
    const set = new Set(configuredPeers);
    for (const name of providerNames()) set.add(name);
    return set;
  }

  let cachedPeerKey = '';
  let cachedStore = null;
  function storeFor(peerSet) {
    const key = [...peerSet].sort().join('\u0000');
    if (cachedStore && key === cachedPeerKey) return cachedStore;
    cachedStore = createStore({ root: normalizedMailDir, actor: normalizedActor, peers: [...peerSet], now });
    cachedPeerKey = key;
    return cachedStore;
  }

  function storeNow() {
    return storeFor(currentPeers());
  }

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

  // Delivery evidence for one message. `stage` is the issue's vocabulary
  // (accepted, delivered, read, answered, unavailable) and comes from the
  // proven deliveryLevel rule: only 'accepted' (with its transport/ack
  // refinements) has an evidence path, so delivered/read/answered are never
  // claimed. `state` and `provenance` keep the finer-grained, existing names.
  function deliveryFor(message, transportReceipts) {
    const ack = storeNow().readAcknowledgement(message.id, message.to);
    if (ack && ack.corrupt === true) {
      return {
        stage: 'unavailable',
        state: 'unknown',
        provenance: 'acknowledgement-file',
        observed_at: null,
      };
    }
    if (ack && typeof ack.acknowledgedAt === 'string') {
      const level = deliveryLevel(1, 0, 0);
      return {
        stage: level >= 3 ? 'accepted' : 'accepted',
        state: 'acknowledged',
        provenance: 'acknowledgement-file',
        observed_at: ack.acknowledgedAt,
      };
    }
    const linked = findLinkedTransportReceipt(message.id, transportReceipts);
    if (linked && linked.outcome && typeof linked.outcome.stopReason === 'string' && linked.outcome.stopReason.trim() !== '') {
      const stopReason = linked.outcome.stopReason.trim();
      const isFailure = stopReason === 'failed' || stopReason === 'error';
      const level = deliveryLevel(0, isFailure ? 0 : 1, isFailure ? 1 : 0);
      return {
        stage: level >= 1 ? 'accepted' : 'unavailable',
        state: isFailure ? 'failed' : 'prompt-accepted',
        provenance: 'transport-receipt',
        observed_at: typeof linked.recorded_at === 'string' ? linked.recorded_at : null,
      };
    }
    const level = deliveryLevel(0, 0, 0);
    return {
      stage: level === 0 ? 'accepted' : 'unavailable',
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

  // Retention: stored message text is bounded by age and count. Called under
  // the ledger lock after each send; bodies never leave the mail store.
  function pruneRetained(store, atMs) {
    const { messages } = store.listMessages();
    const cutoff = atMs - Math.max(1, retentionDays) * 24 * 3600 * 1000;
    const expired = messages.filter((message) => {
      const created = Date.parse(message.createdAt);
      return Number.isFinite(created) && created < cutoff;
    });
    let removed = 0;
    for (const message of expired) {
      if (store.deleteMessage({ messageId: message.id }).removed) removed += 1;
    }
    const remaining = messages.filter((message) => !expired.includes(message));
    const overflow = Math.max(0, remaining.length - Math.max(1, maxStoredMessages));
    for (let i = 0; i < overflow; i++) {
      if (store.deleteMessage({ messageId: remaining[i].id }).removed) removed += 1;
    }
    return removed;
  }

  function resolveRecipients(to, peerSet) {
    if (to === COLONY_RECIPIENT) {
      return [...peerSet].filter((peer) => peer !== normalizedActor);
    }
    const candidate = typeof to === 'string' ? to.trim() : '';
    if (candidate === '') return [];
    if (candidate === normalizedActor) {
      fail(400, 'Cannot send a message to yourself', 'self-addressed');
    }
    if (!peerSet.has(candidate)) {
      fail(400, 'Invalid recipient', 'invalid-recipient');
    }
    return [candidate];
  }

  // Fan-out idempotency (#236): a command id holds one command-level snapshot
  // of the payload hash and the recipient set before any message is sent. A
  // replay with the same payload reuses the recorded per-recipient results and
  // sends nothing; a replay with a changed payload or a changed/expanded
  // recipient set is refused as a conflict instead of creating new messages.
  async function claimFanout({ id, payloadHash, recipients }) {
    return withLedgerLock(() => {
      const state = loadLedger();
      const prefix = `${id}\u0000`;
      const existing = state.entries[id];
      if (existing) {
        const verdict = fanoutCommand(1, existing.payload_hash === payloadHash ? 1 : 0);
        if (verdict !== 2) fail(409, 'Command id already used with different payload', 'command-id-conflict');
        return { claimed: true, entry: existing };
      }
      // A command id already used for a single message is a different command.
      if (Object.keys(state.entries).some((key) => key.startsWith(prefix))) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const entry = {
        payload_hash: payloadHash,
        recipients: [...recipients],
        results: {},
        receipt: null,
      };
      state.entries[id] = entry;
      saveLedger(state);
      return { claimed: false, entry };
    });
  }

  // Only a completed send is recorded; a failed recipient stays unrecorded so a
  // retry attempts it again, while an already-sent recipient is never sent
  // twice. The command-level receipt is stored once, after the loop.
  async function recordFanoutResult(id, to, result) {
    return withLedgerLock(() => {
      const state = loadLedger();
      const entry = state.entries[id];
      if (!entry || !to) return;
      entry.results = entry.results && typeof entry.results === 'object' ? entry.results : {};
      entry.results[to] = result;
      saveLedger(state);
    });
  }

  async function recordFanoutReceipt(id, receipt) {
    return withLedgerLock(() => {
      const state = loadLedger();
      const entry = state.entries[id];
      if (!entry) return;
      entry.receipt = { ...receipt };
      saveLedger(state);
    });
  }

  // One recipient: the existing single-message path, unchanged in behaviour.
  async function sendOne({ id, to, body, threadId, replyTo, payloadHash, original, peerSet, fanout = false }) {
    const store = storeFor(peerSet);
    const running = inflight.get(`${id}\u0000${to}`);
    if (running) {
      if (running.payloadHash !== payloadHash) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const receipt = await running.promise;
      return { ...receipt, duplicate: true };
    }

    const task = (async () => {
      const existing = await withLedgerLock(() => {
        const entries = loadLedger().entries;
        // A command id claimed by a fan-out holds a command-level snapshot; a
        // single send cannot reuse it. The fan-out itself passes its own
        // snapshot through, so it is allowed to send its recipients.
        const command = entries[id];
        if (command && !fanout) {
          fail(409, 'Command id already used with different payload', 'command-id-conflict');
        }
        return entries[`${id}\u0000${to}`] ?? null;
      });
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          fail(409, 'Command id already used with different payload', 'command-id-conflict');
        }
        return { ...existing.receipt, duplicate: true };
      }

      const msg = original && original.to === normalizedActor
        ? store.replyMessage({ messageId: original.id, body })
        : store.sendMessage({
            to,
            body,
            ...(threadId === null ? {} : { threadId }),
            ...(replyTo === null ? {} : { replyTo }),
          });

      const at = clockIso();
      const receipt = receiptFor(
        `${id}\u0000${to}`,
        'mail-send',
        {
          message_id: msg.id,
          thread_id: msg.threadId,
          to: msg.to,
          status: 'queued',
          stage: 'accepted',
        },
        at,
      );
      // The receipt carries the command id the caller used, not the composite.
      receipt.command_id = id;

      return withLedgerLock(() => {
        const state = loadLedger();
        const already = state.entries[`${id}\u0000${to}`];
        if (already) {
          if (already.payload_hash !== payloadHash) {
            fail(409, 'Command id already used with different payload', 'command-id-conflict');
          }
          return { ...already.receipt, duplicate: true };
        }
        state.entries[`${id}\u0000${to}`] = {
          receipt: { ...receipt },
          payload_hash: payloadHash,
        };
        saveLedger(state);
        pruneRetained(store, Date.parse(at));
        return receipt;
      });
    })();

    inflight.set(`${id}\u0000${to}`, { payloadHash, promise: task });
    const settled = () => { inflight.delete(`${id}\u0000${to}`); };
    task.then(settled, settled);
    return task;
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
      const { messages } = storeNow().listMessages();
      const found = messages.find((message) => message.id === normalizedReplyTo) ?? null;
      if (!found || (found.from !== normalizedActor && found.to !== normalizedActor)) {
        fail(404, 'Original message not found', 'message-not-found');
      }
      original = found;
    }

    const peerSet = currentPeers();
    let recipients;
    let resolvedThreadId = normalizedThreadId;

    if (original) {
      const candidate = to !== undefined && to !== null && String(to).trim() !== '' ? String(to).trim() : '';
      if (candidate !== '') {
        if (candidate === normalizedActor) {
          fail(400, 'Cannot send a message to yourself', 'self-addressed');
        }
        if (!peerSet.has(candidate)) {
          fail(400, 'Invalid recipient', 'invalid-recipient');
        }
        const expected = original.to === normalizedActor ? original.from : original.to;
        if (candidate !== expected) {
          fail(400, 'Recipient does not match original message sender', 'recipient-mismatch');
        }
      }
      if (normalizedThreadId !== null && normalizedThreadId !== original.threadId) {
        fail(400, 'Thread id does not match original message', 'thread-mismatch');
      }
      resolvedThreadId = original.threadId;
      recipients = [original.to === normalizedActor ? original.from : original.to];
    } else if (to === COLONY_RECIPIENT) {
      // Fan-out to the whole colony: one message per other peer, bounded by the
      // proven fanoutCount rule.
      const all = [...peerSet].filter((peer) => peer !== normalizedActor);
      const count = fanoutCount(all.length, MAX_FANOUT);
      if (all.length > 0 && count < 1) fail(400, 'No recipients available', 'invalid-recipient');
      recipients = all.slice(0, count);
      if (recipients.length === 0) fail(400, 'No recipients available', 'invalid-recipient');
    } else if (Array.isArray(to)) {
      // A group: each listed recipient is validated; duplicates collapse.
      const unique = [];
      for (const entry of to) {
        const candidate = typeof entry === 'string' ? entry.trim() : '';
        if (candidate === normalizedActor) {
          fail(400, 'Cannot send a message to yourself', 'self-addressed');
        }
        if (candidate === '' || !peerSet.has(candidate)) {
          fail(400, 'Invalid recipient', 'invalid-recipient');
        }
        if (!unique.includes(candidate)) unique.push(candidate);
      }
      const count = fanoutCount(unique.length, MAX_FANOUT);
      if (unique.length > 0 && count < 1) fail(400, 'No recipients available', 'invalid-recipient');
      recipients = unique.slice(0, count);
      if (recipients.length === 0) fail(400, 'Invalid recipient', 'invalid-recipient');
    } else {
      recipients = resolveRecipients(to, peerSet);
    }

    const single = recipients.length === 1 && !Array.isArray(to) && to !== COLONY_RECIPIENT;

    // A single message keeps the original payload shape so existing receipts
    // and idempotent replays are unchanged.
    const payloadBase = single
      ? { to: recipients[0], body, threadId: resolvedThreadId, replyTo: normalizedReplyTo }
      : { to: [...recipients].sort(), body, threadId: resolvedThreadId, replyTo: normalizedReplyTo };

    if (single) {
      const payloadHash = computePayloadHash(payloadBase);
      // A command id already claimed by a fan-out (a command-level snapshot) is
      // a different command: a single send may not reuse it.
      const claimedByFanout = await withLedgerLock(() => Boolean(loadLedger().entries[id]));
      if (claimedByFanout) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      return sendOne({
        id,
        to: recipients[0],
        body,
        threadId: resolvedThreadId,
        replyTo: normalizedReplyTo,
        payloadHash,
        original,
        peerSet,
      });
    }

    // Fan-out: one receipt per recipient, each reporting its own outcome. A
    // failure for one recipient does not hide the others. The command-level
    // snapshot is persisted before any send, so a replay with the same payload
    // reuses the recorded results and a changed group or expanded recipient set
    // is refused before anything is written.
    const fanoutHash = computePayloadHash(payloadBase);
    // A concurrent replay of the same command waits for the first one and
    // reuses its result instead of racing it; a concurrent replay with a
    // different payload is refused before either sends anything.
    const runningFanout = inflight.get(`${id}\u0000__fanout__`);
    if (runningFanout) {
      if (runningFanout.payloadHash !== fanoutHash) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const finished = await runningFanout.promise;
      return { ...finished, duplicate: true };
    }
    const task = (async () => {
    const claim = await claimFanout({ id, payloadHash: fanoutHash, recipients });
    const entry = claim.entry;
    const results = [];
    for (const recipient of recipients) {
      const perRecipientHash = computePayloadHash({
        to: recipient, body, threadId: resolvedThreadId, replyTo: normalizedReplyTo,
      });
      const recorded = entry.results && Object.prototype.hasOwnProperty.call(entry.results, recipient)
        ? entry.results[recipient]
        : null;
      if (recorded) {
        results.push(recorded);
        continue;
      }
      const key = `${id}\u0000${recipient}`;
      const running = inflight.get(key);
      if (running && running.payloadHash !== perRecipientHash) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      try {
        const receipt = await sendOne({
          id,
          to: recipient,
          body,
          threadId: resolvedThreadId,
          replyTo: normalizedReplyTo,
          payloadHash: perRecipientHash,
          original,
          peerSet,
          fanout: true,
        });
        const result = {
          to: recipient,
          ok: true,
          receipt,
          delivery: { stage: 'accepted', state: 'queued', provenance: 'mail-store' },
        };
        results.push(result);
        await recordFanoutResult(id, recipient, result);
      } catch (error) {
        if (error instanceof DashboardMailError && error.reason === 'command-id-conflict') throw error;
        results.push({
          to: recipient,
          ok: false,
          error: error instanceof DashboardMailError ? error.reason ?? error.message : 'send-failed',
          delivery: { stage: 'unavailable', state: 'unknown', provenance: 'none', observed_at: null },
        });
      }
    }
    const delivered = results.filter((entry) => entry.ok);
    const receipt = receiptFor(
      id,
      'mail-fanout',
      {
        recipients: results.map((entry) => ({ to: entry.to, ok: entry.ok, stage: entry.delivery.stage })),
        count: results.length,
      },
      clockIso(),
    );
    const outcome = {
      ...receipt.outcome,
      count: results.length,
      accepted: delivered.length,
    };
    await recordFanoutReceipt(id, { ...receipt, outcome }).catch(() => {});
    return {
      ...receipt,
      duplicate: claim.claimed,
      fanout: true,
      results,
      payload_hash: fanoutHash,
      outcome,
    };
    })();
    inflight.set(`${id}\u0000__fanout__`, { payloadHash: fanoutHash, promise: task });
    const settledFanout = () => { inflight.delete(`${id}\u0000__fanout__`); };
    task.then(settledFanout, settledFanout);
    return task;
  }

  function listThreads({ limit = DEFAULT_PAGE_LIMIT, cursor = null } = {}) {
    const pageLimit = validateLimit(limit);
    const after = decodeCursor(cursor, ['latest_at', 'thread_id']);
    const store = storeNow();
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
    const store = storeNow();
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
    const entries = loadLedger().entries;
    const exact = entries[id];
    if (exact && exact.receipt) return { ...exact.receipt };
    for (const [key, entry] of Object.entries(entries)) {
      if (key.startsWith(`${id}\u0000`) && entry && entry.receipt) return { ...entry.receipt };
    }
    return null;
  }

  function listPeers() {
    return {
      source: 'available',
      actor: normalizedActor,
      peers: [...recipientPeers],
    };
  }

  // Every addressable recipient: configured peers plus agents and lane workers
  // the operator's status view reports. Each carries whether it is configured
  // as a mail peer and the reachability the status view observed, so the page
  // can show a per-recipient state without guessing.
  function listRecipients() {
    const recipients = [];
    for (const peer of recipientPeers) {
      recipients.push({ id: peer, name: peer, kind: 'peer', online: null, state: 'unknown' });
    }
    if (typeof recipientProvider === 'function') {
      let value = [];
      try { value = recipientProvider(); } catch { value = []; }
      if (Array.isArray(value)) {
        for (const entry of value) {
          const id = typeof entry === 'string' ? entry.trim() : (entry && typeof entry.id === 'string' ? entry.id.trim() : '');
          if (id === '' || id === normalizedActor) continue;
          if (!SAFE_ID_PATTERN.test(id) || id.includes('..')) continue;
          const existing = recipients.find((item) => item.id === id);
          const state = entry && typeof entry === 'object' && typeof entry.state === 'string' ? entry.state : 'unknown';
          const online = entry && typeof entry === 'object' && typeof entry.online === 'boolean' ? entry.online : null;
          if (existing) {
            existing.kind = 'peer+agent';
            existing.online = online;
            existing.state = state;
          } else {
            recipients.push({
              id,
              name: entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
              kind: 'agent',
              harness: entry && typeof entry === 'object' && typeof entry.harness === 'string' ? entry.harness : null,
              online,
              state,
            });
          }
        }
      }
    }
    return {
      source: 'available',
      actor: normalizedActor,
      colony: COLONY_RECIPIENT,
      recipients,
      unavailable_states: [...UNAVAILABLE_DELIVERY_STATES],
    };
  }

  return {
    configured: true,
    actor: normalizedActor,
    peers: [...recipientPeers],
    listPeers,
    listRecipients,
    send: sendMessage,
    sendMessage,
    listThreads,
    getThreadHistory,
    getReceipt,
  };
}
