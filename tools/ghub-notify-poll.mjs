// ghub-notify-poll - message notifications for the desktop client (#353).
//
// The desktop host asks the hub for the thread list and the room list with the
// device credential it already holds (through the bridge, so the same route
// rule applies), and raises a system notification for each new incoming
// message. No push service is involved: message data goes only between this
// computer and the hub.
//
// The decision is the one proven for the Android client in
// ghub-notify-rules.ts (`notifyDecision`, `cursorNext`, `summaryCollapsed`).
// This file only maps hub answers onto those functions and keeps the state:
// the setting, the muted conversations and the cursor. The cursor is written
// to disk before anything is posted, so a message notifies at most once, also
// across a restart.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { cursorNext, notifyDecision, summaryCollapsed } from './ghub-notify-rules.ts';

const THREAD_PREFIX = 'thread:';
const ROOM_PREFIX = 'room:';
const MAX_TEXT = 200;

/** Order two message positions: creation time, then id. */
export function comparePosition(a, b) {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function validPosition(value) {
  return value !== null && typeof value === 'object' && typeof value.at === 'string' && typeof value.id === 'string';
}

/** The latest message of each direct conversation, from the hub's thread list. */
export function latestFromThreads(body) {
  if (!body || !Array.isArray(body.threads)) return [];
  const out = [];
  for (const thread of body.threads) {
    const message = thread && thread.latest_message;
    if (!message || typeof thread.thread_id !== 'string') continue;
    const peer = typeof thread.peer === 'string' ? thread.peer : '';
    if (typeof message.id !== 'string' || message.id === '' || typeof message.created_at !== 'string' || message.created_at === '') continue;
    out.push({
      key: THREAD_PREFIX + thread.thread_id,
      kind: 'thread',
      target: thread.thread_id,
      title: peer || thread.thread_id,
      at: message.created_at,
      id: message.id,
      // A direct message is incoming when its sender is the other party.
      incoming: peer !== '' && message.from === peer,
      body: typeof message.body === 'string' ? message.body : '',
    });
  }
  return out;
}

/** The latest message of each room, from the hub's room list. */
export function latestFromRooms(body) {
  if (!body || !Array.isArray(body.rooms)) return [];
  const out = [];
  for (const room of body.rooms) {
    if (!room || typeof room.id !== 'string') continue;
    // A room without a message yet, or a hub that predates the id field, has nothing to announce.
    if (typeof room.latest_id !== 'string' || room.latest_id === '' || typeof room.latest_at !== 'string') continue;
    out.push({
      key: ROOM_PREFIX + room.id,
      kind: 'room',
      target: room.id,
      title: typeof room.name === 'string' && room.name !== '' ? room.name : room.id,
      at: room.latest_at,
      id: room.latest_id,
      // The owner's own room messages have kind 'owner'; a member's reply is incoming.
      incoming: typeof room.latest_kind === 'string' && room.latest_kind !== 'owner',
      body: typeof room.latest_body === 'string' ? room.latest_body : '',
    });
  }
  return out;
}

/**
 * One poll's decision. With no cursor yet (first run) nothing notifies and the
 * cursor is set to the newest message, so old history never floods the screen.
 * A poll with notifications off or no pairing changes nothing.
 */
export function planPoll({ cursor, latest, muted, enabled, paired }) {
  if (!enabled || !paired) return { notify: [], summary: false, cursor };
  let seen = null;
  for (const item of latest) {
    if (seen === null || comparePosition(item, seen) > 0) seen = { at: item.at, id: item.id };
  }
  if (!validPosition(cursor)) {
    return { notify: [], summary: false, cursor: seen ?? { at: '', id: '' } };
  }
  const fresh = latest
    .filter((item) => notifyDecision(
      enabled ? 1 : 0,
      paired ? 1 : 0,
      item.incoming ? 1 : 0,
      comparePosition(item, cursor) > 0 ? 1 : 0,
      muted.has(item.key) ? 1 : 0,
    ) === 1)
    .sort(comparePosition);
  // cursorNext works on one number line: rank the two positions on it.
  let next = cursor;
  if (seen !== null) {
    const seenRank = comparePosition(seen, cursor) > 0 ? 1 : 0;
    if (cursorNext(0, seenRank) === 1) next = seen;
  }
  return { notify: fresh, summary: summaryCollapsed(fresh.length) === 1, cursor: next };
}

// A Mesh id is <agent>-<harness>-<8 hex>@<host>, or <agent>@<harness> for a
// static endpoint; a notification names the agent and the harness only.
const MESH_ID_IN_TEXT = /[A-Za-z0-9_][A-Za-z0-9._-]*?-[a-z0-9]+-[0-9a-f]{8}@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;
const MESH_PEER = /^(.+?)-(claude-code|claude-cli|codex-cli|gemini-cli|oh-my-pi|mcp-bridge|[a-z0-9]+(?:-code|-cli)?)-[0-9a-f]{8}@[^@]+$/;
const TWIN_PEER = /^(.+)-(\1)-[0-9a-f]{8}@([^@]+)$/;
const STATIC_ID_IN_TEXT = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_][A-Za-z0-9._-]*@(?:claude-code|claude-cli|claude|codex-cli|codex|openclaw|anima|hermes|opencode|goose|agy|gemini-cli|gemini|oh-my-pi|pi|reasonix|mcp-bridge)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

