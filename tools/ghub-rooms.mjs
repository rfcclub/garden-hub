// ghub-rooms - chat rooms (#334): a persistent room with fixed members and one
// shared timeline, on top of the colony chat mail service.
//
// A room never opens a second delivery path. Every delivery is one
// `mail.sendMessage` to one member, so the existing Mesh send, the fan-out
// idempotency and the per-recipient delivery state apply unchanged. A member's
// reply comes back through the same mail service (the thread of the delivery it
// answers) and is copied into the room timeline with its sender.
//
// Delivery rules (decided by the proven functions in ghub-rooms-rules.ts):
//   - an owner message goes to every current member;
//   - a member's reply goes only to a member it mentions as @name, and one owner
//     message allows FORWARD_LIMIT such forwards in total, however long or
//     branched the chain; a forward the limit stops leaves a notice;
//   - a delivery carries the room name, the member list and the room messages
//     that member has not received yet, bounded in count and bytes, and says how
//     many were left out; only messages whose member list at send time included
//     the member are carried;
//   - one message is delivered to one member at most once, and a resent command
//     id replays the stored message and delivers nothing again.
//
// State lives in <dir>/rooms.json (private, atomic, fsynced), so rooms, their
// timelines and unread state survive a restart. Text is only rendered as text by
// the clients; it is never interpreted here.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDurableJsonAtomically } from './ghub-mcp-store.mjs';
import { carryMessage, forwardDecision, forwardsAfter, inRoomAt, mayDeliver, roomCommand } from './ghub-rooms-rules.ts';

const STATE_FILE = 'rooms.json';
const STATE_VERSION = 1;
export const FORWARD_LIMIT = 2;
export const MAX_ROOMS = 100;
export const MAX_MEMBERS = 32;
export const MAX_NAME_CHARS = 80;
export const MAX_ROOM_BODY_CHARS = 10_000;
export const MAX_CONTEXT_MESSAGES = 20;
export const MAX_CONTEXT_BYTES = 8_000;
const CONTEXT_CLIP_CHARS = 1_000;
const MAX_TIMELINE = 500;
const MAX_COMMANDS = 500;
const SCAN_WINDOW = 100;
const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROOM_ID_PATTERN = /^rm-[a-f0-9]{12}$/;

export class RoomError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.name = 'RoomError';
    this.status = status;
    this.reason = reason;
  }
}

function fail(status, message, reason) {
  throw new RoomError(status, message, reason);
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (name === '' || name.length > MAX_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(name)) {
    fail(400, 'Invalid room name', 'invalid-room-name');
  }
  return name;
}

function cleanBody(value) {
  if (typeof value !== 'string' || value.trim() === '') fail(400, 'Message body must not be empty', 'empty-body');
  if (value.length > MAX_ROOM_BODY_CHARS) {
    fail(400, `Message body exceeds ${MAX_ROOM_BODY_CHARS} characters`, 'body-too-long');
  }
  return value;
}

function cleanCommandId(value) {
  if (typeof value !== 'string' || !COMMAND_ID_PATTERN.test(value)
    || Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
    fail(400, 'Invalid commandId', 'invalid-command-id');
  }
  return value;
}

/** Members a text mentions as @name, in order of first mention. */
export function mentionedMembers(text, members) {
  const found = [];
  if (typeof text !== 'string') return found;
  const locals = new Map();
  for (const member of members) {
    const local = member.includes('@') ? member.split('@')[0].toLowerCase() : null;
    if (local) locals.set(local, locals.has(local) ? null : member);
  }
  for (const match of text.matchAll(/(^|[^A-Za-z0-9._@-])@([A-Za-z0-9][A-Za-z0-9._@-]*)/g)) {
    const token = match[2].replace(/[._@-]+$/, '').toLowerCase();
    let hit = members.find((member) => member.toLowerCase() === token) ?? null;
    if (hit === null && locals.get(token)) hit = locals.get(token);
    if (hit !== null && !found.includes(hit)) found.push(hit);
  }
  return found;
}

function emptyState() {
  return { version: STATE_VERSION, rooms: {} };
}

function readState(path) {
  if (!existsSync(path)) return emptyState();
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    if (stored.version !== STATE_VERSION) return null;
    if (!stored.rooms || typeof stored.rooms !== 'object' || Array.isArray(stored.rooms)) return null;
    return stored;
  } catch {
    return null;
  }
}

