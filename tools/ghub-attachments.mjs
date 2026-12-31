// ghub-attachments - the chat attachment store (#336).
//
// Files live under <dir>/files/<id>, where the id is generated here; the
// sender's name is display text only. <dir>/index.json holds the metadata. Both
// the hub and the hub's MCP server open the same directory, so every change
// runs under a directory lock. The directory is private to the hub's user.
//
// The decisions (size and count limits, quota eviction order, lifetimes, bind
// once) are the proven functions of ghub-attachment-rules.ts. File contents and
// credentials never reach the index, an error, a receipt or an event.

import { randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { writeDurableJsonAtomically } from './ghub-mcp-store.mjs';
import {
  attachmentAdmit, attachmentBindable, attachmentExpired, evictFirst, inboundBind, quotaToFree,
} from './ghub-attachment-rules.ts';

const MIB = 1024 * 1024;
export const DEFAULT_ATTACHMENT_LIMITS = Object.freeze({
  maxFileBytes: 10 * MIB,
  maxFiles: 4,
  quotaBytes: 500 * MIB,
  retentionDays: 30,
  unattachedSeconds: 3600,
});

export const ATTACHMENT_ID_PATTERN = /^[a-f0-9]{32}$/;
const REFERENCE_PATTERN = /\[attachment:([a-f0-9]{32})\]/g;
export const DELIVERY_MARKER = '\n\n[delivery-attachments]';
const MAX_NAME_CHARS = 120;
const MAX_TOMBSTONES = 5000;
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 15000;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

export class AttachmentError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.name = 'AttachmentError';
    this.status = status;
    this.reason = reason;
  }
}

function fail(status, message, reason) {
  throw new AttachmentError(status, message, reason);
}

// The type comes from the file's own bytes. Returns the type or null.
export function sniffType(bytes) {
  const b = bytes;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
  // Control characters other than tab, newline, form feed and carriage return
  // mean a binary file, not text.
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) return null;
  // SVG and XML can run script when opened, so they are refused even though
  // their bytes are valid text. HTML stays allowed: text is only ever served
  // as text/plain.
  const head = text.replace(/^\uFEFF/, '').slice(0, 65536);
  if (/^\s*<\?xml/i.test(head) || /<svg[\s>/]/i.test(head)) return null;
  return 'text/plain';
}

// Display text only: no directory part, no control characters, bounded length.
export function sanitizeName(value) {
  let name = typeof value === 'string' ? value : '';
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (name === '' || name === '.' || name === '..') name = 'file';
  return name.length > MAX_NAME_CHARS ? name.slice(0, MAX_NAME_CHARS) : name;
}