const named = (agent, harness) => `${agent.charAt(0).toUpperCase()}${agent.slice(1)} (${harness})`;

export function withoutMeshIds(text) {
  return String(text)
    .replace(MESH_ID_IN_TEXT, (id) => {
      const [, agent, harness] = TWIN_PEER.exec(id) ?? MESH_PEER.exec(id);
      return named(agent, harness);
    })
    .replace(STATIC_ID_IN_TEXT, (id) => named(...id.split('@')));
}

/** What the owner sees for a notification: a generic line unless text is allowed. */
export function describeNotification(item, showText) {
  if (!showText) return { title: 'Garden Hub', text: 'New message' };
  return { title: withoutMeshIds(item.title), text: withoutMeshIds(item.body).slice(0, MAX_TEXT) };
}

export function summaryNotification(items, showText) {
  if (!showText) return { title: 'Garden Hub', text: `${items.length} new messages` };
  const names = [...new Set(items.map((item) => withoutMeshIds(item.title)))].join(', ');
  return { title: `${items.length} new messages`, text: names.slice(0, MAX_TEXT) };
}

/**
 * The notifier's state on disk: the setting, the muted conversations and one
 * cursor per hub address. Holds no secret. Written to a temporary file and
 * renamed, so a cut-off write never leaves half a file.
 */
export function createNotifyStore(path) {
  const fresh = () => ({ enabled: false, show_text: false, muted: [], cursors: {} });
  function load() {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fresh();
      const cursors = {};
      if (parsed.cursors && typeof parsed.cursors === 'object') {
        for (const [hub, value] of Object.entries(parsed.cursors)) if (validPosition(value)) cursors[hub] = { at: value.at, id: value.id };
      }
      return {
        enabled: parsed.enabled === true,
        show_text: parsed.show_text === true,
        muted: Array.isArray(parsed.muted) ? parsed.muted.filter((entry) => typeof entry === 'string') : [],
        cursors,
      };
    } catch {
      return fresh();
    }
  }
  function save(value) {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* not supported on every file system */ }
    renameSync(temp, path);
  }
  return { load, save };
}

/**
 * The notifier. `fetchJson(path)` returns `{ status, body }` through the bridge,
 * `paired()` says whether a device token is held, and `post(notification)`
 * returns true when the system accepted it.
 */