export function createRoomService({ dir, mail, now = () => new Date(), fileOps = null } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new Error('dir must be a non-empty string');
  if (!mail || typeof mail.sendMessage !== 'function' || typeof mail.listRecipients !== 'function'
    || typeof mail.getThreadHistory !== 'function') {
    throw new Error('mail must be the colony chat mail service');
  }
  const statePath = join(dir, STATE_FILE);
  let state = null;
  let queue = Promise.resolve();
  // Delivery evidence read from the mail service, shown beside each delivery.
  const deliveryViews = new Map();

  function clockIso() {
    const value = typeof now === 'function' ? now() : now;
    return new Date(value instanceof Date ? value.getTime() : Date.parse(value)).toISOString();
  }

  function load() {
    if (state !== null) return state;
    const stored = readState(statePath);
    if (stored === null) fail(503, 'Room state unavailable', 'rooms-state-corrupt');
    state = stored;
    return state;
  }

  function save() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeDurableJsonAtomically(statePath, state, fileOps ?? undefined);
  }

  function serial(fn) {
    const run = queue.then(fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function roomOf(roomId) {
    if (typeof roomId !== 'string' || !ROOM_ID_PATTERN.test(roomId)) fail(404, 'Room not found', 'room-not-found');
    const room = load().rooms[roomId];
    if (!room) fail(404, 'Room not found', 'room-not-found');
    return room;
  }

  function addressable() {
    const known = new Set();
    for (const entry of mail.listRecipients().recipients ?? []) {
      if (entry && typeof entry.id === 'string') known.add(entry.id);
    }
    return known;
  }

  function cleanMember(value, known) {
    const member = typeof value === 'string' ? value.trim() : '';
    if (member === '' || member === mail.actor || !known.has(member)) {
      fail(400, 'Invalid member', 'invalid-member');
    }
    return member;
  }

  function appendMessage(room, message) {
    room.seq += 1;
    const entry = { seq: room.seq, id: `m${room.seq}`, at: clockIso(), received: {}, deliveries: {}, ...message };
    room.messages.push(entry);
    if (room.messages.length > MAX_TIMELINE) {
      const dropped = room.messages.splice(0, room.messages.length - MAX_TIMELINE);
      const gone = new Set(dropped.map((m) => m.id));
      for (const [mailId, roomId] of Object.entries(room.seen)) if (gone.has(roomId)) delete room.seen[mailId];
    }
    return entry;
  }

  function notice(room, body) {
    return appendMessage(room, { kind: 'notice', from: 'hub', body, members: [], root: null });
  }

  // ---- delivery --------------------------------------------------------

  // The text one member receives: the room, its members, the room messages the
  // member has not received yet (bounded, newest kept) and the new message.
  function composeDelivery(room, trigger, member) {
    const pending = room.messages.filter((m) => m.id !== trigger.id && m.kind !== 'notice'
      && carryMessage(m.members.includes(member) ? 1 : 0, m.received[member] ? 1 : 0) === 1);
    const lines = [];
    let bytes = 0;
    for (let i = pending.length - 1; i >= 0 && lines.length < MAX_CONTEXT_MESSAGES; i -= 1) {
      const text = pending[i].body.length > CONTEXT_CLIP_CHARS
        ? `${pending[i].body.slice(0, CONTEXT_CLIP_CHARS)} [cut]` : pending[i].body;
      const line = `${pending[i].from}: ${text}`;
      const size = Buffer.byteLength(line, 'utf8') + 1;
      if (bytes + size > MAX_CONTEXT_BYTES) break;
      bytes += size;
      lines.unshift(line);
    }
    const omitted = pending.length - lines.length;
    for (const m of pending) m.received[member] = true;
    trigger.received[member] = true;
    const head = [
      `[room "${room.name}"] members: ${room.members.join(', ')}`,
      lines.length > 0 || omitted > 0
        ? `Room messages you had not received yet (${lines.length} shown, ${omitted} omitted):`
        : 'No earlier room messages you had not received.',
      ...lines,
      '---',
      `New message from ${trigger.from}:`,
      trigger.body,
    ];
    return head.join('\n');
  }

  async function sendDelivery(room, trigger, member) {
    const delivery = trigger.deliveries[member];
    try {
      const receipt = await mail.sendMessage({ commandId: delivery.command_id, to: member, body: delivery.body });
      const outcome = receipt && receipt.outcome ? receipt.outcome : {};
      delivery.status = 'sent';
      delivery.mail_message_id = typeof outcome.message_id === 'string' ? outcome.message_id : null;
      delivery.thread_id = typeof outcome.thread_id === 'string' ? outcome.thread_id : null;
      delete delivery.body;
      delete delivery.error;
    } catch (error) {
      const status = error && Number.isInteger(error.status) ? error.status : 503;
      delivery.error = (error && error.reason) || 'send-failed';
      // A refusal the request itself caused is final; anything else is retried.
      if (status >= 400 && status < 500 && delivery.error !== 'command-id-conflict') {
        delivery.status = 'failed';
        delete delivery.body;
      }
    }
    save();
  }

  // Claim one delivery (once per message and member), then send it.
  async function deliver(room, trigger, member) {
    const existing = trigger.deliveries[member];
    if (mayDeliver(existing ? 1 : 0) !== 1) return;
    trigger.deliveries[member] = {
      status: 'pending',
      command_id: `rm-${room.id.slice(3)}-${trigger.id}-${shortHash(member)}`,
      body: composeDelivery(room, trigger, member),
    };
    save();
    await sendDelivery(room, trigger, member);
  }

  async function resumePending(room) {
    for (const message of room.messages) {
      for (const [member, delivery] of Object.entries(message.deliveries)) {
        if (delivery.status === 'pending' && typeof delivery.body === 'string') {
          await sendDelivery(room, message, member);
        }
      }
    }
  }

  // ---- replies ---------------------------------------------------------

  async function threadMessages(threadId) {
    const found = [];
    let cursor = null;
    for (let page = 0; page < 3; page += 1) {
      const result = await mail.getThreadHistory(threadId, { limit: 100, ...(cursor ? { cursor } : {}) });
      found.push(...(result.messages ?? []));
      if (!result.next) break;
      cursor = result.next;
    }
    return found;
  }

  // The members the room had at a moment. A room stored before stays were
  // recorded keeps its current members.
  function membersAt(room, atIso) {
    const wrote = Date.parse(atIso);
    const stays = room.stays ?? {};
    if (Number.isNaN(wrote)) return [...room.members];
    const found = [];
    for (const [member, list] of Object.entries(stays)) {
      if (list.some(([joined, left]) => inRoomAt(joined, left, wrote) === 1)) found.push(member);
    }
    for (const member of room.members) {
      if (!stays[member] && !found.includes(member)) found.push(member);
    }
    return found;
  }

  function openStay(room, member) {
    room.stays ??= {};
    (room.stays[member] ??= []).push([Date.parse(clockIso()), -1]);
  }

  function closeStay(room, member) {
    const list = room.stays?.[member];
    const open = list?.find((stay) => stay[1] < 0);
    if (open) open[1] = Date.parse(clockIso());
  }

  async function ingestReplies(room) {
    const candidates = [];
    const recent = room.messages.filter((m) => m.kind !== 'notice').slice(-SCAN_WINDOW);
    const threads = new Map();
    for (const message of recent) {
      for (const [member, delivery] of Object.entries(message.deliveries)) {
        if (delivery.status === 'sent' && delivery.thread_id) {
          threads.set(delivery.thread_id, { trigger: message, member });
        }
      }
    }
    for (const [threadId, origin] of threads) {
      let messages;
      try {
        messages = await threadMessages(threadId);
      } catch {
        continue;
      }
      for (const item of messages) {
        if (item.id === origin.trigger.deliveries[origin.member].mail_message_id) {
          deliveryViews.set(`${room.id}|${origin.trigger.id}|${origin.member}`, item.delivery ?? null);
          continue;
        }
        if (item.from === mail.actor || room.seen[item.id] || typeof item.body !== 'string') continue;
        candidates.push({ item, origin });
      }
    }
    candidates.sort((a, b) => String(a.item.created_at).localeCompare(String(b.item.created_at))
      || String(a.item.id).localeCompare(String(b.item.id)));
    for (const { item, origin } of candidates) {
      if (room.seen[item.id]) continue;
      const writtenAt = typeof item.created_at === 'string' && item.created_at !== '' ? item.created_at : clockIso();
      const reply = appendMessage(room, {
        kind: 'reply',
        from: origin.member,
        body: item.body.slice(0, MAX_ROOM_BODY_CHARS),
        members: membersAt(room, writtenAt),
        root: origin.trigger.root,
        reply_to: origin.trigger.id,
      });
      reply.at = typeof item.created_at === 'string' && item.created_at !== '' ? item.created_at : reply.at;
      reply.received[origin.member] = true;
      room.seen[item.id] = reply.id;
      save();
      await forwardReply(room, reply);
    }
  }

  // A reply triggers a delivery only to a member it mentions, and only while its
  // owner message still has forwards left.
  async function forwardReply(room, reply) {
    const mentioned = mentionedMembers(reply.body, room.members);
    for (const member of room.members) {
      if (member === reply.from) continue;
      if (!reply.members.includes(member)) continue;
      const isMentioned = mentioned.includes(member) ? 1 : 0;
      const used = room.forwards[reply.root] ?? 0;
      const decision = forwardDecision(0, isMentioned, used, FORWARD_LIMIT);
      if (decision === 0) continue;
      room.forwards[reply.root] = forwardsAfter(0, isMentioned, used, FORWARD_LIMIT);
      if (decision === 2) {
        notice(room, `Forward to ${member} stopped: this message already had ${FORWARD_LIMIT} forwards.`);
        save();
        continue;
      }
      save();
      await deliver(room, reply, member);
    }
  }

  async function refresh(room) {
    if (typeof mail.syncMesh === 'function') {
      try { await mail.syncMesh(); } catch { /* the Mesh may be unconfigured or briefly away */ }
    }
    await resumePending(room);
    await ingestReplies(room);
  }

  // The timer path: ingest and forward replies in every room, without a reader.
  // The mesh was just synced by the caller. Seen ids make a repeat a no-op.
  function sweep() {
    return serial(async () => {
      for (const room of Object.values(load().rooms)) {
        await resumePending(room);
        await ingestReplies(room);
      }
    });
  }

  // ---- views -----------------------------------------------------------

  function unreadOf(room) {
    return room.messages.filter((m) => m.seq > room.read_seq && m.kind !== 'owner').length;
  }

  function summary(room) {
    const last = room.messages[room.messages.length - 1] ?? null;
    return {
      id: room.id,
      name: room.name,
      members: [...room.members],
      unread: unreadOf(room),
      message_count: room.messages.length,
      created_at: room.created_at,
      latest_at: last ? last.at : room.created_at,
      latest_body: last ? last.body.slice(0, 200) : null,
      // Who wrote the latest message, so a client can tell a member's reply
      // from the owner's own message and notify once per message (#353).
      latest_id: last ? last.id : null,
      latest_kind: last ? last.kind : null,
    };
  }

  function deliveryState(room, message, member, delivery) {
    const evidence = deliveryViews.get(`${room.id}|${message.id}|${member}`);
    if (evidence) return evidence;
    if (delivery.status === 'sent') return { stage: 'accepted', state: 'queued', provenance: 'mail-store' };
    if (delivery.status === 'failed') return { stage: 'unavailable', state: 'failed', provenance: 'none', observed_at: null };
    return { stage: 'accepted', state: 'pending', provenance: 'room', observed_at: null };
  }

  function detail(room) {
    return {
      ...summary(room),
      read_seq: room.read_seq,
      forward_limit: FORWARD_LIMIT,
      messages: room.messages.map((m) => ({
        id: m.id,
        seq: m.seq,
        kind: m.kind,
        from: m.from,
        body: m.body,
        at: m.at,
        members: [...m.members],
        ...(m.reply_to ? { reply_to: m.reply_to } : {}),
        deliveries: Object.entries(m.deliveries).map(([member, delivery]) => ({
          member,
          status: delivery.status,
          ...(delivery.error ? { error: delivery.error } : {}),
          delivery: deliveryState(room, m, member, delivery),
        })),
      })),
    };
  }

  // ---- operations ------------------------------------------------------

  function listRooms() {
    return serial(() => {
      const rooms = Object.values(load().rooms).map(summary)
        .sort((a, b) => b.latest_at.localeCompare(a.latest_at) || a.id.localeCompare(b.id));
      return { source: 'available', actor: mail.actor, forward_limit: FORWARD_LIMIT, rooms };
    });
  }

  function getRoom(roomId) {
    return serial(async () => {
      const room = roomOf(roomId);
      await refresh(room);
      return { source: 'available', room: detail(room) };
    });
  }

  function createRoom({ name, members = [] } = {}) {
    return serial(() => {
      const roomName = cleanName(name);
      if (!Array.isArray(members)) fail(400, 'Invalid members', 'invalid-member');
      if (Object.keys(load().rooms).length >= MAX_ROOMS) fail(400, 'Too many rooms', 'too-many-rooms');
      const known = addressable();
      const list = [];
      for (const entry of members) {
        const member = cleanMember(entry, known);
        if (!list.includes(member)) list.push(member);
      }
      if (list.length > MAX_MEMBERS) fail(400, 'Too many members', 'too-many-members');
      const room = {
        id: `rm-${randomBytes(6).toString('hex')}`,
        name: roomName,
        members: list,
        created_at: clockIso(),
        seq: 0,
        read_seq: 0,
        messages: [],
        forwards: {},
        commands: {},
        seen: {},
      };
      for (const member of list) openStay(room, member);
      load().rooms[room.id] = room;
      save();
      return { source: 'available', room: detail(room) };
    });
  }

  function renameRoom(roomId, name) {
    return serial(() => {
      const room = roomOf(roomId);
      room.name = cleanName(name);
      save();
      return { source: 'available', room: detail(room) };
    });
  }

  function deleteRoom(roomId) {
    return serial(() => {
      const room = roomOf(roomId);
      delete load().rooms[room.id];
      save();
      return { source: 'available', deleted: room.id };
    });
  }

  function addMember(roomId, value) {
    return serial(async () => {
      const room = roomOf(roomId);
      const member = cleanMember(value, addressable());
      if (room.members.includes(member)) return { source: 'available', room: detail(room) };
      if (room.members.length >= MAX_MEMBERS) fail(400, 'Too many members', 'too-many-members');
      // Store replies written so far with the membership they were written under.
      await refresh(room);
      room.members.push(member);
      openStay(room, member);
      notice(room, `${member} was added to the room.`);
      save();
      return { source: 'available', room: detail(room) };
    });
  }

  function removeMember(roomId, value) {
    return serial(async () => {
      const room = roomOf(roomId);
      const member = typeof value === 'string' ? value.trim() : '';
      if (!room.members.includes(member)) fail(404, 'Member not found', 'member-not-found');
      await refresh(room);
      closeStay(room, member);
      room.members = room.members.filter((m) => m !== member);
      notice(room, `${member} was removed from the room.`);
      save();
      return { source: 'available', room: detail(room) };
    });
  }

  function postMessage(roomId, { commandId, body } = {}) {
    return serial(async () => {
      const room = roomOf(roomId);
      const id = cleanCommandId(commandId);
      const text = cleanBody(body);
      const hash = shortHash(JSON.stringify([room.id, text]));
      const stored = Object.prototype.hasOwnProperty.call(room.commands, id) ? room.commands[id] : null;
      const verdict = roomCommand(stored ? 1 : 0, stored && stored.hash === hash ? 1 : 0);
      if (verdict === 0) fail(409, 'Command id already used with different payload', 'command-id-conflict');
      if (verdict === 2) {
        await resumePending(room);
        const message = room.messages.find((m) => m.id === stored.message_id) ?? null;
        return { source: 'available', duplicate: true, message_id: stored.message_id, room: detail(room), ...(message ? {} : { dropped: true }) };
      }
      if (room.members.length === 0) fail(400, 'The room has no members', 'room-empty');
      const message = appendMessage(room, {
        kind: 'owner',
        from: mail.actor,
        body: text,
        members: [...room.members],
        root: null,
      });
      message.root = message.id;
      room.commands[id] = { hash, message_id: message.id };
      const ids = Object.keys(room.commands);
      for (const old of ids.slice(0, Math.max(0, ids.length - MAX_COMMANDS))) delete room.commands[old];
      save();
      for (const member of [...message.members]) await deliver(room, message, member);
      return { source: 'available', duplicate: false, message_id: message.id, room: detail(room) };
    });
  }

  function markRead(roomId) {
    return serial(() => {
      const room = roomOf(roomId);
      room.read_seq = room.seq;
      save();
      return { source: 'available', room: detail(room) };
    });
  }

  return {
    listRooms, getRoom, createRoom, renameRoom, deleteRoom, addMember, removeMember, postMessage, markRead, sweep,
  };
}
