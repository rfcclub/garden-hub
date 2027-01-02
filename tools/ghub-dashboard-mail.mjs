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
// delivered, read, answered, unavailable. Without a Mesh transport only
// 'accepted' has an evidence path, so that is all a message ever claims and
// 'delivered', 'read' and 'answered' are listed in unavailable_states. With a
// Mesh transport the message travels through the existing Mesh and the stage
// comes from the conversation's recorded events (ghub-mesh-transport.mjs), so
// delivered, read and answered are claimed only when a recipient reported
// them. Accepted is not delivered either way.
//
// Fan-out (#236) sends one message per recipient, each with its own receipt
// and its own delivery state. A message is addressed to a configured peer or
// to any agent/lane worker the caller can name. Text is stored only in the
// mail store, bounded by MAX_BODY_CHARS and pruned by retention on each send;
// bodies never enter receipts, the ledger, the audit log or events.

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createStore, writeDurableJsonAtomically } from './ghub-mcp-store.mjs';
import { assertCommandId, receiptFor, TransportHostError } from './ghub-transport-host.mjs';
import { deliveryLevel, fanoutCommand, fanoutCount } from './ghub-chat-rules.ts';
import { MeshTransportError, meshStageName, resolveMeshTarget } from './ghub-mesh-transport.mjs';
import { shouldAdvanceInboxCursor, shouldClaimReplied, shouldRetryConversation } from './ghub-mesh-sync-rules.ts';
import { decideLockAcquisition, mayReleaseLock } from './ghub-mesh-lock-rules.ts';
import { decideSyncQueueAction } from './ghub-mesh-queue-rules.ts';

import { acceptHistorySend } from './ghub-mesh-history-rules.ts';
import { admitRecipient } from './ghub-mesh-recipient-rules.ts';
import { readMeshHistory } from './ghub-mesh-history.mjs';
import {
  AttachmentError, createAttachmentStore, deliveryTrailer, referencedAttachmentIds, stripDeliveryTrailer,
} from './ghub-attachments.mjs';

const LEDGER_FILE = 'owner-mail-receipts.json';
const LEDGER_VERSION = 1;
// Where the Mesh conversation id of each sent message and the inbox cursor are
// kept. No message text is stored here: only ids and times.
const MESH_FILE = 'mesh-deliveries.json';
const MESH_VERSION = 1;
const MESH_LOCK_FILE = 'mesh-deliveries.json.lock';
const MESH_LOCK_TIMEOUT_MS = 10_000;
const MESH_LOCK_EMPTY_GRACE_MS = 2_000;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const NO_STATE_WRITE = Symbol('no-state-write');
// A Mesh installation address: agent-installation@machine. It is what the hub
// addresses over the Mesh, so an agent that wrote to the hub can be answered.
const MESH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_BODY_CHARS = 20_000;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_FANOUT = 64;
// The most Mesh conversations whose recorded events are re-read in one sync.
const MAX_MESH_TRACKED = 50;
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

// Durable atomic write is shared with ghub-mcp-store.mjs so mail records and
// state commits use the same fsync (file + parent dir) barrier.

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

// A stable mail-store id for one Mesh item or reply. The conversation id and
// the item's own identity (cursor or reply sequence) are both part of the id,
// so two items in one conversation never collide; a combined id that would
// exceed the safe-identifier length is shortened by a digest of itself rather
// than dropped.
function meshMessageId(prefix, conversationId, suffix) {
  const raw = `${prefix}-${conversationId}-${suffix}`;
  if (SAFE_ID_PATTERN.test(raw) && !raw.includes('..')) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  const id = `${prefix}-${digest}`;
  return SAFE_ID_PATTERN.test(id) && !id.includes('..') ? id : null;
}

// A reply can reach the hub twice: once from the recorded events of the sent
// message's conversation, once as a copy in the inbox under another
// conversation id. Both carry the same text and answer the same message, so
// the second one is the same reply and is not recorded again.
function findSameReply(store, replyTo, body) {
  if (typeof replyTo !== 'string' || replyTo === '') return null;
  const { messages } = store.listMessages();
  return messages.find((m) => m.replyTo === replyTo && m.body === body) ?? null;
}