export function createNotifier({ store, fetchJson, paired, hubUrl, post, intervalMs = 15_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let state = 'off';
  let pendingTarget = null;
  let timer = null;
  let running = false;
  let polling = null;

  function view() {
    const settings = store.load();
    return {
      source: 'available',
      enabled: settings.enabled,
      show_text: settings.show_text,
      muted: settings.muted.filter((key) => key.startsWith(THREAD_PREFIX)).map((key) => key.slice(THREAD_PREFIX.length)),
      state: settings.enabled ? state : 'off',
    };
  }

  /** One poll. The cursor is saved before the caller posts, so a message shows once. */
  async function pollOnce() {
    if (!store.load().enabled) { state = 'off'; return state; }
    if (!paired()) { state = 'not-paired'; return state; }
    const hub = hubUrl();
    let threads;
    let rooms;
    try {
      [threads, rooms] = await Promise.all([fetchJson('/api/mail/threads'), fetchJson('/api/mail/rooms')]);
    } catch {
      state = 'disconnected';
      return state;
    }
    // The owner may have changed a setting while the hub answered: read it again and use only that copy.
    const settings = store.load();
    if (!settings.enabled) { state = 'off'; return state; }
    // A refused token: the bridge already dropped it. Keep the cursor of other hubs, drop this one.
    if (threads.status === 401 || rooms.status === 401) {
      const cursors = { ...settings.cursors };
      delete cursors[hub];
      store.save({ ...settings, cursors });
      state = 'revoked';
      return state;
    }
    if (threads.status !== 200) { state = 'disconnected'; return state; }
    // A hub that has no rooms yet (older hub) still serves direct messages.
    const latest = [...latestFromThreads(threads.body), ...(rooms.status === 200 ? latestFromRooms(rooms.body) : [])];
    const before = settings.cursors[hub] ?? null;
    const plan = planPoll({ cursor: before, latest, muted: new Set(settings.muted), enabled: true, paired: true });
    if (plan.cursor && (before === null || comparePosition(plan.cursor, before) !== 0)) {
      store.save({ ...settings, cursors: { ...settings.cursors, [hub]: plan.cursor } });
    }
    state = 'connected';
    if (plan.notify.length > 0) {
      const delivered = plan.summary
        ? post({ ...summaryNotification(plan.notify, settings.show_text), target: null })
        : plan.notify.map((item) => post({ ...describeNotification(item, settings.show_text), target: { kind: item.kind, id: item.target } }));
      const ok = Array.isArray(delivered) ? (await Promise.all(delivered)).every((value) => value === true) : (await delivered) === true;
      if (!ok) state = 'blocked';
    }
    return state;
  }

  function poll() {
    if (polling === null) polling = pollOnce().finally(() => { polling = null; });
    return polling;
  }

  function schedule() {
    if (!running) return;
    timer = setTimer(async () => {
      try { await poll(); } catch { state = 'disconnected'; }
      schedule();
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    view,
    poll,
    start() {
      if (running) return;
      running = true;
      void poll().catch(() => { state = 'disconnected'; }).finally(schedule);
    },
    stop() {
      running = false;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    /** The settings route: turn on or off, the text setting, and mute one conversation. */
    change(input) {
      const settings = store.load();
      if (typeof input.enabled === 'boolean') {
        // Turning it off forgets the cursor, so the next run starts silently from the newest message.
        settings.enabled = input.enabled;
        if (!input.enabled) settings.cursors = {};
        state = input.enabled ? 'disconnected' : 'off';
      }
      if (typeof input.show_text === 'boolean') settings.show_text = input.show_text;
      const mute = input.mute;
      if (mute && typeof mute.thread_id === 'string' && mute.thread_id !== '' && typeof mute.muted === 'boolean') {
        const key = THREAD_PREFIX + mute.thread_id;
        const set = new Set(settings.muted);
        if (mute.muted) set.add(key); else set.delete(key);
        settings.muted = [...set];
      }
      store.save(settings);
      if (settings.enabled && typeof input.enabled === 'boolean') void poll().catch(() => {});
      return view();
    },
    /** The conversation a clicked notification named; handed to the page once. */
    setPending(target) {
      pendingTarget = target && typeof target.id === 'string' && (target.kind === 'thread' || target.kind === 'room') ? target : null;
    },
    takePending() {
      const target = pendingTarget;
      pendingTarget = null;
      return {
        thread_id: target && target.kind === 'thread' ? target.id : null,
        room_id: target && target.kind === 'room' ? target.id : null,
      };
    },
  };
}
