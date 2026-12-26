import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

function assertString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readMessageFile(path) {
  try {
    const parsed = readJson(path);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.id !== 'string' || parsed.id.trim() === '') return null;
    if (typeof parsed.threadId !== 'string' || parsed.threadId.trim() === '') return null;
    if (typeof parsed.from !== 'string' || parsed.from.trim() === '') return null;
    if (typeof parsed.to !== 'string' || parsed.to.trim() === '') return null;
    if (typeof parsed.body !== 'string') return null;
    if (typeof parsed.createdAt !== 'string' || parsed.createdAt.trim() === '') return null;
    return parsed;
  } catch {
    return null;
  }
}

const DEFAULT_FILE_OPS = {
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
};

export function writeDurableJsonAtomically(path, value, fileOps = DEFAULT_FILE_OPS) {
  const ops = fileOps === DEFAULT_FILE_OPS ? DEFAULT_FILE_OPS : { ...DEFAULT_FILE_OPS, ...fileOps };
  const temporary = `${path}.${randomUUID()}.tmp`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
  let fd;
  let renamed = false;
  try {
    fd = ops.openSync(temporary, flags, 0o600);
    ops.writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
    ops.fsyncSync(fd);
    ops.closeSync(fd);
    fd = undefined;
    ops.renameSync(temporary, path);
    renamed = true;
    const dirFd = ops.openSync(dirname(path), constants.O_RDONLY);
    try {
      ops.fsyncSync(dirFd);
    } finally {
      ops.closeSync(dirFd);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { ops.closeSync(fd); } catch { /* best-effort close */ }
    }
    if (!renamed) {
      try { ops.unlinkSync(temporary); } catch { /* best-effort cleanup */ }
    }
    throw error;
  }
}