export function referencedAttachmentIds(body) {
  if (typeof body !== 'string') return [];
  const ids = [];
  for (const match of body.matchAll(REFERENCE_PATTERN)) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

function sleep(ms) {
  Atomics.wait(SLEEP, 0, 0, ms);
}

export function createAttachmentStore({ dir, limits = {}, now = () => new Date() } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new Error('dir must be a non-empty string');
  const config = { ...DEFAULT_ATTACHMENT_LIMITS };
  for (const [key, value] of Object.entries(limits ?? {})) {
    if (!(key in config)) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`attachment limit ${key} must be a positive integer`);
    config[key] = value;
  }
  const filesDir = join(dir, 'files');
  const indexPath = join(dir, 'index.json');
  const lockPath = join(dir, 'lock');

  function nowMs() {
    const value = typeof now === 'function' ? now() : now;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(ms)) fail(500, 'Attachment clock is invalid', 'clock-invalid');
    return ms;
  }

  function ensure() {
    mkdirSync(filesDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); chmodSync(filesDir, 0o700); } catch { /* best effort */ }
  }

  function withLock(fn) {
    ensure();
    const started = Date.now();
    for (;;) {
      try {
        mkdirSync(lockPath, { mode: 0o700 });
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) { rmSync(lockPath, { recursive: true, force: true }); continue; }
        } catch { continue; }
        if (Date.now() - started > LOCK_WAIT_MS) fail(503, 'Attachment store busy', 'attachment-busy');
        sleep(10);
      }
    }
    try {
      return fn();
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  }

  function load() {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') return parsed;
    } catch { /* an absent or damaged index starts empty */ }
    return { version: 1, entries: {} };
  }

  function save(state) {
    writeDurableJsonAtomically(indexPath, state);
  }

  function filePath(id) {
    return join(filesDir, id);
  }

  function removeFile(id) {
    try { unlinkSync(filePath(id)); } catch { /* already gone */ }
  }

  function expire(state, entry, reason) {
    removeFile(entry.id);
    entry.expired = reason;
  }

  // Retention and the unattached lifetime. Returns true when anything expired.
  function sweep(state) {
    const at = nowMs();
    let changed = false;
    for (const entry of Object.values(state.entries)) {
      if (entry.expired) continue;
      const age = Math.max(0, Math.floor((at - entry.createdAt) / 1000));
      const bound = entry.owner ? 1 : 0;
      if (attachmentExpired(age, bound, config.retentionDays * 86400, config.unattachedSeconds) === 1) {
        expire(state, entry, bound ? 'retention' : 'unattached');
        changed = true;
      }
    }
    const tombstones = Object.values(state.entries).filter((entry) => entry.expired);
    if (tombstones.length > MAX_TOMBSTONES) {
      tombstones.sort((a, b) => a.createdAt - b.createdAt);
      for (const entry of tombstones.slice(0, tombstones.length - MAX_TOMBSTONES)) delete state.entries[entry.id];
      changed = true;
    }
    return changed;
  }

  // The oldest live file, by the proven eviction order.
  function oldestLive(state) {
    let oldest = null;
    for (const entry of Object.values(state.entries)) {
      if (entry.expired) continue;
      if (oldest === null || evictFirst(oldest.createdAt, entry.createdAt) === 1) oldest = entry;
    }
    return oldest;
  }

  function liveBytes(state) {
    let total = 0;
    for (const entry of Object.values(state.entries)) if (!entry.expired) total += entry.size;
    return total;
  }

  function describe(entry) {
    return {
      id: entry.id,
      name: entry.name,
      type: entry.type,
      size: entry.size,
      ...(entry.expired ? { expired: true } : {}),
    };
  }

  // Stores one file. The type is decided from the bytes.
  function add({ bytes, name } = {}) {
    if (!Buffer.isBuffer(bytes)) fail(400, 'Attachment bytes are required', 'invalid-attachment');
    if (bytes.length > config.maxFileBytes) fail(413, 'Attachment is too large', 'attachment-too-large');
    const type = sniffType(bytes);
    if (attachmentAdmit(bytes.length, config.maxFileBytes, 0, config.maxFiles, type === null ? 0 : 1) !== 1) {
      if (bytes.length < 1) fail(400, 'Attachment is empty', 'attachment-empty');
      fail(415, 'Attachment type is not allowed', 'attachment-type-not-allowed');
    }
    return withLock(() => {
      const state = load();
      sweep(state);
      let toFree = quotaToFree(liveBytes(state), bytes.length, config.quotaBytes);
      while (toFree > 0) {
        const victim = oldestLive(state);
        if (victim === null) break;
        expire(state, victim, 'quota');
        toFree -= victim.size;
      }
      const id = randomBytes(16).toString('hex');
      writeFileSync(filePath(id), bytes, { mode: 0o600 });
      const entry = {
        id, name: sanitizeName(name), type, size: bytes.length, createdAt: nowMs(),
        owner: null, messageId: null, expired: null,
      };
      state.entries[id] = entry;
      save(state);
      return describe(entry);
    });
  }

  function lookup(state, id) {
    if (typeof id !== 'string' || !ATTACHMENT_ID_PATTERN.test(id)) fail(404, 'Attachment not found', 'attachment-not-found');
    const entry = state.entries[id];
    if (!entry) fail(404, 'Attachment not found', 'attachment-not-found');
    return entry;
  }

  // Bytes and metadata for a fetch. An expired file answers 410.
  function read(id) {
    return withLock(() => {
      const state = load();
      if (sweep(state)) save(state);
      const entry = lookup(state, id);
      if (entry.expired) fail(410, 'Attachment expired', 'attachment-expired');
      let bytes;
      try {
        bytes = readFileSync(filePath(entry.id));
      } catch {
        expire(state, entry, 'missing');
        save(state);
        fail(410, 'Attachment expired', 'attachment-expired');
      }
      return { meta: describe(entry), bytes };
    });
  }

  // A message takes the ids. An id binds to one message: another owner is
  // refused. The same owner (a replayed command) takes it again.
  function claim(ids, owner) {
    if (!Array.isArray(ids)) fail(400, 'attachments must be a list of ids', 'invalid-attachments');
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    for (const id of unique) {
      if (typeof id !== 'string' || !ATTACHMENT_ID_PATTERN.test(id)) fail(400, 'Invalid attachment id', 'invalid-attachments');
    }
    return withLock(() => {
      const state = load();
      if (sweep(state)) save(state);
      const entries = unique.map((id) => lookup(state, id));
      entries.forEach((entry, index) => {
        if (entry.expired) fail(410, 'Attachment expired', 'attachment-expired');
        if (attachmentAdmit(entry.size, config.maxFileBytes, index, config.maxFiles, 1) !== 1) {
          fail(400, `A message holds at most ${config.maxFiles} attachments`, 'too-many-attachments');
        }
        const boundCount = entry.owner && entry.owner !== owner ? 1 : 0;
        if (attachmentBindable(boundCount) !== 1) fail(409, 'Attachment already belongs to a message', 'attachment-already-bound');
      });
      for (const entry of entries) entry.owner = owner;
      save(state);
      return entries.map(describe);
    });
  }

  // The message exists: record which one holds the ids.
  function finalize(ids, owner, messageId) {
    if (!ids || ids.length === 0) return;
    withLock(() => {
      const state = load();
      for (const id of ids) {
        const entry = state.entries[id];
        if (entry && entry.owner === owner && !entry.messageId) entry.messageId = messageId;
      }
      save(state);
    });
  }

  // An inbound mesh message references ids: a free file binds to it. A file
  // another message holds, an unknown id and an expired file are left alone, and
  // taking the same message in again changes nothing.
  function bindInbound(ids, messageId) {
    if (!Array.isArray(ids) || ids.length === 0 || typeof messageId !== 'string' || messageId === '') return;
    const owner = `inbound:${messageId}`;
    const valid = [...new Set(ids)].filter((id) => typeof id === 'string' && ATTACHMENT_ID_PATTERN.test(id));
    if (valid.length === 0) return;
    withLock(() => {
      const state = load();
      let changed = sweep(state);
      let bound = 0;
      for (const id of valid) {
        const entry = state.entries[id];
        if (!entry || entry.expired) continue;
        const heldBySame = entry.owner === owner ? 1 : 0;
        const heldByOther = entry.owner && !heldBySame ? 1 : 0;
        if (inboundBind(heldByOther, heldBySame) !== 1) continue;
        if (attachmentAdmit(entry.size, config.maxFileBytes, bound, config.maxFiles, 1) !== 1) continue;
        entry.owner = owner;
        entry.messageId = messageId;
        bound += 1;
        changed = true;
      }
      if (changed) save(state);
    });
  }

  // The send failed before a message existed: free the claim.
  function release(ids, owner) {
    if (!ids || ids.length === 0) return;
    withLock(() => {
      const state = load();
      for (const id of ids) {
        const entry = state.entries[id];
        if (entry && entry.owner === owner && !entry.messageId) entry.owner = null;
      }
      save(state);
    });
  }

  // Metadata of the files a message holds (expired ones are marked).
  function forMessage(messageId) {
    const state = load();
    const at = nowMs();
    const found = [];
    for (const entry of Object.values(state.entries)) {
      if (entry.messageId !== messageId) continue;
      const age = Math.max(0, Math.floor((at - entry.createdAt) / 1000));
      const lapsed = entry.expired || attachmentExpired(age, 1, config.retentionDays * 86400, config.unattachedSeconds) === 1;
      found.push(describe(lapsed ? { ...entry, expired: entry.expired ?? 'retention' } : entry));
    }
    return found;
  }

  function localPath(id) {
    return existsSync(filePath(id)) ? filePath(id) : null;
  }

  // Copies a local file into the store (the agent tool).
  function addFromPath(path) {
    if (typeof path !== 'string' || path.trim() === '') fail(400, 'path must be a non-empty string', 'invalid-path');
    let info;
    try {
      info = statSync(path);
    } catch {
      fail(404, 'File not found', 'file-not-found');
    }
    if (!info.isFile()) fail(400, 'path must name a regular file', 'invalid-path');
    if (info.size > config.maxFileBytes) fail(413, 'Attachment is too large', 'attachment-too-large');
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      fail(404, 'File not found', 'file-not-found');
    }
    return add({ bytes, name: path });
  }

  return {
    limits: { ...config }, add, addFromPath, read, claim, finalize, bindInbound, release, forMessage, localPath, sweep: () => withLock(() => {
      const state = load();
      if (sweep(state)) save(state);
    }),
  };
}

// Text appended to a delivered message so the recipient finds the files. A
// recipient on the hub's machine gets the local path; any other recipient gets
// the name, type and size and is told it cannot fetch the file yet.
export function deliveryTrailer(metas, { local, pathFor }) {
  if (!metas || metas.length === 0) return '';
  const lines = metas.map((meta) => {
    const facts = `${meta.name} (${meta.type}, ${meta.size} bytes)`;
    const path = local ? pathFor(meta.id) : null;
    return path ? `- ${facts} path: ${path}` : `- ${facts} cannot be fetched from this machine yet`;
  });
  return `${DELIVERY_MARKER}\n${lines.join('\n')}`;
}

export function stripDeliveryTrailer(body) {
  if (typeof body !== 'string') return body;
  const at = body.indexOf(DELIVERY_MARKER);
  return at === -1 ? body : body.slice(0, at);
}