function computePayloadHash({ to, body, threadId, replyTo, attachments }) {
  return createHash('sha256')
    .update(JSON.stringify({
      to,
      body,
      threadId: threadId ?? null,
      replyTo: replyTo ?? null,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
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

// The Mesh delivery state: which Mesh conversation each sent message id got,
// the Mesh address each recipient name resolved to, and the inbox cursor. No
// message text, no credential: only ids, addresses and a cursor.
function readMeshState(path) {
  if (!existsSync(path)) return { version: MESH_VERSION, messages: {}, inbound: {}, addresses: {}, inbox_cursor: 0 };
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    if (stored.version !== MESH_VERSION) return null;
    if (!stored.messages || typeof stored.messages !== 'object' || Array.isArray(stored.messages)) return null;
    if (!stored.addresses || typeof stored.addresses !== 'object' || Array.isArray(stored.addresses)) return null;
    if (!Number.isSafeInteger(stored.inbox_cursor) || stored.inbox_cursor < 0) return null;
    if (stored.inbound !== undefined
      && (!stored.inbound || typeof stored.inbound !== 'object' || Array.isArray(stored.inbound))) return null;
    if (stored.inbound === undefined) stored.inbound = {};
    return stored;
  } catch {
    return null;
  }
}

// Well under the one-hour unattached lifetime, so agent files bind without a client read.
const DEFAULT_MESH_SYNC_INTERVAL_MS = 5 * 60 * 1000;

export function createDashboardMail({
  mailDir,
  actor = 'owner',
  peers = [],
  transportHost = null,
  recipientProvider = null,
  recipientAddresses = [],
  meshTransport = null,
  retentionDays = DEFAULT_RETENTION_DAYS,
  attachmentLimits = {},
  maxStoredMessages = DEFAULT_MAX_STORED_MESSAGES,
  now = () => new Date(),
  fileOps = null,
  meshSyncIntervalMs = DEFAULT_MESH_SYNC_INTERVAL_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const writeJsonAtomically = (path, value) => writeDurableJsonAtomically(path, value, fileOps ?? undefined);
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
      meshInfo: () => ({ source: 'available', configured: false, agent: null, addresses: {}, cursor: 0, tracked: 0 }),
      syncMesh: async () => unavailable(),
      attachments: null,
    };
  }

  if (typeof mailDir !== 'string') {
    throw new Error('mailDir must be a non-empty string');
  }
  const normalizedMailDir = mailDir.trim();

  // Chat attachments (#336): the store beside the mail store. Files live as long
  // as the messages do, so the retention is the mail retention.
  const attachmentStore = createAttachmentStore({
    dir: join(normalizedMailDir, 'attachments'),
    limits: { ...attachmentLimits, retentionDays: Math.max(1, retentionDays) },
    now,
  });
  // The store throws AttachmentError; the mail surface speaks DashboardMailError.
  function viaAttachments(fn) {
    try {
      return fn();
    } catch (error) {
      if (error instanceof AttachmentError) fail(error.status, error.message, error.reason);
      throw error;
    }
  }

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
    // Exact Mesh addresses the operator registered for the agent cards (#268).
    if (hasMesh) {
      for (const address of recipientAddresses) {
        if (MESH_ID_PATTERN.test(address)) set.add(address);
      }
    }
    // A Mesh installation address the hub has resolved (or that wrote to the
    // hub) can be answered, so it is a valid recipient for a reply.
    if (hasMesh) {
      for (const address of Object.keys(meshAddresses())) {
        if (MESH_ID_PATTERN.test(address)) set.add(address);
      }
    }
    return set;
  }

  let cachedPeerKey = '';
  let cachedStore = null;
  function storeFor(peerSet) {
    const key = [...peerSet].sort().join('\u0000');
    if (cachedStore && key === cachedPeerKey) return cachedStore;
    cachedStore = createStore({ root: normalizedMailDir, actor: normalizedActor, peers: [...peerSet], now, fileOps });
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

  // ---------------------------------------------------------------------
  // Colony Mesh transport (#236). Messages travel through the existing Mesh
  // under the hub's own registered identity (ghub-mesh-transport.mjs); no
  // second delivery path. The Mesh state file keeps only ids, addresses and
  // the event types a conversation recorded — never message text, never a
  // credential. The stage a message may claim is always computed from those
  // recorded events through the proven meshStageName rule, so accepted stays
  // accepted until a recipient reports delivered, visible or replied.
  // ---------------------------------------------------------------------
  const hasMesh = meshTransport !== null && meshTransport !== undefined;
  if (hasMesh) {
    if (typeof meshTransport !== 'object'
      || typeof meshTransport.send !== 'function'
      || typeof meshTransport.inbox !== 'function'
      || typeof meshTransport.stageFor !== 'function') {
      throw new Error('meshTransport must provide send, inbox and stageFor');
    }
  }

  const hasHistory = hasMesh && typeof meshTransport.historyPage === 'function'
    && typeof meshTransport.historyEvents === 'function';

  // Mesh peers seen in history reads (inbound senders included).
  const historyPeers = new Set();

  async function historyMessages() {
    try {
      const metadata = new Map();
      for (const entry of Object.values(loadLedger().entries)) {
        const outcome = entry.receipt?.outcome;
        if (outcome?.conversation_id && entry.target) {
          metadata.set(outcome.conversation_id, { threadId: outcome.thread_id, target: entry.target, to: outcome.to });
        }
      }
      const messages = await readMeshHistory(meshTransport, normalizedActor, metadata);
      for (const message of messages) {
        if (typeof message.meshPeer === 'string' && message.meshPeer !== '') historyPeers.add(message.meshPeer);
        if (message.to === normalizedActor) bindInboundAttachments(message.id, message.body);
      }
      rememberHistoryPeers();
      return messages;
    } catch {
      fail(503, 'Mesh history unavailable', 'mesh-history-unavailable');
    }
  }

  // Persist learned peers so they survive a restart (best effort).
  function rememberHistoryPeers() {
    try {
      updateMeshState((state) => {
        let changed = false;
        for (const peer of historyPeers) {
          if (!(peer in state.addresses)) {
            state.addresses[peer] = peer;
            changed = true;
          }
        }
        return changed ? undefined : NO_STATE_WRITE;
      });
    } catch {
      // In-memory peers still work for this process.
    }
  }

  function meshStatePath() {
    return join(normalizedMailDir, MESH_FILE);
  }

  function meshLockPath() {
    return join(normalizedMailDir, MESH_LOCK_FILE);
  }

  function isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && error.code === 'EPERM');
    }
  }

  function readLockRecord(path) {
    try {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { unreadable: true };
      if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return { unreadable: true };
      if (typeof parsed.token !== 'string' || parsed.token === '') return { unreadable: true };
      return { pid: parsed.pid, token: parsed.token, unreadable: false };
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      return { unreadable: true };
    }
  }

  function lockAgeMs(path) {
    try {
      return Math.max(0, Date.now() - statSync(path).mtimeMs);
    } catch {
      return 0;
    }
  }

  function writeLockFile(path, record) {
    const ops = fileOps ? { openSync, writeFileSync, fsyncSync, closeSync, unlinkSync, ...fileOps } : { openSync, writeFileSync, fsyncSync, closeSync, unlinkSync };
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = ops.openSync(path, flags, 0o600);
      ops.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
      ops.fsyncSync(fd);
      ops.closeSync(fd);
      fd = undefined;
    } catch (error) {
      if (fd !== undefined) {
        try { ops.closeSync(fd); } catch { /* best-effort close */ }
        try { ops.unlinkSync(path); } catch { /* best-effort cleanup */ }
      }
      throw error;
    }
  }

  function tryReclaimStaleLock(lockPath, expected) {
    const reclaimPath = `${lockPath}.reclaim`;
    const reclaimToken = randomUUID();
    try {
      writeLockFile(reclaimPath, { pid: process.pid, token: reclaimToken });
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        const reclaimHolder = readLockRecord(reclaimPath);
        if (reclaimHolder) {
          const dead = !reclaimHolder.unreadable && !isPidAlive(reclaimHolder.pid) ? 1 : 0;
          const emptyStale = reclaimHolder.unreadable && lockAgeMs(reclaimPath) >= MESH_LOCK_EMPTY_GRACE_MS ? 1 : 0;
          if (decideLockAcquisition(1, dead, emptyStale, 0) === 2) {
            try { unlinkSync(reclaimPath); } catch { /* raced with another cleaner */ }
          }
        }
      }
      return;
    }
    try {
      const current = readLockRecord(lockPath);
      if (!current) return;
      const sameUnreadable = expected.unreadable && current.unreadable && lockAgeMs(lockPath) >= MESH_LOCK_EMPTY_GRACE_MS;
      const sameDeadToken = !expected.unreadable && !current.unreadable && current.token === expected.token && !isPidAlive(current.pid);
      if (sameUnreadable || sameDeadToken) {
        try { unlinkSync(lockPath); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
      }
    } finally {
      const holder = readLockRecord(reclaimPath);
      if (holder && !holder.unreadable && mayReleaseLock(holder.token === reclaimToken ? 1 : 0) === 1) {
        try { unlinkSync(reclaimPath); } catch { /* already gone */ }
      }
    }
  }

  let holdingMeshLock = false;

  function withMeshStateLock(fn) {
    ensureDir(normalizedMailDir);
    const lockPath = meshLockPath();
    const myToken = randomUUID();
    const deadline = Date.now() + MESH_LOCK_TIMEOUT_MS;
    let acquired = false;
    while (!acquired) {
      try {
        writeLockFile(lockPath, { pid: process.pid, token: myToken });
        acquired = true;
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        const holder = readLockRecord(lockPath);
        const lockExists = holder === null ? 0 : 1;
        const sameProcess = holdingMeshLock ? 1 : 0;
        const holderDead = holder && !holder.unreadable && !isPidAlive(holder.pid) ? 1 : 0;
        const emptyPastGrace = holder && holder.unreadable && lockAgeMs(lockPath) >= MESH_LOCK_EMPTY_GRACE_MS ? 1 : 0;
        const action = decideLockAcquisition(lockExists, holderDead, emptyPastGrace, sameProcess);
        if (action === 0) continue;
        if (action === 3) fail(503, 'Mesh delivery state lock is already held', 'mesh-state-locked');
        if (action === 2 && holder) {
          tryReclaimStaleLock(lockPath, holder);
          continue;
        }
        if (Date.now() >= deadline) {
          fail(503, 'Mesh delivery state lock timed out', 'mesh-state-locked');
        }
        const waitMs = 5 + Math.floor(Math.random() * 10);
        Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, waitMs);
      }
    }
    holdingMeshLock = true;
    try {
      return fn();
    } finally {
      holdingMeshLock = false;
      const current = readLockRecord(lockPath);
      if (current && !current.unreadable && mayReleaseLock(current.token === myToken ? 1 : 0) === 1) {
        try { unlinkSync(lockPath); } catch { /* already gone */ }
      }
    }
  }

  function updateMeshState(mutator) {
    return withMeshStateLock(() => {
      const state = loadMeshState();
      const result = mutator(state);
      if (result !== NO_STATE_WRITE) saveMeshState(state);
      return result;
    });
  }

  function loadMeshState() {
    const state = readMeshState(meshStatePath());
    if (state === null) fail(503, 'Mesh delivery state unavailable', 'mesh-state-corrupt');
    return state;
  }

  function saveMeshState(state) {
    ensureDir(normalizedMailDir);
    writeJsonAtomically(meshStatePath(), state);
  }

  function unavailableStages() {
    return hasMesh ? [] : [...UNAVAILABLE_DELIVERY_STATES];
  }

  // The Mesh address of a recipient, if one was ever resolved for it. Inbound
  // senders are remembered too, so a message from the Mesh can be answered.
  function meshAddresses() {
    if (!hasMesh) return {};
    try {
      if (hasHistory) {
        const addresses = {};
        for (const entry of Object.values(loadLedger().entries)) {
          if (entry.target) addresses[entry.target] = entry.receipt?.outcome?.to ?? entry.target;
        }
        for (const peer of historyPeers) addresses[peer] ??= peer;
        for (const [peer, address] of Object.entries(loadMeshState().addresses)) addresses[peer] ??= address;
        return addresses;
      }
      return loadMeshState().addresses;
    } catch {
      return {};
    }
  }

  function meshDelivery(message) {
    if (!hasMesh) return null;
    let state;
    try {
      state = loadMeshState();
    } catch {
      return {
        stage: 'unavailable',
        state: 'unknown',
        provenance: 'mesh-conversation',
        observed_at: null,
      };
    }
    const entry = state.messages[message.id];
    if (!entry || typeof entry !== 'object') return null;
    if (typeof entry.conversation_id !== 'string' || entry.conversation_id === '') {
      // Mesh accepted nothing for this message: it stays accepted by the hub
      // and never claims a delivery stage.
      return null;
    }
    const types = new Set(Array.isArray(entry.events) ? entry.events : []);
    const stage = meshStageName(
      1,
      types.has('delivered') ? 1 : 0,
      types.has('visible') ? 1 : 0,
      types.has('replied') ? 1 : 0,
      types.has('failed') || types.has('delivery_failed') ? 1 : 0,
    );
    return {
      stage,
      state: stage === 'unavailable' ? 'failed' : stage === 'accepted' ? 'accepted' : stage,
      provenance: 'mesh-conversation',
      observed_at: typeof entry.observed_at === 'string' && entry.observed_at !== ''
        ? entry.observed_at
        : (typeof entry.accepted_at === 'string' ? entry.accepted_at : message.createdAt),
      conversation_id: entry.conversation_id,
      ...(typeof entry.mesh_id === 'string' && entry.mesh_id !== '' ? { mesh_id: entry.mesh_id } : {}),
      ...(typeof entry.reply_message_id === 'string' ? { reply_message_id: entry.reply_message_id } : {}),
      ...(entry.reply_pending === true ? { reply_pending: true } : {}),
    };
  }

  // An inbound item that arrived through the Mesh inbox. Mesh wrote the
  // verified `[mesh from <mesh ID>]` sender line itself, so arrival is
  // authenticated evidence that the item reached the hub. It is still only
  // accepted: no recipient reported seeing or answering it.
  function meshInbound(message) {
    if (!hasMesh) return null;
    let state;
    try {
      state = loadMeshState();
    } catch {
      return null;
    }
    const entry = state.inbound[message.id];
    if (!entry || typeof entry !== 'object') return null;
    return {
      stage: 'accepted',
      state: 'received',
      provenance: 'mesh-inbox',
      observed_at: typeof entry.received_at === 'string' && entry.received_at !== ''
        ? entry.received_at
        : message.createdAt,
      ...(typeof entry.from === 'string' && entry.from !== '' ? { mesh_id: entry.from } : {}),
      ...(typeof entry.conversation_id === 'string' && entry.conversation_id !== ''
        ? { conversation_id: entry.conversation_id }
        : {}),
    };
  }

  // A fan-out recipient's delivery: the Mesh conversation's stage when the
  // message travelled over Mesh, otherwise accepted (queued in the store).
  function fanoutDeliveryFor(receipt) {
    const messageId = receipt && receipt.outcome && typeof receipt.outcome.message_id === 'string'
      ? receipt.outcome.message_id
      : null;
    if (hasHistory) return { stage: 'accepted', state: 'accepted', provenance: 'mesh-conversation', observed_at: receipt.recorded_at };
    if (messageId !== null) {
      const mesh = meshDelivery({ id: messageId, createdAt: receipt.recorded_at });
      if (mesh !== null) return mesh;
    }
    return { stage: 'accepted', state: 'queued', provenance: 'mail-store' };
  }

  // Send one stored message over the Mesh as the hub. A transport failure is
  // reported, never fatal: the message is already in the local mail store and
  // its stage stays accepted.
  async function sendOverMesh({ to, body, messageId }) {
    if (!hasMesh) return null;
    let outcome;
    try {
      outcome = await meshTransport.send({ to, content: body, messageId });
    } catch (error) {
      return {
        status: 'unavailable',
        reason: error instanceof MeshTransportError ? (error.reason ?? 'mesh-unavailable') : 'mesh-unavailable',
      };
    }
    if (outcome && outcome.status === 'accepted' && typeof outcome.conversationId === 'string' && outcome.conversationId !== '') {
      return {
        status: 'accepted',
        conversation_id: outcome.conversationId,
        ...(typeof outcome.meshId === 'string' && outcome.meshId !== '' ? { mesh_id: outcome.meshId } : {}),
      };
    }
    return {
      status: 'unavailable',
      ...(outcome && typeof outcome.meshId === 'string' && outcome.meshId !== '' ? { mesh_id: outcome.meshId } : {}),
    };
  }

  function recordMeshSend({ messageId, threadId, to, outcome }) {
    if (!outcome) return;
    try {
      updateMeshState((state) => {
        const at = clockIso();
        if (outcome.status === 'accepted') {
          state.messages[messageId] = {
            conversation_id: outcome.conversation_id,
            ...(outcome.mesh_id ? { mesh_id: outcome.mesh_id } : {}),
            to,
            thread_id: threadId,
            accepted_at: at,
            observed_at: at,
            events: ['accepted'],
            stage_pending: true,
          };
          if (outcome.mesh_id) state.addresses[to] = outcome.mesh_id;
        } else {
          state.messages[messageId] = {
            conversation_id: null,
            ...(outcome.mesh_id ? { mesh_id: outcome.mesh_id } : {}),
            to,
            thread_id: threadId,
            accepted_at: at,
            observed_at: null,
            events: [],
            mesh_status: 'unavailable',
          };
          if (outcome.mesh_id) state.addresses[to] = outcome.mesh_id;
        }
      });
    } catch {
      // A Mesh state write failure must never lose the local message.
    }
  }

  // Refresh Mesh evidence: read the hub's own inbox for inbound items, record
  // them as delivered messages, and re-read the recorded events of the tracked
  // conversations. Message text only ever lands in the mail store.
  let meshSyncRunning = 0;
  const meshSyncWaiters = [];

  function runNextSync(fn, resolve, reject) {
    meshSyncRunning = 1;
    let settled = false;
    const settle = (event, handler, value) => {
      if (settled) return;
      settled = true;
      handler(value);
      const nextAction = decideSyncQueueAction(meshSyncRunning, meshSyncWaiters.length, event);
      if (nextAction === 3) {
        const next = meshSyncWaiters.shift();
        runNextSync(next.fn, next.resolve, next.reject);
      } else {
        meshSyncRunning = 0;
      }
    };
    Promise.resolve().then(fn).then(
      (value) => settle(1, resolve, value),
      (error) => settle(2, reject, error),
    );
  }

  function syncMesh(options = {}) {
    const fn = () => syncMeshOnce(options);
    return new Promise((resolve, reject) => {
      const action = decideSyncQueueAction(meshSyncRunning, meshSyncWaiters.length, 0);
      if (action === 1) {
        runNextSync(fn, resolve, reject);
      } else {
        meshSyncWaiters.push({ fn, resolve, reject });
      }
    });
  }

  async function syncMeshOnce({ waitMs } = {}) {
    if (!hasMesh) fail(503, 'Mesh transport is not configured', 'mesh-unavailable');
    if (hasHistory) {
      const messages = await historyMessages();
      return { source: 'available', configured: true, agent: meshTransport.agent, inbound: 0, tracked: messages.length };
    }
    let state = loadMeshState();
    let items = [];
    try {
      items = await meshTransport.inbox({
        after: state.inbox_cursor,
        ...(waitMs === undefined ? {} : { waitMs }),
      });
    } catch (error) {
      if (error instanceof MeshTransportError) {
        fail(503, 'Mesh transport is unavailable', error.reason ?? 'mesh-unavailable');
      }
      fail(503, 'Mesh transport is unavailable', 'mesh-unavailable');
    }
    // Commit inbound records and cursor atomically under the cross-process lock
    // against the latest on-disk state so concurrent sends or cursor updates survive.
    const list = Array.isArray(items) ? items : [];
    const store = storeNow();
    const { inbound, inboundFailed, tracked, cursor: committedCursor } = updateMeshState((freshState) => {
      const origins = new Map();
      for (const [messageId, entry] of Object.entries(freshState.messages)) {
        if (entry && typeof entry.conversation_id === 'string' && entry.conversation_id !== '') {
          origins.set(entry.conversation_id, {
            messageId,
            threadId: typeof entry.thread_id === 'string' ? entry.thread_id : undefined,
          });
        }
      }

      let recordedCount = 0;
      let failedCount = 0;
      let nextCursor = freshState.inbox_cursor;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        if (!Number.isSafeInteger(item.cursor) || item.cursor <= freshState.inbox_cursor) continue;
        const from = typeof item.from === 'string' ? item.from : '';
        const body = typeof item.body === 'string' ? item.body : '';
        // An item that can never be recorded is skipped, and the cursor moves
        // past it so one malformed frame cannot stall the inbox forever.
        if (!MESH_ID_PATTERN.test(from) || body === '') {
          if (shouldAdvanceInboxCursor(0, 1) === 1 && item.cursor > nextCursor) nextCursor = item.cursor;
          continue;
        }
        if (typeof item.conversationId !== 'string' || item.conversationId === '') {
          if (shouldAdvanceInboxCursor(0, 1) === 1 && item.cursor > nextCursor) nextCursor = item.cursor;
          continue;
        }
        // One conversation can carry several inbound messages: the id carries
        // the item's cursor too, so a second message in the same conversation
        // is its own record and never collides with the first.
        const id = meshMessageId('mesh', item.conversationId, String(item.cursor));
        if (id === null) {
          if (shouldAdvanceInboxCursor(0, 1) === 1 && item.cursor > nextCursor) nextCursor = item.cursor;
          continue;
        }
        const origin = typeof item.replyTo === 'string' ? origins.get(item.replyTo) ?? null : null;
        try {
          const clipped = body.slice(0, MAX_BODY_CHARS);
          if (origin && findSameReply(store, origin.messageId, clipped)) {
            // Already recorded from the conversation's own events: skip the copy.
            if (shouldAdvanceInboxCursor(1, 0) === 1 && item.cursor > nextCursor) nextCursor = item.cursor;
            continue;
          }
          const result = store.recordInbound({
            id,
            from,
            body: clipped,
            ...(origin && origin.threadId ? { threadId: origin.threadId } : {}),
            ...(origin ? { replyTo: origin.messageId } : {}),
            ...(typeof item.createdAt === 'string' && item.createdAt !== '' ? { createdAt: item.createdAt } : {}),
          });
          if (!result.duplicate) recordedCount += 1;
          bindInboundAttachments(id, clipped);
          freshState.addresses[from] = from;
          freshState.inbound[id] = {
            from,
            conversation_id: item.conversationId,
            ...(typeof item.replyTo === 'string' && item.replyTo !== '' ? { reply_to: item.replyTo } : {}),
            received_at: typeof item.createdAt === 'string' && item.createdAt !== '' ? item.createdAt : clockIso(),
          };
          if (shouldAdvanceInboxCursor(1, 0) === 1 && item.cursor > nextCursor) nextCursor = item.cursor;
        } catch {
          // The store could not durably record this item: stop here and leave
          // the cursor before it so the next sync retries it.
          if (shouldAdvanceInboxCursor(0, 0) === 0) failedCount += 1;
          break;
        }
      }
      freshState.inbox_cursor = Math.max(freshState.inbox_cursor, nextCursor);

      // Always retry conversations with interrupted stage refresh or failed reply
      // writes ahead of (and in addition to) the most recent MAX_MESH_TRACKED window.
      const allTracked = Object.entries(freshState.messages)
        .filter(([, entry]) => entry && typeof entry.conversation_id === 'string' && entry.conversation_id !== '')
        .sort((left, right) => String(right[1].accepted_at ?? '').localeCompare(String(left[1].accepted_at ?? '')));
      const recentKeys = new Set(allTracked.slice(0, MAX_MESH_TRACKED).map(([messageId]) => messageId));
      const retryEntries = [];
      const recentEntries = [];
      for (const pair of allTracked) {
        const [messageId, entry] = pair;
        const stagePending = entry.stage_pending === true ? 1 : 0;
        const replyPending = entry.reply_pending === true ? 1 : 0;
        const inRecent = recentKeys.has(messageId) ? 1 : 0;
        if (shouldRetryConversation(stagePending, replyPending, inRecent) !== 1) continue;
        if (stagePending || replyPending) retryEntries.push(pair);
        else recentEntries.push(pair);
      }
      return {
        inbound: recordedCount,
        inboundFailed: failedCount,
        tracked: [...retryEntries, ...recentEntries],
        cursor: freshState.inbox_cursor,
      };
    });

    let replyFailed = 0;
    let stageFailed = 0;
    for (const [messageId, trackedEntry] of tracked) {
      let stage;
      try {
        stage = await meshTransport.stageFor(trackedEntry.conversation_id, { accepted: true });
        if (!stage || typeof stage !== 'object' || stage.unavailable === true) {
          throw new Error('stage unavailable');
        }
      } catch {
        stageFailed += 1;
        if (trackedEntry.stage_pending !== true) {
          updateMeshState((freshState) => {
            const entry = freshState.messages[messageId];
            if (!entry || entry.conversation_id !== trackedEntry.conversation_id || entry.stage_pending === true) {
              return NO_STATE_WRITE;
            }
            entry.stage_pending = true;
            return undefined;
          });
        }
        continue;
      }
      // Commit each observation under the cross-process lock against the latest
      // on-disk state. No await occurs while holding the lock.
      replyFailed += updateMeshState((freshState) => {
        const entry = freshState.messages[messageId];
        if (!entry || entry.conversation_id !== trackedEntry.conversation_id) return NO_STATE_WRITE;
        const remoteEvents = Array.isArray(stage.events) ? [...stage.events] : ['accepted'];
        if (typeof stage.observed_at === 'string' && stage.observed_at !== '') entry.observed_at = stage.observed_at;
        // Recorded replies are stored as messages in the mail store, never in
        // the Mesh state file; only their ids are kept here. One conversation
        // can carry several replies, so each gets its own id from the reply's
        // sequence (or time when the conversation recorded none) and none is
        // dropped.
        const recorded = Array.isArray(stage.replies) && stage.replies.length > 0
          ? stage.replies
          : (stage.reply && typeof stage.reply.content === 'string' && stage.reply.content !== ''
            ? [stage.reply]
            : []);
        const replyIds = [];
        let failedForConversation = 0;
        for (const reply of recorded) {
          if (!reply || typeof reply.content !== 'string' || reply.content === '') continue;
          // A reply's identity: its recorded sequence when the conversation
          // recorded one, else its time, else a digest of its own text so an
          // undated reply is still kept exactly once.
          let suffix = Number.isSafeInteger(reply.sequence) ? `s${reply.sequence}` : null;
          if (suffix === null && typeof reply.at === 'string' && reply.at !== '') {
            suffix = reply.at.replace(/[^A-Za-z0-9]/g, '');
          }
          if (suffix === null || suffix === '') {
            suffix = `h${createHash('sha256').update(reply.content).digest('hex').slice(0, 16)}`;
          }
          const replyId = meshMessageId('mesh-reply', entry.conversation_id, suffix);
          if (replyId === null) continue;
          const replyFrom = typeof entry.mesh_id === 'string' && MESH_ID_PATTERN.test(entry.mesh_id) ? entry.mesh_id : entry.to;
          try {
            const sameReply = findSameReply(store, messageId, reply.content.slice(0, MAX_BODY_CHARS));
            if (sameReply && sameReply.id !== replyId) {
              // The inbox already delivered this reply: keep that record.
              replyIds.push(sameReply.id);
              continue;
            }
            store.recordInbound({
              id: replyId,
              from: replyFrom,
              body: reply.content.slice(0, MAX_BODY_CHARS),
              ...(typeof entry.thread_id === 'string' && entry.thread_id !== '' ? { threadId: entry.thread_id } : {}),
              replyTo: messageId,
              ...(typeof reply.at === 'string' && reply.at !== '' ? { createdAt: reply.at } : {}),
            });
            replyIds.push(replyId);
            bindInboundAttachments(replyId, reply.content.slice(0, MAX_BODY_CHARS));
            freshState.inbound[replyId] = {
              from: replyFrom,
              conversation_id: entry.conversation_id,
              reply_to: entry.conversation_id,
              received_at: typeof reply.at === 'string' && reply.at !== '' ? reply.at : clockIso(),
            };
          } catch {
            failedForConversation += 1;
          }
        }
        if (replyIds.length > 0) entry.reply_message_id = replyIds[replyIds.length - 1];
        const remoteReplied = remoteEvents.includes('replied') || recorded.length > 0;
        if (shouldClaimReplied(remoteReplied ? 1 : 0, failedForConversation) === 1) {
          entry.events = remoteEvents;
          delete entry.reply_pending;
          delete entry.stage_pending;
        } else {
          entry.events = remoteEvents.filter((event) => event !== 'replied');
          if (failedForConversation > 0) {
            entry.reply_pending = true;
            entry.stage_pending = true;
          } else {
            delete entry.reply_pending;
            delete entry.stage_pending;
          }
        }
        return failedForConversation;
      }) || 0;
    }
    return {
      source: 'available',
      configured: true,
      agent: typeof meshTransport.agent === 'string' ? meshTransport.agent : null,
      inbound,
      inbound_failed: inboundFailed,
      reply_failed: replyFailed,
      stage_failed: stageFailed,
      cursor: committedCursor,
      tracked: tracked.length,
    };
  }

  function meshInfo() {
    if (!hasMesh) {
      return { source: 'available', configured: false, agent: null, addresses: {}, cursor: 0, tracked: 0 };
    }
    if (hasHistory) return { source: 'available', configured: true, agent: meshTransport.agent, addresses: meshAddresses(), cursor: 0, tracked: 0 };
    let state;
    try {
      state = loadMeshState();
    } catch {
      return { source: 'unavailable', configured: true, agent: meshTransport.agent ?? null, reason: 'mesh-state-corrupt' };
    }
    return {
      source: 'available',
      configured: true,
      agent: typeof meshTransport.agent === 'string' ? meshTransport.agent : null,
      addresses: { ...state.addresses },
      cursor: state.inbox_cursor,
      tracked: Object.keys(state.messages).length,
    };
  }

  const inflight = new Map();
  let ledgerQueue = Promise.resolve();

  function withLedgerLock(fn) {
    const run = ledgerQueue.then(() => hasHistory ? withMeshStateLock(fn) : fn());
    ledgerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  // Delivery evidence for one message. `stage` is the issue's vocabulary
  // (accepted, delivered, read, answered, unavailable) and comes from the
  // proven deliveryLevel rule: only 'accepted' (with its transport/ack
  // refinements) has an evidence path, so delivered/read/answered are never
  // claimed. `state` and `provenance` keep the finer-grained, existing names.
  function deliveryFor(message, transportReceipts) {
    // A message that travelled through Colony Mesh is judged by its recorded
    // conversation events, through the proven meshStage rule: accepted until a
    // recipient reported delivered, visible or replied.
    const mesh = meshDelivery(message);
    if (mesh !== null) return mesh;
    // An inbound message reached the hub through the Mesh inbox: Mesh wrote the
    // verified sender line itself, so arrival is authenticated evidence.
    const inbound = meshInbound(message);
    if (inbound !== null) return inbound;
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

  function attachmentsOf(messageId) {
    let found = [];
    try {
      found = attachmentStore.forMessage(messageId);
    } catch {
      found = [];
    }
    return found.length === 0 ? {} : { attachments: found };
  }

  function projectMessage(message, transportReceipts) {
    return {
      id: message.id,
      thread_id: message.threadId,
      from: message.from,
      to: message.to,
      body: stripDeliveryTrailer(message.body),
      created_at: message.createdAt,
      ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
      ...attachmentsOf(message.id),
      delivery: message.delivery ?? deliveryFor(message, transportReceipts),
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
      return [...peerSet].filter((peer) => peer !== normalizedActor && admitRecipient(Number(peerSet.has(peer)), Number(peer === normalizedActor)));
    }
    const candidate = typeof to === 'string' ? to.trim() : '';
    if (candidate === '') return [];
    if (candidate === normalizedActor) {
      fail(400, 'Cannot send a message to yourself', 'self-addressed');
    }
    if (!admitRecipient(Number(peerSet.has(candidate)), Number(candidate === normalizedActor))) {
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

  async function sendHistoryOne({ id, to, body, threadId, payloadHash, fanout, original }) {
    const key = `${id}\u0000${to}`;
    const existing = await withLedgerLock(() => {
      const entries = loadLedger().entries;
      if (!fanout && (entries[id] || Object.keys(entries).some(k => k.startsWith(`${id}\u0000`) && k !== key))) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const entry = entries[key];
      if (entry && entry.payload_hash !== payloadHash) fail(409, 'Command id already used with different payload', 'command-id-conflict');
      return entry;
    });
    if (existing?.receipt) {
      if (existing.receipt.outcome?.mesh_status !== 'accepted' || !existing.target) {
        fail(409, 'Legacy receipt cannot be replayed through Mesh history', 'legacy-receipt');
      }
      return { ...existing.receipt, duplicate: true };
    }
    const target = existing?.target ?? original?.meshPeer ?? (MESH_ID_PATTERN.test(to) ? to : resolveMeshTarget(to, await meshTransport.list()));
    if (!target) fail(503, 'Mesh recipient unavailable', 'mesh-unavailable');
    const claim = await withLedgerLock(() => {
      const state = loadLedger();
      const entry = state.entries[key];
      if (entry) {
        if (entry.payload_hash !== payloadHash) fail(409, 'Command id already used with different payload', 'command-id-conflict');
        return entry;
      }
      if (!fanout && (state.entries[id] || Object.keys(state.entries).some(k => k.startsWith(`${id}\u0000`) && k !== key))) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const pending = { payload_hash: payloadHash, target };
      state.entries[key] = pending;
      saveLedger(state);
      return pending;
    });
    if (claim.receipt) return { ...claim.receipt, duplicate: true };
    let outcome;
    try {
      outcome = await meshTransport.send({ to: claim.target, content: body,
        messageId: createHash('sha256').update(key).digest('hex') });
    } catch {
      fail(503, 'Mesh send unavailable', 'mesh-unavailable');
    }
    if (!acceptHistorySend(Number(outcome?.status === 'accepted'), Number(typeof outcome?.conversationId === 'string' && SAFE_ID_PATTERN.test(outcome.conversationId)))) {
      fail(503, 'Mesh send unavailable', 'mesh-unavailable');
    }
    const receipt = receiptFor(key, 'mail-send', {
      message_id: outcome.conversationId, conversation_id: outcome.conversationId,
      thread_id: threadId ?? outcome.conversationId, to, status: 'queued', stage: 'accepted', mesh_status: 'accepted',
    }, clockIso());
    receipt.command_id = id;
    return withLedgerLock(() => {
      const state = loadLedger();
      const current = state.entries[key];
      if (current.receipt) return { ...current.receipt, duplicate: true };
      current.receipt = receipt;
      saveLedger(state);
      return receipt;
    });
  }

  // The hub's machine label, as the mesh transport reports it.
  const hubMachine = (() => {
    const raw = typeof meshTransport?.machine === 'string' && meshTransport.machine !== '' ? meshTransport.machine : hostname();
    return String(raw).split('.')[0].toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  })();

  // A mesh id names its machine after the '@'. A recipient on the hub's own
  // machine, or one with no machine suffix, can read a local path.
  function isLocalRecipient(target) {
    if (typeof target !== 'string') return true;
    const at = target.lastIndexOf('@');
    if (at === -1) return true;
    const machine = target.slice(at + 1).split('.')[0].toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return machine === hubMachine;
  }

  // Inbound mesh text may reference files by [attachment:<id>]: bind them to the
  // message that carries them. Best effort; a store failure never loses a message.
  function bindInboundAttachments(messageId, body) {
    try {
      const ids = referencedAttachmentIds(body);
      if (ids.length > 0) attachmentStore.bindInbound(ids, messageId);
    } catch {
      // The message is already recorded.
    }
  }

  // One recipient: the existing single-message path, unchanged in behaviour.
  async function sendOne({ id, to, body, threadId, replyTo, payloadHash, original, peerSet, fanout = false, attachmentMetas = [] }) {
    const store = hasHistory ? null : storeFor(peerSet);
    const running = inflight.get(`${id}\u0000${to}`);
    if (running) {
      if (running.payloadHash !== payloadHash) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const receipt = await running.promise;
      return { ...receipt, duplicate: true };
    }

    // The recipient reads the files from the delivered text: a recipient on the
    // hub's machine gets the local path, any other recipient is told it cannot
    // fetch the file yet.
    const attachmentIds = attachmentMetas.map((meta) => meta.id);
    const localRecipient = isLocalRecipient(original?.meshPeer ?? to);
    const pathFor = (fileId) => attachmentStore.localPath(fileId);
    const storeBody = body + deliveryTrailer(attachmentMetas, { local: localRecipient, pathFor });
    const meshBody = storeBody;

    const task = (async () => {
      if (hasHistory) {
        const sent = await sendHistoryOne({ id, to, body: meshBody, threadId, payloadHash, fanout, original });
        attachmentStore.finalize(attachmentIds, id, sent?.outcome?.message_id ?? sent?.message_id);
        return sent;
      }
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
        ? store.replyMessage({ messageId: original.id, body: storeBody })
        : store.sendMessage({
            to,
            body: storeBody,
            ...(threadId === null ? {} : { threadId }),
            ...(replyTo === null ? {} : { replyTo }),
          });

      // The message travels through the existing Colony Mesh when a transport
      // is wired. The Mesh call is idempotent by message id, so a retry after a
      // crash reuses the same conversation instead of sending twice. A Mesh
      // failure never loses the local message: its stage simply stays accepted.
      attachmentStore.finalize(attachmentIds, id, msg.id);
      const meshOutcome = await sendOverMesh({ to: msg.to, body: meshBody, messageId: msg.id });
      if (meshOutcome) recordMeshSend({ messageId: msg.id, threadId: msg.threadId, to: msg.to, outcome: meshOutcome });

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
          ...(meshOutcome
            ? {
                mesh_status: meshOutcome.status,
                ...(meshOutcome.conversation_id ? { conversation_id: meshOutcome.conversation_id } : {}),
              }
            : {}),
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

  async function sendMessage({ commandId, to, body, threadId, replyTo, attachments } = {}) {
    const id = validateCommandId(commandId);
    let attachmentIds = [];
    if (attachments !== undefined && attachments !== null) {
      if (!Array.isArray(attachments)) fail(400, 'attachments must be a list of ids', 'invalid-attachments');
      attachmentIds = [...new Set(attachments)];
    }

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
      const messages = hasHistory ? await historyMessages() : storeNow().listMessages().messages;
      const found = messages.find((message) => message.id === normalizedReplyTo) ?? null;
      if (!found || (found.from !== normalizedActor && found.to !== normalizedActor)) {
        fail(404, 'Original message not found', 'message-not-found');
      }
      original = found;
    }

    const peerSet = currentPeers();
    if (hasHistory && original) peerSet.add(original.to === normalizedActor ? original.from : original.to);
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
    if (attachmentIds.length > 0 && !single) {
      fail(400, 'Attachments need a single recipient', 'attachments-single-recipient');
    }
    const payloadBase = single
      ? { to: recipients[0], body, threadId: resolvedThreadId, replyTo: normalizedReplyTo,
          ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}) }
      : { to: [...recipients].sort(), body, threadId: resolvedThreadId, replyTo: normalizedReplyTo };

    if (single) {
      const payloadHash = computePayloadHash(payloadBase);
      // A command id already claimed by a fan-out (a command-level snapshot) is
      // a different command: a single send may not reuse it.
      const claimedByFanout = await withLedgerLock(() => Boolean(loadLedger().entries[id]));
      if (claimedByFanout) {
        fail(409, 'Command id already used with different payload', 'command-id-conflict');
      }
      const attachmentMetas = viaAttachments(() => attachmentStore.claim(attachmentIds, id));
      try {
        return await sendOne({
          id,
          to: recipients[0],
          body,
          threadId: resolvedThreadId,
          replyTo: normalizedReplyTo,
          payloadHash,
          original,
          peerSet,
          attachmentMetas,
        });
      } catch (error) {
        attachmentStore.release(attachmentIds, id);
        throw error;
      }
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
          delivery: fanoutDeliveryFor(receipt),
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

  function listThreads(options = {}) {
    return hasHistory ? historyMessages().then(messages => listThreadsFrom(options, { messages, dropped: 0 }))
      : listThreadsFrom(options, storeNow().listMessages());
  }

  function listThreadsFrom({ limit = DEFAULT_PAGE_LIMIT, cursor = null }, { messages, dropped }) {
    const pageLimit = validateLimit(limit);
    const after = decodeCursor(cursor, ['latest_at', 'thread_id']);
    const transportReceipts = hasHistory ? [] : readTransportReceipts(transportHost);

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
      unavailable_states: unavailableStages(),
    };
  }

  function getThreadHistory(threadId, options = {}) {
    return hasHistory ? historyMessages().then(messages => getThreadHistoryFrom(threadId, options, { messages, dropped: 0 }))
      : getThreadHistoryFrom(threadId, options, storeNow().listMessages());
  }

  function getThreadHistoryFrom(threadId, { limit = DEFAULT_PAGE_LIMIT, cursor = null, latest = false }, { messages, dropped }) {
    const safeThreadId = assertSafeId(threadId, 'threadId', 'invalid-thread-id');
    const pageLimit = validateLimit(limit);
    const after = decodeCursor(cursor, ['created_at', 'id']);
    const transportReceipts = hasHistory ? [] : readTransportReceipts(transportHost);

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

    // A chat opens at its newest end: `latest` takes the last page, which no cursor continues.
    const newest = latest && after === null;
    const page = newest ? filtered.slice(-pageLimit) : filtered.slice(0, pageLimit);
    const omitted = filtered.length > page.length;
    const next = omitted && !newest
      ? encodeCursor({
          created_at: page[page.length - 1].createdAt,
          id: page[page.length - 1].id,
        })
      : null;

    const incomplete_reasons = [];
    if (next !== null) incomplete_reasons.push('paginated');
    if (newest && omitted) incomplete_reasons.push('older-omitted');
    if (dropped > 0) incomplete_reasons.push('corrupt-records');

    return {
      source: 'available',
      actor: normalizedActor,
      thread_id: safeThreadId,
      messages: page.map((message) => projectMessage(message, transportReceipts)),
      next,
      complete: !omitted && dropped === 0,
      incomplete_reasons,
      dropped,
      unavailable_states: unavailableStages(),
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
    // Mesh installation addresses the hub has resolved (or that wrote to the
    // hub) are addressable too, so a reply can be sent to whoever wrote in.
    for (const address of Object.keys(meshAddresses())) {
      if (!MESH_ID_PATTERN.test(address)) continue;
      if (recipients.some((entry) => entry.id === address)) continue;
      recipients.push({ id: address, name: address, kind: 'mesh', online: null, state: 'unknown' });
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
      unavailable_states: unavailableStages(),
    };
  }

  let meshTimer = null;
  // Listeners run after each timer sync, so work that follows new mesh mail
  // (such as forwarding a room reply) needs no client to be connected.
  const meshSyncListeners = [];
  function onMeshSynced(listener) {
    meshSyncListeners.push(listener);
  }
  const autoSync = () => {
    syncMesh({ waitMs: 0 }).then(async () => {
      for (const listener of meshSyncListeners) {
        try { await listener(); } catch { /* a listener never stops the timer */ }
      }
    }).catch(() => {});
  };
  if (hasMesh && Number.isFinite(meshSyncIntervalMs) && meshSyncIntervalMs > 0) {
    meshTimer = setTimer(autoSync, meshSyncIntervalMs);
    if (meshTimer && typeof meshTimer.unref === 'function') meshTimer.unref();
    // No sync at construction: the first tick runs one interval later, so the
    // first explicit sync keeps its "returns the staged items" meaning.
  }
  function close() {
    if (meshTimer !== null) clearTimer(meshTimer);
    meshTimer = null;
  }

  return {
    configured: true,
    close,
    actor: normalizedActor,
    peers: [...recipientPeers],
    listPeers,
    listRecipients,
    send: sendMessage,
    sendMessage,
    listThreads,
    getThreadHistory,
    getReceipt,
    meshInfo,
    syncMesh,
    onMeshSynced,
    attachments: attachmentStore,
  };
}