export function createStore({ root, actor, peers, now = () => new Date(), fileOps = null }) {
  const writeJsonAtomically = (path, value) => writeDurableJsonAtomically(path, value, fileOps ?? DEFAULT_FILE_OPS);
  assertString(root, 'root');
  assertString(actor, 'actor');
  if (!Array.isArray(peers) || !peers.every((peer) => typeof peer === 'string')) {
    throw new Error('peers must be an array of actor names');
  }
  const peerSet = new Set(peers);
  if (!peerSet.has(actor)) {
    throw new Error(`actor "${actor}" is not allowed`);
  }

  const messagesDir = join(root, 'messages');
  const acknowledgementsDir = join(root, 'acknowledgements');
  const watchesDir = join(root, 'watches');
  const auditPath = join(root, 'audit.jsonl');

  function ensureDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  function audit(action, target, ok = true) {
    ensureDir(root);
    const record = {
      id: randomUUID(),
      at: now().toISOString(),
      actor,
      action,
      target,
      ok,
    };
    appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  function allMessages() {
    if (!existsSync(messagesDir)) return [];
    return readdirSync(messagesDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => readJson(join(messagesDir, name)))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  }

  function listMessages() {
    if (!existsSync(messagesDir)) return { messages: [], dropped: 0 };
    const messages = [];
    let dropped = 0;
    for (const name of readdirSync(messagesDir)) {
      if (!name.endsWith('.json')) continue;
      const message = readMessageFile(join(messagesDir, name));
      if (message === null) {
        dropped += 1;
      } else {
        messages.push(message);
      }
    }
    messages.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    return { messages, dropped };
  }

  function messageById(messageId) {
    assertString(messageId, 'messageId');
    const path = join(messagesDir, `${messageId}.json`);
    if (!existsSync(path)) throw new Error(`message "${messageId}" was not found`);
    return readJson(path);
  }

  function acknowledgementPath(messageId, acknowledgementActor) {
    return join(acknowledgementsDir, `${messageId}.${acknowledgementActor}.json`);
  }

  function readAcknowledgement(messageId, ackActor) {
    assertString(messageId, 'messageId');
    assertString(ackActor, 'ackActor');
    const path = acknowledgementPath(messageId, ackActor);
    if (!existsSync(path)) return null;
    try {
      const parsed = readJson(path);
      if (
        !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof parsed.messageId !== 'string' || parsed.messageId.trim() === ''
        || typeof parsed.actor !== 'string' || parsed.actor.trim() === ''
        || typeof parsed.acknowledgedAt !== 'string' || parsed.acknowledgedAt.trim() === ''
      ) {
        return { corrupt: true };
      }
      return parsed;
    } catch {
      return { corrupt: true };
    }
  }

  function sendMessage({ to, body, threadId = randomUUID(), replyTo } = {}) {
    assertString(to, 'to');
    assertString(body, 'body');
    assertString(threadId, 'threadId');
    if (!peerSet.has(to)) throw new Error(`recipient "${to}" is not allowed`);
    if (to === actor) throw new Error('cannot send a message to the same actor');
    if (body.length > 20_000) throw new Error('message body exceeds 20000 characters');
    if (replyTo !== undefined) assertString(replyTo, 'replyTo');

    const message = {
      id: randomUUID(),
      threadId,
      from: actor,
      to,
      body,
      createdAt: now().toISOString(),
      ...(replyTo === undefined ? {} : { replyTo }),
    };
    ensureDir(messagesDir);
    writeJsonAtomically(join(messagesDir, `${message.id}.json`), message);
    audit('message_send', to);
    return message;
  }

  function inbox() {
    return allMessages().filter(
      (message) =>
        message.to === actor && !existsSync(acknowledgementPath(message.id, actor)),
    );
  }

  function ackMessage({ messageId } = {}) {
    const message = messageById(messageId);
    if (message.to !== actor) {
      throw new Error('only the recipient can acknowledge a message');
    }
    ensureDir(acknowledgementsDir);
    const path = acknowledgementPath(message.id, actor);
    if (!existsSync(path)) {
      writeJsonAtomically(path, {
        messageId: message.id,
        actor,
        acknowledgedAt: now().toISOString(),
      });
      audit('message_ack', message.id);
    }
    return { messageId: message.id, actor, acknowledged: true };
  }

  // Retention: remove one stored message and its acknowledgement files. Only
  // the owner's mail service calls this, after pruning by age or count; it is
  // never reachable from a request.
  function deleteMessage({ messageId } = {}) {
    assertString(messageId, 'messageId');
    const path = join(messagesDir, `${messageId}.json`);
    if (!existsSync(path)) return { removed: false };
    try {
      rmSync(path, { force: true });
      if (existsSync(acknowledgementsDir)) {
        for (const name of readdirSync(acknowledgementsDir)) {
          if (name.startsWith(`${messageId}.`) && name.endsWith('.json')) {
            rmSync(join(acknowledgementsDir, name), { force: true });
          }
        }
      }
    } catch {
      return { removed: false };
    }
    return { removed: true };
  }

  // Inbound: a message that arrived from a peer (for example over Colony Mesh)
  // and is recorded as delivered to this actor. The id is the caller's, so a
  // replayed inbound item lands on the same record instead of a second copy.
  function recordInbound({ id, from, body, threadId, replyTo, createdAt } = {}) {
    assertString(from, 'from');
    assertString(body, 'body');
    if (from === actor) throw new Error('cannot record a message from the same actor');
    if (body.length > 20_000) throw new Error('message body exceeds 20000 characters');
    const messageId = id === undefined ? randomUUID() : assertString(id, 'id');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(messageId) || messageId.includes('..')) {
      throw new Error('id must be a safe identifier');
    }
    const path = join(messagesDir, `${messageId}.json`);
    if (existsSync(path)) return { message: readJson(path), duplicate: true };
    const message = {
      id: messageId,
      threadId: threadId === undefined ? randomUUID() : assertString(threadId, 'threadId'),
      from,
      to: actor,
      body,
      createdAt: createdAt === undefined ? now().toISOString() : assertString(createdAt, 'createdAt'),
      ...(replyTo === undefined ? {} : { replyTo: assertString(replyTo, 'replyTo') }),
    };
    ensureDir(messagesDir);
    writeJsonAtomically(path, message);
    audit('message_inbound', from);
    return { message, duplicate: false };
  }

  function replyMessage({ messageId, body } = {}) {
    const original = messageById(messageId);
    if (original.to !== actor) {
      throw new Error('only the recipient can reply to a message');
    }
    return sendMessage({
      to: original.from,
      body,
      threadId: original.threadId,
      replyTo: original.id,
    });
  }

  function watchPath(key) {
    return join(watchesDir, `${encodeURIComponent(key)}.json`);
  }

  function saveWatch(watch) {
    assertString(watch?.key, 'watch.key');
    ensureDir(watchesDir);
    writeJsonAtomically(watchPath(watch.key), watch);
    audit('pr_watch', watch.key);
    return watch;
  }

  function loadWatch(key) {
    assertString(key, 'watch key');
    const path = watchPath(key);
    return existsSync(path) ? readJson(path) : null;
  }

  return {
    actor,
    peers: [...peerSet],
    ackMessage,
    audit,
    deleteMessage,
    inbox,
    listMessages,
    loadWatch,
    readAcknowledgement,
    recordInbound,
    replyMessage,
    saveWatch,
    sendMessage,
  };
}
