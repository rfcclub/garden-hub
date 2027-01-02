// Garden Hub chat client (#236): the page shared by the desktop and mobile
// shells. It never talks to the hub directly and never holds a device token.
//
// The page asks its shell for every request:
//   desktop  fetch() to the shell's own loopback origin: /api/client/* and
//            /api/hub/<hub path>; the shell attaches the token on its side.
//   android  the shell injects a WebMessage port named `ghubPort`; a request
//            is one JSON message and the reply resolves by id.
// Remote text is inserted as text, never as HTML.
'use strict';

(function main() {
  const $ = (selector) => document.querySelector(selector);
  const MAX_BODY_CHARS = 20_000;
  const state = {
    notify: null,
    paired: false,
    hubUrl: '',
    recipients: [],
    group: new Set(),
    colony: false,
    threads: [],
    // The hub has more threads than the page it listed.
    moreThreads: false,
    // The conversation on screen: one agent and all of its threads.
    chat: null,
    // The name the hub gives the person using this device.
    actor: 'owner',
    // Which rows of the chat list are folded open or shut by a tap.
    fold: new Map(),
    // The default pin is counted once, not at every list refresh.
    pinCounted: false,
    // The live map: null until the hub has answered, then whether it reports
    // live links; the agents it says are online; the ids it has named.
    liveLinks: null,
    liveAgents: new Set(),
    liveIds: new Set(),
    activityCursor: null,
    activityRetryAt: 0,
    activityFailed: false,
    activityBusy: false,
    activityTimer: null,
    // The latest message id of each thread, to tell new mail from old.
    mail: null,
    unavailableStates: [],
    composeCommandId: null,
    // Bumped when the hub address changes; a reply that began under an older
    // epoch is dropped.
    epoch: 0,
    pendingHub: null,
    approvals: [],
    approving: new Set(),
    approvalResults: new Map(),
    rooms: [],
    roomId: null,
    room: null,
    roomCommandId: null,
    roomSending: false,
    // Files uploaded for the next message, per form (#364).
    attach: { compose: [], reply: [] },
    attachmentCache: new Map(),
    // Lane and Forge status (#372): null until read, then the hub's answer or
    // { unavailable: why }.
    lanes: null,
    forge: null,
    lane: 'work',
    commands: [],
  };
  // A claim older than this is listed under "Worth a look".
  const LONG_HELD_MS = 30 * 60 * 1000;
  // The dashboard's own limits for a chat file (#336): one file up to 10 MiB,
  // four to a message. The hub checks the type from the file's bytes.
  const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
  const MAX_ATTACH_FILES = 4;
  const ATTACHMENT_ID = /^[a-f0-9]{32}$/;
  const ATTACHMENT_MARKER = /\[attachment:[a-f0-9]{32}\]/g;
  // A Mesh id is <agent>-<harness>-<8 hex>@<host>. The harness is one word, or
  // one word with -code or -cli; everything before it names the agent.
  const MESH_PEER = /^(.+?)-([a-z0-9]+(?:-code|-cli)?)-[0-9a-f]{8}@([^@]+)$/;
  // A service that registers under its own name as the harness, such as the hub itself.
  const TWIN_PEER = /^(.+)-(\1)-[0-9a-f]{8}@([^@]+)$/;
  // How many of an agent's threads are read for its merged timeline.
  const MAX_CHAT_THREADS = 10;
  // Any Mesh id inside a longer text.
  const MESH_ID_IN_TEXT = /[A-Za-z0-9_][A-Za-z0-9._-]*?-[a-z0-9]+-[0-9a-f]{8}@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;
  // The agent the hub sends this device's messages as.
  const HUB_AGENT = 'garden-hub';
  // The list row that folds the agents that are not pinned.
  const OTHERS = '\n';
  const ACTIVITY_MS = 2000;
  // New mail older than this is listed on the map but draws no link.
  const FRESH_MS = 60_000;
  // Only these types are ever drawn as an image, and only from a data: URL,
  // which the page's content security policy (img-src 'self' data:) allows.
  const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  // Only an issue on github.com is ever a link; anything else stays text.
  const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_.-]{0,98}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,9}$/;
  const APPROVAL_WORDS = {
    closed: 'closed', 'pull-request': 'is a pull request', 'already-approved': 'already approved', parked: 'parked',
    'not-requested': 'no longer asking', changed: 'changed since listed', 'in-progress': 'already being approved',
    'auth-failed': 'GitHub login failed', forbidden: 'GitHub refused', unavailable: 'GitHub unavailable',
    'approval-not-granted': 'this device may not approve',
  };

  // Kept on this device only: which agents are pinned, and the last message
  // seen in each thread.
  function stored(key, fallback) {
    try {
      return JSON.parse(window.localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function store(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Without storage the choice lasts until the page closes.
    }
  }

  const readPins = () => {
    const value = stored('ghub.pins', null);
    return value && Array.isArray(value.list) ? { list: value.list, chosen: value.chosen === true } : { list: [], chosen: false };
  };
  state.pins = readPins();
  state.seen = stored('ghub.seen', null);

  const worldMap = window.GhubMap && document.querySelector('#map-canvas')
    ? window.GhubMap.create({ svg: $('#map-canvas'), recent: $('#map-recent'), label: $('#map-label') })
    : null;

  // ---- names -----------------------------------------------------------
  // No Mesh id is ever shown: an agent has a short name and an instance is
  // named by its harness.
  function parsePeer(peer) {
    const text = String(peer ?? '');
    const match = TWIN_PEER.exec(text) ?? MESH_PEER.exec(text);
    const [agent, harness, host] = match ? match.slice(1) : [text, '', ''];
    return { agent, harness, host, instance: `${harness}@${host}` };
  }

  const isUser = (agent) => agent === state.actor || agent === HUB_AGENT;

  function agentName(agent) {
    if (isUser(agent)) return 'You';
    const at = agent.indexOf('@');
    const base = at > 0 ? agent.slice(0, at) : agent;
    return base.charAt(0).toUpperCase() + base.slice(1);
  }

  const knownPeers = () => [
    ...state.threads.map((thread) => thread.peer),
    ...state.recipients.map((entry) => entry.id),
    ...state.liveIds,
  ].filter(Boolean).map(parsePeer);

  // "claude", or "claude 2" when one agent has that harness on two hosts.
  function instanceName({ agent, harness, host }) {
    if (!harness) return 'direct';
    const hosts = new Set(knownPeers().filter((peer) => peer.agent === agent && peer.harness === harness).map((peer) => peer.host));
    hosts.add(host);
    return hosts.size > 1 ? `${harness} ${[...hosts].sort().indexOf(host) + 1}` : harness;
  }

  // "Alpha", or "Alpha (claude)" when the agent has more than one instance.
  function meshName(id) {
    const peer = parsePeer(id);
    if (!peer.harness) return agentName(id);
    const several = knownPeers().some((other) => other.agent === peer.agent && other.instance !== peer.instance);
    return several ? `${agentName(peer.agent)} (${instanceName(peer)})` : agentName(peer.agent);
  }

  // Every remote string goes through here before it is shown.
  const scrub = (text) => String(text).replace(MESH_ID_IN_TEXT, (id) => meshName(id));

  // How a recipient or room member reads: its listed name, else its Mesh name.
  function peerLabel(id) {
    const entry = state.recipients.find((item) => item.id === id);
    if (entry && entry.name && entry.name !== id) return scrub(entry.name);
    return parsePeer(id).harness ? meshName(id) : scrub(id);
  }

  // One choice per instance: the id of its newest thread, else the first listed.
  function pickable(recipients) {
    const chosen = new Map();
    for (const entry of recipients) {
      const peer = parsePeer(entry.id);
      const key = peer.harness ? `${peer.agent}\n${peer.instance}` : entry.id;
      const newer = state.threads.find((thread) => {
        const other = parsePeer(thread.peer);
        return peer.harness && other.agent === peer.agent && other.instance === peer.instance;
      });
      if (!chosen.has(key) || newer?.peer === entry.id) chosen.set(key, entry);
    }
    return [...chosen.values()];
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = scrub(text);
    if (className) node.className = className;
    return node;
  }

  function setStatus(selector, text, kind = '') {
    const node = $(selector);
    if (!node) return;
    node.textContent = scrub(text);
    node.classList.toggle('error', kind === 'error');
  }

  function newCommandId(prefix) {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `${prefix}-${window.crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  // ---- shell transport -------------------------------------------------
  // A WebMessage port injected by the Android shell. Every request is one
  // JSON message; the shell answers with `{ id, status, body }`.
  const port = (() => {
    const injected = window.ghubPort;
    if (!injected || typeof injected.postMessage !== 'function' || typeof injected.addEventListener !== 'function') {
      return null;
    }
    const pending = new Map();
    let nextId = 1;
    // The object addWebMessageListener injects has postMessage, onmessage,
    // addEventListener and removeEventListener, and nothing else.
    injected.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      const entry = pending.get(message && message.id);
      if (!entry) return;
      pending.delete(message.id);
      entry(message);
    });
    return {
      request(method, path, body) {
        const id = nextId++;
        return new Promise((resolve) => {
          pending.set(id, resolve);
          injected.postMessage(JSON.stringify({ id, method, path, body: body ?? null }));
        });
      },
    };
  })();

  async function call(path, { method = 'GET', body = null } = {}) {
    if (port) {
      const reply = await port.request(method, path, body);
      const status = typeof reply.status === 'number' ? reply.status : 0;
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : null;
      return { ok: status >= 200 && status < 300, status, body: payload };
    }
    // The shell's own page marks its calls with a header a cross-site page
    // cannot add without a CORS preflight, which the shell never answers.
    const init = { method, credentials: 'same-origin', headers: { accept: 'application/json', 'x-ghub-client': '1' } };
    if (body !== null) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch {
      return { ok: false, status: 0, body: null, unreachable: true };
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { ok: response.ok, status: response.status, body: payload };
  }

  // Bytes travel as base64 between this page and the Android shell, and as raw
  // bytes to the desktop shell; the page always holds them as base64.
  function toBase64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return window.btoa(text);
  }

  async function callBytes(path) {
    if (port) {
      const reply = await port.request('GET', path, null);
      const status = typeof reply.status === 'number' ? reply.status : 0;
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : null;
      if (status >= 200 && status < 300 && payload && typeof payload.data === 'string') {
        return { ok: true, status, body: null, type: typeof payload.type === 'string' ? payload.type : '', data: payload.data };
      }
      return { ok: false, status, body: payload };
    }
    let response;
    try {
      response = await fetch(path, { method: 'GET', credentials: 'same-origin', headers: { 'x-ghub-client': '1' } });
    } catch {
      return { ok: false, status: 0, body: null, unreachable: true };
    }
    if (!response.ok) {
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      return { ok: false, status: response.status, body: payload };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const type = response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') || '' : '';
    return { ok: true, status: response.status, body: null, type, data: toBase64(bytes) };
  }

  async function uploadBytes(path, { file }) {
    if (port) {
      const data = toBase64(new Uint8Array(await file.arrayBuffer()));
      const reply = await port.request('POST', path, { data });
      const status = typeof reply.status === 'number' ? reply.status : 0;
      return { ok: status >= 200 && status < 300, status, body: reply.body && typeof reply.body === 'object' ? reply.body : null };
    }
    let response;
    try {
      response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/octet-stream', 'x-ghub-client': '1' },
        body: file,
      });
    } catch {
      return { ok: false, status: 0, body: null, unreachable: true };
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { ok: response.ok, status: response.status, body: payload };
  }

  async function hub(path, options, transport = call) {
    const epoch = state.epoch;
    const result = await transport(`/api/hub${path}`, options);
    if (epoch !== state.epoch) {
      return { ok: false, status: 409, body: { reason: 'hub-changed' }, dropped: true };
    }
    if (result.status === 401 && result.body && result.body.reason === 'pairing-required') {
      state.paired = false;
      renderPairing();
      setStatus('#pairing-status', 'Pairing required: the hub refused this device token. Pair again with a new code.', 'error');
    }
    return result;
  }

  // ---- rendering -------------------------------------------------------

  function stageLabel(delivery) {
    if (!delivery || typeof delivery !== 'object') return 'accepted';
    return typeof delivery.stage === 'string' && delivery.stage ? delivery.stage : 'accepted';
  }

  function deliveryNote(delivery) {
    const stage = stageLabel(delivery);
    if (stage === 'accepted') return 'accepted — not delivered';
    const provenance = delivery && typeof delivery.provenance === 'string' ? delivery.provenance : 'unknown';
    return `${stage} · ${provenance}`;
  }

  function renderConnection() {
    const node = $('#connection');
    if (!node) return;
    if (!state.paired) {
      node.textContent = state.hubUrl ? `Not paired · hub ${state.hubUrl}` : 'Not paired';
      return;
    }
    node.textContent = state.hubUrl ? `Paired · hub ${state.hubUrl}` : 'Paired';
  }

  function renderPairing() {
    const pairing = $('#pairing');
    const chat = $('#chat');
    if (pairing) pairing.hidden = state.paired;
    if (chat) chat.hidden = !state.paired;
    // The pairing screen goes away for good once paired, and comes back the
    // moment the device is not.
    const view = document.body.dataset.view;
    if (!state.paired && view !== 'pairing') showView('pairing');
    else if (state.paired && view === 'pairing') showView('map');
    renderConnection();
  }

  // ---- screens ---------------------------------------------------------
  // One screen at a time, like a phone chat app. A screen opened from a list
  // adds a history entry, so the system back button returns to the list.
  const PARENT_VIEW = { thread: 'chats', compose: 'chats', room: 'rooms' };
  const VIEW_TITLES = { map: 'Map', compose: 'New message', needs: 'Needs you', rooms: 'Rooms', work: 'Work', settings: 'Settings' };

  function showView(name, title) {
    const previous = document.body.dataset.view;
    if (PARENT_VIEW[name] && previous !== name) {
      const entry = { view: name };
      if (PARENT_VIEW[previous]) window.history.replaceState(entry, '');
      else window.history.pushState(entry, '');
    }
    document.body.dataset.view = name;
    const heading = $('#appbar-title');
    if (heading) heading.textContent = scrub(title || VIEW_TITLES[name] || '');
    const tab = PARENT_VIEW[name] || name;
    for (const button of document.querySelectorAll('#tabs button')) {
      if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    const details = $('#hub-details');
    if (details) details.open = name === 'settings';
    syncMap();
    if (name === 'chats') void pinDefault();
  }

  function goBack() {
    const view = document.body.dataset.view;
    if (!PARENT_VIEW[view]) return;
    if (window.history.state && window.history.state.view === view) window.history.back();
    else showView(PARENT_VIEW[view]);
  }

  function selectRoom(roomId) {
    if (state.roomId === roomId) return;
    state.roomId = roomId;
    state.room = null;
    state.roomCommandId = null;
    setStatus('#room-status', '');
    const field = $('#room-send-body');
    if (field) field.value = '';
    renderRoom();
  }

  function showRoom(roomId) {
    const room = state.rooms.find((entry) => entry.id === roomId);
    showView('room', room ? room.name : '');
    selectRoom(roomId);
    return openRoom(roomId);
  }

  function avatar(name) {
    const text = scrub(name);
    let sum = 0;
    for (const char of text) sum = (sum + char.codePointAt(0)) % 6;
    const words = text.replace(/^[@#]/, '').split(/[\s._-]+/).filter(Boolean);
    const initials = words.slice(0, 2).map((word) => Array.from(word)[0]).join('');
    const node = element('span', initials || '?', `avatar avatar-${sum}`);
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  // A list row: round initials, name and time on top, one line of preview and
  // the unread count below.
  function listRow(name, preview, time, unread = 0) {
    const item = element('button', undefined, 'thread');
    item.type = 'button';
    const main = element('span', undefined, 'thread-main');
    const top = element('span', undefined, 'thread-top');
    top.append(element('span', name, 'thread-peer'), element('span', time, 'thread-time'));
    const bottom = element('span', undefined, 'thread-bottom');
    bottom.append(element('small', preview));
    if (unread > 0) bottom.append(element('span', unread > 99 ? '99+' : unread, 'unread'));
    main.append(top, bottom);
    item.append(avatar(name), main);
    return item;
  }

  function shortTime(value) {
    const when = new Date(typeof value === 'string' ? value : NaN);
    if (Number.isNaN(when.getTime())) return '';
    return when.toDateString() === new Date().toDateString()
      ? when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      : when.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' });
  }

  function scrollToEnd(list) {
    list.scrollTop = list.scrollHeight;
  }

  function renderRecipients() {
    const select = $('#recipient');
    if (select) {
      const previous = select.value;
      select.replaceChildren();
      for (const entry of pickable(state.recipients)) {
        const option = element('option', peerLabel(entry.id));
        option.value = entry.id;
        select.append(option);
      }
      if (previous && state.recipients.some((entry) => entry.id === previous)) select.value = previous;
    }
    const groupList = $('#group-list');
    if (groupList) {
      groupList.replaceChildren();
      for (const entry of pickable(state.recipients)) {
        const label = element('label', undefined, 'group-item');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = entry.id;
        box.checked = state.group.has(entry.id);
        box.addEventListener('change', () => {
          if (box.checked) state.group.add(entry.id);
          else state.group.delete(entry.id);
        });
        label.append(box, element('span', peerLabel(entry.id)));
        groupList.append(label);
      }
    }
  }

  // ---- agents ----------------------------------------------------------
  // The hub lists one thread per Mesh id, so one agent appears many times. The
  // page shows one conversation per agent, split into instances (a harness on a
  // host). Anything that is not a Mesh id is its own agent with one instance.

  // Threads arrive newest first, so the first one seen for an instance is its
  // newest, and its peer is the address a message to that instance goes to.
  function agentGroups() {
    const groups = new Map();
    for (const thread of state.threads) {
      const peer = thread.peer || thread.thread_id;
      const { agent, harness, host, instance } = parsePeer(peer);
      let group = groups.get(agent);
      if (!group) {
        group = { key: `agent:${agent}`, agent, name: agentName(agent), threads: [], instances: [] };
        groups.set(agent, group);
      }
      group.threads.push(thread);
      let entry = group.instances.find((item) => item.key === instance);
      if (!entry) {
        const label = instanceName({ agent, harness, host });
        entry = { key: instance, harness, host, label, address: peer, threadId: thread.thread_id, latest: thread.latest_message, threadIds: [] };
        group.instances.push(entry);
      }
      entry.threadIds.push(thread.thread_id);
    }
    return [...groups.values()];
  }

  // A thread the list does not hold (an old notification): it is read alone,
  // and who it is with is not known.
  function loneThread(threadId) {
    return {
      key: `thread:${threadId}`, agent: null, name: 'Conversation', threads: [{ thread_id: threadId }],
      instances: [{ key: '@', harness: '', host: '', label: 'direct', address: null, threadId, threadIds: [threadId] }],
    };
  }

  const isSplit = (chat) => chat.group.instances.length > 1;
  const instanceOf = (chat, key) => chat.group.instances.find((entry) => entry.key === key) || null;
  function targetsOf(chat) {
    const one = instanceOf(chat, chat.target);
    return one ? [one] : chat.group.instances;
  }

  const textOf = (message) => (typeof message?.body === 'string' ? message.body.replace(ATTACHMENT_MARKER, '').trim().slice(0, 80) : '');
  const timeOf = (message) => shortTime(message?.created_at || message?.at);
  const fromAgent = (agent, message) => parsePeer(message.from).agent === agent;

  // Online by the hub's live answer when it gives one, else by the recipient
  // list; null when neither says.
  function onlineOf(agent) {
    if (state.liveLinks === true) return state.liveAgents.has(agent);
    const known = state.recipients.filter((entry) => parsePeer(entry.id).agent === agent).map((entry) => entry.online);
    if (known.includes(true)) return true;
    return known.includes(false) ? false : null;
  }

  // Messages from the agent since the last one seen in each thread.
  function unreadIn(group, threads = group.threads) {
    let total = 0;
    for (const thread of threads) {
      const message = thread.latest_message;
      if (!message || !state.seen || !fromAgent(group.agent, message)) continue;
      const seen = state.seen[thread.thread_id];
      if (!seen) total += thread.message_count || 1;
      else if (seen.id !== message.id) total += Math.max(1, (thread.message_count || 0) - (seen.count || 0));
    }
    return total;
  }

  function markSeen(threads) {
    state.seen ??= {};
    for (const thread of threads) {
      const id = thread.latest_message?.id;
      if (id) state.seen[thread.thread_id] = { id, count: thread.message_count || 0 };
    }
    store('ghub.seen', state.seen);
  }

  function foldRow(row, key, open) {
    row.setAttribute('aria-expanded', String(open));
    row.addEventListener('click', () => {
      state.fold.set(key, !open);
      renderThreads();
    });
  }

  // An instance, or every instance, of an expanded agent.
  function sessionRow(group, entry) {
    const row = element('button', undefined, 'session');
    row.type = 'button';
    const threads = entry ? group.threads.filter((thread) => entry.threadIds.includes(thread.thread_id)) : group.threads;
    const unread = entry ? unreadIn(group, threads) : 0;
    row.append(element('span', entry ? entry.label : 'All sessions', 'session-name'));
    if (unread > 0) row.append(element('span', unread > 99 ? '99+' : unread, 'unread'));
    if (entry) row.append(element('span', timeOf(threads[0]?.latest_message), 'thread-time'));
    row.addEventListener('click', () => { void openChat(group, { filter: entry ? entry.key : null }); });
    return row;
  }

  // One row per agent. With several instances it opens like an accordion,
  // otherwise it opens the chat.
  function agentRows(group) {
    const split = group.instances.length > 1;
    const open = split && (state.fold.get(group.agent) ?? state.pins.list.includes(group.agent));
    const message = group.threads[0].latest_message;
    const harness = split ? group.instances[0].harness : '';
    const latest = textOf(message);
    const row = listRow(group.name, latest && harness ? `${harness}: ${latest}` : latest, timeOf(message), unreadIn(group));
    if (onlineOf(group.agent) === true) row.querySelector('.avatar').classList.add('online');
    if (state.chat && state.chat.group.key === group.key) row.setAttribute('aria-current', 'true');
    // A long press pins or unpins.
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      togglePin(group.agent);
    });
    if (split) foldRow(row, group.agent, open);
    else row.addEventListener('click', () => { void openChat(group, { filter: null }); });
    return open ? [row, sessionRow(group, null), ...group.instances.map((entry) => sessionRow(group, entry))] : [row];
  }

  function renderThreads() {
    const list = $('#threads');
    if (!list) return;
    list.replaceChildren();
    if (!state.threads.length) {
      list.append(element('p', 'No conversations yet.', 'muted'));
      return;
    }
    const groups = agentGroups();
    const pinned = groups.filter((group) => state.pins.list.includes(group.agent));
    const others = groups.filter((group) => !pinned.includes(group));
    for (const group of pinned) list.append(...agentRows(group));
    // With nothing pinned there is nothing to fold the rest under.
    if (pinned.length > 0 && others.length > 0) {
      const open = state.fold.get(OTHERS) ?? false;
      const unread = others.reduce((sum, group) => sum + unreadIn(group), 0);
      const row = listRow('Other agents', others.map((group) => group.name).join(', '), '', unread);
      row.classList.add('others');
      foldRow(row, OTHERS, open);
      list.append(row);
      if (!open) return;
    }
    for (const group of others) list.append(...agentRows(group));
  }

  function togglePin(agent) {
    const list = state.pins.list.includes(agent) ? state.pins.list.filter((name) => name !== agent) : [...state.pins.list, agent];
    state.pins = { list, chosen: true };
    store('ghub.pins', state.pins);
    state.fold.delete(agent);
    renderThreads();
    renderPin();
  }

  function renderPin() {
    const button = $('#pin-agent');
    if (!button) return;
    const agent = state.chat?.group.agent ?? null;
    button.hidden = agent === null;
    if (agent === null) return;
    const pinned = state.pins.list.includes(agent);
    button.setAttribute('aria-pressed', String(pinned));
    button.setAttribute('aria-label', pinned ? 'Unpin this agent' : 'Pin this agent');
    button.title = button.getAttribute('aria-label');
  }

  // Until the user pins or unpins, the agent they have written to most is
  // pinned. Counted once, from the threads the hub lists.
  // Mirrors defaultPinApplies in tools/ghub-client-rules.ts.
  function defaultPinApplies(chosen, pinned, written) {
    return chosen >= 1 || pinned >= 1 || written < 1 ? 0 : 1;
  }

  async function pinDefault() {
    if (state.pinCounted || !state.paired || state.pins.chosen || state.pins.list.length > 0) return;
    const groups = agentGroups();
    if (groups.length < 2) return;
    state.pinCounted = true;
    const counts = await Promise.all(groups.map(async (group) => {
      const histories = await Promise.all(group.threads.map((thread) => hub(`/api/mail/threads/${encodeURIComponent(thread.thread_id)}?latest=1&limit=100`)));
      const written = histories.flatMap((history) => history.body?.messages ?? []).filter((message) => !fromAgent(group.agent, message));
      return { agent: group.agent, count: written.length };
    }));
    const most = counts.sort((a, b) => b.count - a.count)[0];
    if (!state.paired || !defaultPinApplies(Number(state.pins.chosen), Number(state.pins.list.length > 0), most.count)) return;
    state.pins = { list: [most.agent], chosen: false };
    store('ghub.pins', state.pins);
    renderThreads();
    renderPin();
  }

  // ---- one agent's conversation ----------------------------------------
  // The newest thread of every instance first, so each chip has something to
  // show, then the other threads, newest first, up to the limit.
  function chatThreadIds(chat) {
    const ids = new Set([
      ...(chat.pinned ? [chat.pinned] : []),
      ...chat.group.instances.map((entry) => entry.threadId),
      ...chat.group.threads.map((thread) => thread.thread_id),
    ]);
    return [...ids].slice(0, MAX_CHAT_THREADS);
  }

  const sentByUs = (chat, message) => chat.group.agent !== null && parsePeer(message.from).agent !== chat.group.agent;

  // The instance a message belongs to: the other side of it, or failing that
  // the instance of the thread it is in.
  function messageInstance(chat, message, threadId) {
    const other = parsePeer(sentByUs(chat, message) ? message.to : message.from);
    if (other.agent === chat.group.agent && instanceOf(chat, other.instance)) return instanceOf(chat, other.instance);
    return chat.group.instances.find((entry) => entry.threadIds.includes(threadId)) || null;
  }

  function chatMessages(chat) {
    const rows = [];
    const ids = chatThreadIds(chat);
    for (const threadId of [...ids].reverse()) {
      for (const message of chat.histories.get(threadId) || []) rows.push({ threadId, message });
    }
    // One thread keeps the hub's order.
    const when = (row) => Date.parse(row.message.created_at || row.message.at) || 0;
    if (ids.length > 1) rows.sort((a, b) => when(a) - when(b));
    return rows;
  }

  // Switching conversations empties the screen and the draft at once, so nothing
  // from the last one can be read or sent under the new name while it loads.
  function openChat(group, { filter, threadId } = {}) {
    showView('thread', group.name);
    let chat = state.chat;
    if (!chat || chat.group.key !== group.key) {
      chat = { group, filter: null, target: null, pinned: null, histories: new Map(), seen: new Map(), records: new Map(), results: [], sending: false, shown: '' };
      state.chat = chat;
      setStatus('#reply-status', '');
      const field = $('#reply-body');
      if (field) field.value = '';
      const form = $('#reply-form');
      if (form) form.hidden = true;
      const button = $('#reply-send');
      if (button) button.disabled = false;
      const note = $('#history-note');
      if (note) note.hidden = true;
      clearAttachments('reply');
    }
    chat.group = group;
    if (filter !== undefined) {
      chat.filter = filter;
      chat.target = filter;
    }
    if (threadId) chat.pinned = threadId;
    renderMessages();
    renderComposer();
    renderPin();
    return loadChat(chat);
  }

  // A poll reads the newest thread and the ones whose latest message changed.
  async function loadChat(chat, { poll = false } = {}) {
    const ids = chatThreadIds(chat);
    const latest = (id) => JSON.stringify(chat.group.threads.find((thread) => thread.thread_id === id)?.latest_message ?? null);
    const wanted = ids.filter((id) => !poll || id === chat.group.instances[0].threadId || !chat.histories.has(id) || chat.seen.get(id) !== latest(id));
    const answers = await Promise.all(wanted.map(async (id) => {
      const seen = latest(id);
      return { id, seen, history: await hub(`/api/mail/threads/${encodeURIComponent(id)}?latest=1&limit=100`) };
    }));
    // A reply for a conversation that is no longer selected is dropped.
    if (state.chat !== chat) return;
    for (const { id, seen, history } of answers) {
      if (!history.ok || !history.body || !Array.isArray(history.body.messages)) continue;
      chat.histories.set(id, history.body.messages);
      chat.seen.set(id, seen);
    }
    const loaded = ids.filter((id) => chat.histories.has(id)).length;
    if (loaded === 0) return;
    const rows = chatMessages(chat);
    // Redraw only on a change, so reading older messages is not interrupted.
    const shown = JSON.stringify(rows);
    if (!poll || shown !== chat.shown) {
      chat.shown = shown;
      renderMessages();
      setStatus('#history-status', `${rows.length} message(s).`);
    }
    renderHistoryNote(chat, ids.length, loaded);
    const replyForm = $('#reply-form');
    if (replyForm) replyForm.hidden = false;
    seeChat(chat);
    renderThreads();
    renderMute();
  }

  // What is on screen has been read.
  function seeChat(chat) {
    if (document.body.dataset.view !== 'thread' || document.visibilityState === 'hidden') return;
    const entry = instanceOf(chat, chat.filter);
    markSeen(entry ? chat.group.threads.filter((thread) => entry.threadIds.includes(thread.thread_id)) : chat.group.threads);
  }

  // What the timeline on screen leaves out.
  function renderHistoryNote(chat, wanted, loaded) {
    const note = $('#history-note');
    if (!note) return;
    const parts = [];
    if (chat.group.threads.length > wanted) parts.push(`Showing ${wanted} of ${chat.group.threads.length} conversations.`);
    if (state.moreThreads) parts.push('The hub has older conversations that are not listed here.');
    if (loaded < wanted) parts.push(`${wanted - loaded} conversation(s) could not be loaded.`);
    note.textContent = parts.join(' ');
    note.hidden = parts.length === 0;
  }

  // The instance chips, the recipients and the per-recipient results. An agent
  // with one instance has none of them.
  function renderComposer() {
    const chat = state.chat;
    const split = chat !== null && isSplit(chat);
    const chips = $('#agent-chips');
    if (chips) {
      chips.replaceChildren();
      for (const entry of split ? [{ key: null, label: 'All' }, ...chat.group.instances] : []) {
        const button = element('button', entry.label);
        button.type = 'button';
        button.setAttribute('aria-pressed', String(chat.filter === entry.key));
        button.addEventListener('click', () => {
          chat.filter = entry.key;
          chat.target = entry.key;
          renderMessages();
          renderComposer();
          seeChat(chat);
          renderThreads();
        });
        chips.append(button);
      }
    }
    const row = $('#target-row');
    if (row) row.hidden = !split;
    const select = $('#reply-target');
    if (select) {
      select.replaceChildren();
      for (const entry of split ? [{ key: '', label: `all ${chat.group.instances.length} sessions` }, ...chat.group.instances] : []) {
        const option = element('option', entry.label);
        option.value = entry.key;
        select.append(option);
      }
      if (split) select.value = chat.target ?? '';
    }
    const recipients = $('#reply-recipients');
    if (recipients) {
      recipients.textContent = split ? `Recipients: ${targetsOf(chat).map((entry) => entry.label).join(', ')}` : '';
      recipients.hidden = !split;
    }
    renderResults();
    renderMute();
  }

  function renderResults() {
    const list = $('#reply-results');
    if (!list) return;
    const results = state.chat && isSplit(state.chat) ? state.chat.results : [];
    list.replaceChildren(...results.map((entry) => element('li', `${entry.label}: ${entry.text}`, entry.ok ? undefined : 'error')));
    list.hidden = results.length === 0;
  }

  // New threads can add an instance or move an address. An instance that was
  // picked stays picked, so the recipients never widen on their own.
  function syncChat() {
    const chat = state.chat;
    if (!chat) return;
    const group = agentGroups().find((entry) => entry.key === chat.group.key);
    if (!group) return;
    const shape = (instances) => JSON.stringify(instances.map((entry) => [entry.key, entry.label, entry.address]));
    const before = shape(chat.group.instances);
    for (const key of [chat.filter, chat.target]) {
      const held = instanceOf(chat, key);
      if (held && !group.instances.some((entry) => entry.key === key)) group.instances.push(held);
    }
    chat.group = group;
    // Redrawn only on a change, so an open target picker is left alone.
    if (shape(group.instances) !== before) renderComposer();
    else renderMute();
  }

  // ---- attachments (#364) -------------------------------------------------
  // A name is display text set with textContent; the path is built from the id
  // alone. An image is drawn from a data: URL, any other file is a download, and
  // a file the hub no longer holds reads as expired.
  async function fetchAttachment(id) {
    const cached = state.attachmentCache.get(id);
    if (cached) return { ok: true, ...cached };
    const result = await hub(`/api/mail/attachments/${id}`, undefined, callBytes);
    if (result.ok && typeof result.data === 'string') {
      const type = String(result.type || '').split(';')[0].trim().toLowerCase();
      if (INLINE_IMAGE_TYPES.has(type)) {
        state.attachmentCache.set(id, { type, data: result.data });
        if (state.attachmentCache.size > 24) state.attachmentCache.delete(state.attachmentCache.keys().next().value);
      }
      return { ok: true, type, data: result.data };
    }
    return { ok: false, status: result.status, dropped: result.dropped === true };
  }

  function attachmentFailure(result) {
    return result.status === 410 ? 'expired' : 'could not be loaded';
  }

  async function showAttachmentImage(image, note, name, id) {
    const result = await fetchAttachment(id);
    if (result.dropped) return;
    if (result.ok && INLINE_IMAGE_TYPES.has(result.type)) {
      image.src = `data:${result.type};base64,${result.data}`;
      return;
    }
    image.remove();
    note.textContent = scrub(`${name} (${result.ok ? 'not an image' : attachmentFailure(result)})`);
  }

  async function downloadAttachment(note, name, id) {
    note.textContent = '';
    const result = await fetchAttachment(id);
    if (result.dropped) return;
    if (!result.ok) {
      note.textContent = scrub(`${name} (${attachmentFailure(result)})`);
      return;
    }
    const link = document.createElement('a');
    link.href = `data:${INLINE_IMAGE_TYPES.has(result.type) ? result.type : 'application/octet-stream'};base64,${result.data}`;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
  }

  function attachmentNodes(attachments) {
    const nodes = [];
    for (const file of Array.isArray(attachments) ? attachments : []) {
      if (!file || typeof file.id !== 'string' || !ATTACHMENT_ID.test(file.id)) continue;
      const name = typeof file.name === 'string' && file.name !== '' ? file.name : 'file';
      const box = element('div', undefined, 'attachment');
      const note = element('span', undefined, 'muted');
      if (file.expired === true) {
        note.textContent = scrub(`${name} (expired)`);
        box.append(note);
      } else if (INLINE_IMAGE_TYPES.has(file.type)) {
        const image = document.createElement('img');
        image.alt = scrub(name);
        image.className = 'attachment-image';
        box.append(image, note);
        void showAttachmentImage(image, note, name, file.id);
      } else {
        const button = element('button', `Download ${name}`, 'attachment-download');
        button.type = 'button';
        button.addEventListener('click', () => { void downloadAttachment(note, name, file.id); });
        box.append(button, note);
      }
      nodes.push(box);
    }
    return nodes;
  }

  // A URL parser encodes an apostrophe in a query; the path rule needs the path
  // it judges to be byte-identical to the path it sends.
  function uploadAttachment(file) {
    const name = encodeURIComponent(file.name).replace(/'/g, '%27');
    return hub(`/api/mail/attachments?name=${name}`, { file }, uploadBytes);
  }

  function drawAttachPicker(kind) {
    const list = $(`#${kind}-files`);
    const clear = $(`#${kind}-files-clear`);
    const files = state.attach[kind];
    if (list) list.textContent = scrub(files.map((file) => file.name).join(', '));
    if (clear) clear.hidden = files.length === 0;
  }

  async function addAttachment(kind, input) {
    const statusId = `#${kind}-status`;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (state.attach[kind].length >= MAX_ATTACH_FILES) {
      setStatus(statusId, `At most ${MAX_ATTACH_FILES} files go with one message.`, 'error');
      return;
    }
    if (file.size < 1 || file.size > MAX_ATTACH_BYTES) {
      setStatus(statusId, file.size < 1 ? 'The file is empty.' : 'The file is too large (10 MiB at most).', 'error');
      return;
    }
    setStatus(statusId, 'Uploading…');
    const result = await uploadAttachment(file);
    if (result.dropped) return;
    const stored = result.body && result.body.attachment;
    if (result.ok && stored && typeof stored.id === 'string' && ATTACHMENT_ID.test(stored.id)) {
      // The file is kept: a message to several sessions uploads it once for each.
      state.attach[kind].push({ id: stored.id, name: typeof stored.name === 'string' ? stored.name : file.name, file });
      drawAttachPicker(kind);
      setStatus(statusId, '');
    } else {
      setStatus(statusId, `Upload failed: ${(result.body && result.body.reason) || result.status}`, 'error');
    }
  }

  function clearAttachments(kind) {
    state.attach[kind] = [];
    drawAttachPicker(kind);
  }

  function renderMessages() {
    const list = $('#messages');
    if (!list) return;
    list.replaceChildren();
    const chat = state.chat;
    if (!chat) return;
    const split = isSplit(chat);
    for (const { threadId, message } of chatMessages(chat)) {
      // In a conversation with one agent whatever it did not write is ours.
      const mine = sentByUs(chat, message);
      const instance = messageInstance(chat, message, threadId);
      if (chat.filter !== null && instance?.key !== chat.filter) continue;
      const card = element('article', undefined, mine ? 'message out' : 'message in');
      const meta = element('div', undefined, 'meta');
      meta.append(
        element('span', `${message.from || 'unknown'} → ${message.to || 'unknown'}`, 'route'),
        element('span', deliveryNote(message.delivery), 'note'),
        element('span', shortTime(message.created_at || message.at), 'time'),
      );
      const shown = message.body == null ? '' : String(message.body);
      const body = element('p', Array.isArray(message.attachments) && message.attachments.length > 0
        ? shown.replace(ATTACHMENT_MARKER, '').trim()
        : shown);
      const delivery = message.delivery || {};
      const stage = element('span', stageLabel(delivery), 'stage');
      stage.dataset.stage = stageLabel(delivery);
      if (split && instance) {
        card.append(element('div', mine ? `to ${instance.label}` : instance.label, 'sender'));
        if (!mine) {
          // Tapping an incoming message answers that instance only.
          card.addEventListener('click', (event) => {
            if (event.target.closest('button, a')) return;
            chat.target = instance.key;
            renderComposer();
          });
        }
      }
      card.append(body, ...attachmentNodes(message.attachments), meta, stage);
      list.append(card);
    }
    scrollToEnd(list);
  }


  // ---- approvals (#265) --------------------------------------------------
  const approvalKey = (row) => `${row.repo}#${row.number}`;

  function renderApprovals() {
    const section = $('#approvals');
    const list = $('#approvals-list');
    if (!section || !list) return;
    list.replaceChildren();
    for (const row of state.approvals) {
      const item = element('li', undefined, 'approval');
      const key = approvalKey(row);
      // Title and repository are inserted as text, never as HTML.
      item.append(element('strong', row.title), element('small', ` ${key}`, 'muted'));
      if (typeof row.url === 'string' && GITHUB_ISSUE_URL.test(row.url)) {
        const link = element('a', ' Open on GitHub');
        link.href = row.url;
        link.rel = 'noopener noreferrer';
        // The shell opens the link in the external browser, not in this window.
        link.addEventListener('click', (event) => {
          event.preventDefault();
          void call('/api/client/open', { method: 'POST', body: { url: row.url } });
        });
        item.append(link);
      }
      const button = element('button', 'Approve', 'approve-one');
      button.type = 'button';
      button.disabled = state.approving.has(key) || state.approvalResults.has(key);
      button.addEventListener('click', () => { void approveOne(row); });
      item.append(button);
      const result = state.approvalResults.get(key);
      if (result) item.append(element('span', ` ${result.word}`, result.ok ? 'muted' : 'error'));
      list.append(item);
    }
    const all = $('#approve-all');
    if (all) all.hidden = state.approvals.every((row) => state.approvalResults.has(approvalKey(row)));
  }

  async function refreshApprovals() {
    const section = $('#approvals');
    if (!section) return;
    const denied = $('#approvals-unavailable');
    const result = await hub('/api/device/approvals');
    if (!result.ok || !result.body || !Array.isArray(result.body.issues)) {
      // Not offered: the hub has approval off, this device has no grant, or the transport is not allowed.
      state.approvals = [];
      section.hidden = true;
      if (denied) denied.hidden = false;
      return;
    }
    state.approvals = result.body.issues.filter((row) => row && typeof row.repo === 'string'
      && Number.isSafeInteger(row.number) && typeof row.title === 'string' && typeof row.updatedAt === 'string');
    state.approvalResults = new Map();
    section.hidden = false;
    if (denied) denied.hidden = true;
    setStatus('#approvals-status', state.approvals.length
      ? `${state.approvals.length} waiting${result.body.partial ? ' (partial list)' : ''}.`
      : 'Nothing is waiting.');
    renderApprovals();
  }

  // One request per issue. Returns false when the batch must stop (device refused).
  async function approveOne(row) {
    const key = approvalKey(row);
    if (state.approving.has(key) || state.approvalResults.has(key)) return true;
    state.approving.add(key);
    renderApprovals();
    let keepGoing = true;
    try {
      const result = await hub('/api/device/approve', {
        method: 'POST',
        body: { repo: row.repo, number: row.number, updatedAt: row.updatedAt },
      });
      const reason = result.body && result.body.reason;
      if (result.ok && result.body && result.body.status === 'approved') {
        state.approvalResults.set(key, { ok: true, word: 'approved' });
      } else {
        state.approvalResults.set(key, { ok: false, word: APPROVAL_WORDS[reason] || `failed (${result.status})` });
        if (result.status === 401 || result.status === 403) keepGoing = false;
      }
    } finally {
      state.approving.delete(key);
      renderApprovals();
      const outcome = state.approvalResults.get(key);
      if (outcome) {
        state.commands.unshift({ text: `Approve ${key}: ${outcome.word}`, ok: outcome.ok, at: new Date().toISOString() });
        renderCommands();
      }
    }
    return keepGoing;
  }

  async function approveAllShown() {
    for (const row of [...state.approvals]) {
      if (!state.paired) break;
      if (!(await approveOne(row))) break;
    }
    const approved = [...state.approvalResults.values()].filter((entry) => entry.ok).length;
    setStatus('#approvals-status', `${approved} approved, ${state.approvals.length - approved} not.`);
  }

  // ---- data ------------------------------------------------------------

  // ---- notifications (Android and Windows shells) ----------------------
  // The shell answers /api/client/notify. A host without it (the desktop
  // shell on another system) answers an error, and the panel stays hidden.
  const NOTIFY_REASONS = {
    'permission-denied': 'Notifications are off: the notification permission was refused.',
    disconnected: 'Disconnected from the hub. New messages show only while the app is open.',
    blocked: 'Notifications are blocked in system settings. Allow Garden Hub notifications to see new messages.',
    revoked: 'Notifications are off: this device was removed from the hub. Pair again.',
    'not-paired': 'Notifications are off: this device is not paired.',
    stopped: 'Notifications are off: the system stopped the background service.',
    off: 'Notifications are off.',
  };

  function renderNotify() {
    const panel = $('#notify');
    const info = state.notify;
    if (panel) panel.hidden = !(info && state.paired);
    if (!info) return;
    const enabled = $('#notify-enabled');
    if (enabled) enabled.checked = info.enabled === true;
    const text = $('#notify-text');
    if (text) text.checked = info.show_text === true;
    if (info.enabled && info.state === 'connected') setStatus('#notify-status', 'Connected. New messages notify you.');
    else setStatus('#notify-status', NOTIFY_REASONS[info.state] || NOTIFY_REASONS.off, info.enabled ? 'error' : undefined);
    renderMute();
  }

  // The instance the mute button acts on: the only one, or the filtered one.
  // Muting is per thread on the shell, so it covers every thread of the instance.
  function muteInstance() {
    const chat = state.chat;
    if (!chat) return null;
    return isSplit(chat) ? instanceOf(chat, chat.filter) : chat.group.instances[0];
  }

  const isMuted = (info, threadId) => Array.isArray(info.muted) && info.muted.includes(threadId);

  function renderMute() {
    const button = $('#mute-thread');
    if (!button) return;
    const info = state.notify;
    const instance = muteInstance();
    button.hidden = !(info && instance);
    if (button.hidden) return;
    const muted = instance.threadIds.every((id) => isMuted(info, id));
    button.textContent = muted ? '🔕' : '🔔';
    button.setAttribute('aria-label', muted ? 'Unmute this conversation' : 'Mute this conversation');
    button.title = button.getAttribute('aria-label');
  }

  async function toggleMute() {
    const info = state.notify;
    const instance = muteInstance();
    if (!info || !instance) return;
    const muted = instance.threadIds.every((id) => isMuted(info, id));
    for (const id of instance.threadIds) {
      if (isMuted(info, id) === muted) await changeNotify({ mute: { thread_id: id, muted: !muted } });
    }
  }

  async function refreshNotify() {
    const result = await call('/api/client/notify');
    state.notify = result.ok && result.body && result.body.source === 'available' ? result.body : null;
    renderNotify();
  }

  async function changeNotify(body) {
    const result = await call('/api/client/notify', { method: 'POST', body });
    if (result.ok && result.body) state.notify = result.body;
    renderNotify();
  }

  async function openPendingThread() {
    if (!state.notify) return;
    const result = await call('/api/client/pending-thread');
    // A clicked room notification names a room instead of a thread (#353).
    const roomId = result.ok && result.body ? result.body.room_id : null;
    if (typeof roomId === 'string' && roomId !== '') {
      await showRoom(roomId);
      return;
    }
    const threadId = result.ok && result.body ? result.body.thread_id : null;
    if (typeof threadId !== 'string' || threadId === '') return;
    const find = () => state.threads.find((thread) => thread.thread_id === threadId);
    if (!find()) await refreshThreads();
    const known = find();
    if (!known) {
      await openChat(loneThread(threadId), { filter: null });
      return;
    }
    const { agent, instance } = parsePeer(known.peer || known.thread_id);
    const group = agentGroups().find((entry) => entry.agent === agent);
    await openChat(group, { filter: group.instances.length > 1 ? instance : null, threadId });
  }

  async function refreshStatus() {
    const result = await call('/api/client/status');
    if (result.ok && result.body) {
      state.paired = result.body.paired === true;
      state.hubUrl = typeof result.body.hub_url === 'string' ? result.body.hub_url : '';
      // Only a shell that knows its own build sends one.
      const build = $('#build');
      if (build) build.textContent = typeof result.body.version === 'string' ? result.body.version : '';
      const scanButton = $('#pairing-scan');
      if (scanButton) scanButton.hidden = result.body.scan !== true;
      const field = $('#hub-address');
      if (field && document.activeElement !== field) field.value = state.hubUrl;
    }
    renderPairing();
    if (state.paired) {
      await refreshNotify();
      await refreshChat();
      await openPendingThread();
    } else {
      renderNotify();
    }
  }

  async function refreshChat() {
    const recipients = await hub('/api/mail/recipients');
    if (recipients.ok && recipients.body && Array.isArray(recipients.body.recipients)) {
      state.recipients = recipients.body.recipients;
      if (typeof recipients.body.actor === 'string') state.actor = recipients.body.actor;
      if (Array.isArray(recipients.body.unavailable_states)) state.unavailableStates = recipients.body.unavailable_states;
      renderRecipients();
      syncPlanets();
    }
    await refreshThreads();
    if (state.paired) await refreshLanes();
    if (state.paired) await refreshRooms();
    if (state.paired) await refreshApprovals();
  }

  async function refreshThreads() {
    const threads = await hub('/api/mail/threads?limit=100');
    if (threads.ok && threads.body && Array.isArray(threads.body.threads)) {
      state.threads = threads.body.threads;
      state.moreThreads = Boolean(threads.body.next);
      if (typeof threads.body.actor === 'string') state.actor = threads.body.actor;
      // On the first read of a new device nothing counts as unread.
      if (state.seen === null) markSeen(state.threads);
      syncChat();
      noteMail();
      renderThreads();
      if (document.body.dataset.view === 'chats') void pinDefault();
      setStatus('#threads-status', state.threads.length ? `${state.threads.length} thread(s).` : 'No conversations yet.');
    }
  }

  // New messages show up on the screen that is open, without a button.
  async function refreshOpenView() {
    if (!state.paired || document.visibilityState !== 'visible') return;
    const view = document.body.dataset.view;
    if (view === 'chats') await refreshThreads();
    // Without live links the map still shows this device's own mail.
    else if (view === 'map') { if (state.liveLinks !== true) await refreshThreads(); }
    else if (view === 'rooms') await refreshRooms();
    else if (view === 'needs') await refreshLanes();
    else if (view === 'work') await (state.lane === 'forge' ? refreshForge() : refreshLanes());
    else if (view === 'room' && state.roomId) await openRoom(state.roomId);
    else if (view === 'thread' && state.chat) {
      const chat = state.chat;
      await refreshThreads();
      if (state.chat === chat) await loadChat(chat, { poll: true });
    }
  }

  // ---- the live map ----------------------------------------------------
  // The map is view-only. It draws what the hub reports sent, metadata only,
  // and this device's own mail.
  const planetOf = (agent) => (isUser(agent) ? window.GhubMap.YOU : agent);

  function syncPlanets() {
    if (!worldMap) return;
    const agents = new Set(knownPeers().map((peer) => peer.agent).filter((agent) => agent && !agent.startsWith('@') && !isUser(agent)));
    worldMap.setAgents([...agents].map((agent) => ({ key: agent, name: agentName(agent), online: onlineOf(agent) })));
  }

  // The latest message of a thread, when it is new to this page.
  function noteMail() {
    if (!worldMap) return;
    syncPlanets();
    const first = state.mail === null;
    state.mail ??= new Map();
    for (const thread of state.threads) {
      const message = thread.latest_message;
      if (!message?.id || state.mail.get(thread.thread_id) === message.id) continue;
      state.mail.set(thread.thread_id, message.id);
      const at = Date.parse(message.created_at || message.at);
      if (!Number.isFinite(at)) continue;
      const { agent } = parsePeer(thread.peer || thread.thread_id);
      const [from, to] = fromAgent(agent, message) ? [agent, state.actor] : [state.actor, agent];
      const age = Date.now() - at;
      worldMap.traffic(planetOf(from), planetOf(to), {
        at: Math.min(at, Date.now()), link: age < (first ? window.GhubMap.LINK_TTL_MS : FRESH_MS),
      });
    }
  }

  // This device just sent: drawn at once, before the hub reports it.
  function sentTo(ids) {
    if (!worldMap) return;
    for (const id of ids) {
      if (typeof id !== 'string' || id.startsWith('@')) continue;
      worldMap.traffic(window.GhubMap.YOU, planetOf(parsePeer(id).agent));
    }
  }

  function renderMapNote() {
    const note = $('#map-note');
    if (!note) return;
    const text = state.activityFailed ? 'Cannot read the hub. Retrying.'
      : state.liveLinks === false ? 'Live links are unavailable on this hub. Showing your own messages.' : '';
    note.textContent = text;
    note.hidden = text === '';
  }

  function applyActivity(body, first) {
    state.liveLinks = true;
    state.activityCursor = typeof body.cursor === 'string' ? body.cursor : null;
    const ids = (rows) => rows.filter((id) => typeof id === 'string' && id !== '');
    state.liveAgents = new Set(ids(body.agents.filter((row) => row?.online === true).map((row) => row.id)).map((id) => parsePeer(id).agent));
    const events = body.events.filter((row) => typeof row?.from === 'string' && typeof row.to === 'string');
    for (const id of ids([...body.agents.map((row) => row?.id), ...events.flatMap((row) => [row.from, row.to])])) state.liveIds.add(id);
    syncPlanets();
    for (const event of events) {
      const at = Math.min(Date.parse(event.at) || Date.now(), Date.now());
      worldMap.traffic(planetOf(parsePeer(event.from).agent), planetOf(parsePeer(event.to).agent), {
        at, link: Date.now() - at < (first ? window.GhubMap.LINK_TTL_MS : FRESH_MS),
      });
    }
  }

  // Mirrors activityPollAllowed in tools/ghub-client-rules.ts.
  function activityPollAllowed(paired, mapShown, visible, busy, coolingDown) {
    return paired < 1 || mapShown < 1 || visible < 1 || busy >= 1 || coolingDown >= 1 ? 0 : 1;
  }

  // The same rule runs the animation and sends each poll.
  const mayPoll = (busy, coolingDown) => worldMap !== null && activityPollAllowed(
    Number(state.paired), Number(document.body.dataset.view === 'map'), Number(document.visibilityState === 'visible'),
    Number(busy), Number(coolingDown),
  ) === 1;
  const mapVisible = () => mayPoll(false, false);

  async function pollActivity() {
    if (!mayPoll(state.activityBusy, Date.now() < state.activityRetryAt)) return;
    state.activityBusy = true;
    try {
      const first = state.activityCursor === null;
      const since = first ? '' : `?since=${encodeURIComponent(state.activityCursor)}`;
      const result = await hub(`/api/device/activity${since}`);
      if (result.dropped || !state.paired) return;
      const read = result.ok && Array.isArray(result.body?.agents) && Array.isArray(result.body?.events);
      // A hub without the route, or that refuses it, is asked again later.
      const missing = result.status === 404 || result.status === 403;
      state.activityFailed = !read && !missing;
      if (read) applyActivity(result.body, first);
      else if (missing) {
        state.liveLinks = false;
        state.activityRetryAt = Date.now() + FRESH_MS;
      }
      syncPlanets();
      renderMapNote();
    } finally {
      state.activityBusy = false;
    }
  }

  // Animation and polling run only while the map is on screen.
  function syncMap() {
    if (mapVisible()) {
      worldMap.start();
      if (state.activityTimer === null) {
        state.activityTimer = window.setInterval(() => { void pollActivity(); }, ACTIVITY_MS);
        void pollActivity();
      }
      return;
    }
    worldMap?.stop();
    if (state.activityTimer !== null) window.clearInterval(state.activityTimer);
    state.activityTimer = null;
  }

  // Everything remembered about one hub goes with it.
  function forgetHub() {
    state.liveLinks = null;
    state.liveAgents = new Set();
    state.liveIds = new Set();
    state.activityCursor = null;
    state.activityRetryAt = 0;
    state.activityFailed = false;
    state.mail = null;
    state.seen = null;
    state.pins = { list: [], chosen: false };
    state.fold = new Map();
    state.pinCounted = false;
    store('ghub.seen', null);
    store('ghub.pins', null);
    worldMap?.clear();
    renderMapNote();
    renderPin();
  }

  // ---- lanes and Forge (#372) ------------------------------------------

  function renderCommands() {
    const section = $('#commands');
    const list = $('#commands-list');
    if (!section || !list) return;
    section.hidden = state.commands.length === 0;
    list.replaceChildren();
    for (const entry of state.commands.slice(0, 20)) {
      list.append(element('li', `${shortTime(entry.at)} · ${entry.text}`, entry.ok ? undefined : 'error'));
    }
  }

  function ago(value) {
    const ms = Date.now() - Date.parse(value);
    if (!Number.isFinite(ms) || ms < 0) return 'unknown time';
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) return `${minutes} min`;
    if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
    return `${Math.floor(minutes / (24 * 60))} d`;
  }

  // The hub's answer, or why there is none. Never an empty page for a failure.
  async function readStatus(path, rows) {
    const result = await hub(path);
    if (result.dropped) return null;
    if (result.ok && result.body && result.body.source === 'available' && Array.isArray(result.body[rows])) return result.body;
    if (result.ok && result.body && result.body.source === 'not-configured') return { unavailable: 'not-configured' };
    if (result.status === 404) return { unavailable: 'This hub is too old to answer. Update the hub.' };
    return { unavailable: result.status === 0 ? 'The hub cannot be reached.' : 'The source is unavailable.' };
  }

  async function refreshLanes() {
    const answer = await readStatus('/api/device/lanes', 'orders');
    if (answer === null) return;
    state.lanes = answer;
    renderAttention();
    renderWork();
  }

  async function refreshForge() {
    const answer = await readStatus('/api/device/forge', 'goals');
    if (answer === null) return;
    state.forge = answer;
    renderWork();
  }

  function orderTitle(order) {
    const where = order.repository ? order.repository.split('/').pop() : 'private repository';
    const number = order.pull_request ? `PR ${order.pull_request}` : order.issue ? `#${order.issue}` : '';
    return `${order.assignee || 'unassigned'} · ${where} ${number}`.trim();
  }

  function card(title, ...lines) {
    const node = element('article', undefined, 'card');
    node.append(element('strong', title), ...lines.filter(Boolean).map((line) => element('span', line)));
    return node;
  }

  function orderCard(order, running) {
    const held = order.state === 'claimed';
    return card(
      orderTitle(order),
      held ? `${order.kind || 'order'} · ${running.has(order.order_id) ? 'running' : 'claimed'} · held ${ago(order.claimed_at)}`
        : `${order.kind || 'order'} · ${order.state === 'open' ? 'queued' : order.state} · ${ago(order.updated_at)} ago`,
    );
  }

  function runningOrders(page) {
    const rows = page.attempt_evidence && Array.isArray(page.attempt_evidence.rows) ? page.attempt_evidence.rows : [];
    return new Set(rows.filter((row) => row.state === 'running' && row.execution_started_at).map((row) => row.order_id));
  }

  function renderAttention() {
    const list = $('#attention-list');
    const page = state.lanes;
    if (!list || !page) return;
    list.replaceChildren();
    if (page.unavailable) {
      setStatus('#attention-status', `Lane status: ${page.unavailable}`, 'error');
      return;
    }
    const long = page.orders.filter((order) => order.state === 'claimed'
      && Date.now() - Date.parse(order.claimed_at) > LONG_HELD_MS);
    const running = runningOrders(page);
    for (const order of long) list.append(orderCard(order, running));
    setStatus('#attention-status', long.length ? 'Held for a long time. It may still be working.' : 'No order has been held for more than 30 minutes.');
  }

  function showCounts(pairs) {
    const box = $('#work-counts');
    box.replaceChildren();
    for (const [label, value] of pairs) {
      const cell = element('div');
      cell.append(element('b', value), document.createTextNode(label));
      box.append(cell);
    }
  }

  function group(list, title, nodes, empty) {
    list.append(element('p', title, 'group-title'));
    if (nodes.length) list.append(...nodes);
    else list.append(element('p', empty, 'muted'));
  }

  function renderLane(list, page) {
    const review = state.lane === 'review';
    const orders = page.orders.filter((order) => (order.kind === 'review') === review);
    const running = runningOrders(page);
    const held = orders.filter((order) => order.state === 'claimed');
    const queued = orders.filter((order) => order.state === 'open' || order.state === 'waiting');
    const finished = orders.filter((order) => !['claimed', 'open', 'waiting'].includes(order.state));
    const today = finished.filter((order) => Date.now() - Date.parse(order.updated_at) < 24 * 60 * 60 * 1000);
    const more = page.truncated ? '+' : '';
    showCounts([
      ['Queued', queued.length],
      ['Held', held.length],
      ['Done 24h', `${today.filter((order) => order.state === 'done').length}${more}`],
      ['Dropped 24h', `${today.filter((order) => order.state === 'dropped').length}${more}`],
    ]);
    const roster = review ? page.reviewer_roster : page.worker_roster;
    const busy = new Set(held.map((order) => order.assignee));
    group(list, 'Held now', held.map((order) => orderCard(order, running)), 'Nothing is held.');
    group(list, 'Queue', queued.map((order) => orderCard(order, running)), 'Nothing is queued.');
    group(list, 'Recently finished', finished.slice(0, 10).map((order) => orderCard(order, running)), 'Nothing finished.');
    const free = roster ? roster.agents.filter((name) => !busy.has(name)) : [];
    group(list, review ? 'Reviewers with no claim' : 'Workers with no claim',
      free.length ? [element('p', free.map(peerLabel).join(', '), 'card')] : [], roster ? 'None.' : 'No roster is configured.');
    setStatus('#work-status', `Read ${shortTime(page.observed_at)}.`);
  }

  function renderForge(list, page) {
    const done = (goal) => ['COMPLETED', 'CANCELLED', 'FAILED'].includes(goal.status);
    showCounts([
      ['Open', page.goals.filter((goal) => !done(goal)).length],
      ['Paused', page.goals.filter((goal) => goal.paused && !done(goal)).length],
      ['Completed', page.goals.filter((goal) => goal.status === 'COMPLETED').length],
      ['Failed', page.goals.filter((goal) => goal.status === 'FAILED').length],
    ]);
    const nodes = [...page.goals].sort((a, b) => Number(done(a)) - Number(done(b))).map((goal) => {
      const node = card(
        goal.title || goal.id || 'Goal',
        `${goal.paused ? 'PAUSED' : goal.status || 'unknown'} · ${goal.repository || 'unknown repository'} · ${ago(goal.updated_at)} ago`,
        goal.items === null ? null : `${goal.accepted ?? 0}/${goal.items} items accepted · ${goal.running ?? 0} running · ${goal.blocked ?? 0} blocked`,
        goal.open_questions ? `${goal.open_questions} open question(s)` : null,
        goal.reason,
      );
      if (goal.items > 0) {
        const bar = document.createElement('progress');
        bar.max = goal.items;
        bar.value = goal.accepted ?? 0;
        node.append(bar);
      }
      return node;
    });
    group(list, page.truncated ? 'Goals (newest 20)' : 'Goals', nodes, 'Forge has no goals.');
    setStatus('#work-status', `Forge ${page.healthy ? 'is healthy' : 'did not pass its health check'} · read ${shortTime(page.observed_at)}.`, page.healthy ? '' : 'error');
  }

  function renderWork() {
    const list = $('#work-list');
    if (!list) return;
    for (const button of document.querySelectorAll('#work-segments button')) {
      button.setAttribute('aria-pressed', String(button.dataset.lane === state.lane));
    }
    const page = state.lane === 'forge' ? state.forge : state.lanes;
    list.replaceChildren();
    $('#work-counts').replaceChildren();
    if (!page) {
      setStatus('#work-status', 'Loading…');
      return;
    }
    if (page.unavailable) {
      setStatus('#work-status', page.unavailable === 'not-configured'
        ? 'Forge is not configured on this hub (GHUB_FORGE_URL).' : page.unavailable, 'error');
      return;
    }
    if (state.lane === 'forge') renderForge(list, page);
    else renderLane(list, page);
  }

  // ---- rooms (#334) ----------------------------------------------------
  // Fixed members and one shared timeline. Names and messages are text only.

  function renderRoomList() {
    const list = $('#rooms-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.rooms.length) list.append(element('p', 'No rooms yet.', 'muted'));
    for (const room of state.rooms) {
      const button = listRow(room.name, `${room.members.length} member(s)${room.unread > 0 ? `, ${room.unread} unread` : ''}`, '');
      if (room.id === state.roomId) button.setAttribute('aria-current', 'true');
      button.addEventListener('click', () => { void showRoom(room.id); });
      list.append(button);
    }
  }

  function renderRoom() {
    const detail = $('#room-detail');
    if (!detail) return;
    const room = state.room;
    detail.hidden = room === null;
    if (room === null) return;
    $('#room-title').textContent = scrub(room.name);
    const members = $('#room-members');
    members.replaceChildren();
    for (const member of room.members) {
      const item = element('li', peerLabel(member));
      const remove = element('button', 'Remove');
      remove.type = 'button';
      remove.setAttribute('aria-label', `Remove ${peerLabel(member)}`);
      remove.addEventListener('click', () => { void changeRoomMember('remove', member); });
      item.append(' ', remove);
      members.append(item);
    }
    const select = $('#room-member-add');
    select.replaceChildren();
    for (const entry of pickable(state.recipients.filter((item) => !room.members.includes(item.id)))) {
      const named = entry.name && entry.name !== entry.id && !parsePeer(entry.id).harness;
      const option = element('option', named ? `${entry.name} (${entry.id})` : peerLabel(entry.id));
      option.value = entry.id;
      select.append(option);
    }
    const box = $('#room-messages');
    box.replaceChildren();
    for (const message of room.messages) {
      const mine = !room.members.includes(message.from);
      const item = element('li', undefined, mine ? 'message out' : 'message in');
      const meta = element('div', undefined, 'meta');
      meta.append(element('span', shortTime(message.at) || message.at));
      if (!mine) item.append(element('div', peerLabel(message.from), 'sender'));
      item.append(element('p', message.body), meta);
      if (message.deliveries.length > 0) {
        const line = message.deliveries
          .map((entry) => `${peerLabel(entry.member)}: ${entry.status === 'failed' ? 'unavailable' : stageLabel(entry.delivery)}`)
          .join(', ');
        item.append(element('small', `To ${message.members.map(peerLabel).join(', ')}. ${line}. Accepted is not delivered.`, 'muted'));
      }
      box.append(item);
    }
    scrollToEnd(box);
  }

  async function refreshRooms() {
    const result = await hub('/api/mail/rooms');
    if (!result.ok || !result.body || !Array.isArray(result.body.rooms)) {
      setStatus('#rooms-status', 'Rooms unavailable.', 'error');
      return;
    }
    state.rooms = result.body.rooms;
    if (state.roomId && !state.rooms.some((room) => room.id === state.roomId)) {
      state.roomId = null;
      state.room = null;
    }
    setStatus('#rooms-status', state.rooms.length ? `${state.rooms.length} room(s).` : 'No rooms yet.');
    renderRoomList();
    renderRoom();
    // Only a room on screen is reloaded: loading one also marks it read.
    if (state.roomId && document.body.dataset.view === 'room') await openRoom(state.roomId);
  }

  async function openRoom(roomId) {
    const result = await hub(`/api/mail/rooms/${encodeURIComponent(roomId)}`);
    // A reply for a room that is no longer selected is dropped.
    if (state.roomId !== roomId || !result.ok || !result.body || !result.body.room) return;
    state.room = result.body.room;
    renderRoom();
    await hub(`/api/mail/rooms/${encodeURIComponent(roomId)}/read`, { method: 'POST', body: {} });
    const summary = state.rooms.find((room) => room.id === roomId);
    if (summary) summary.unread = 0;
    renderRoomList();
  }

  async function changeRoomMember(action, member) {
    if (!state.room) return;
    const result = await hub(`/api/mail/rooms/${encodeURIComponent(state.room.id)}/members/${action}`, { method: 'POST', body: { member } });
    if (!result.ok) {
      setStatus('#room-status', `Could not change members: ${(result.body && result.body.reason) || result.status}`, 'error');
      return;
    }
    setStatus('#room-status', action === 'add' ? 'Member added.' : 'Member removed.');
    await refreshRooms();
  }

  async function createRoom(event) {
    event.preventDefault();
    const field = $('#rooms-create-name');
    const result = await hub('/api/mail/rooms', { method: 'POST', body: { name: field ? field.value : '', members: [] } });
    if (!result.ok) {
      setStatus('#rooms-status', `Could not create the room: ${(result.body && result.body.reason) || result.status}`, 'error');
      return;
    }
    if (field) field.value = '';
    await refreshRooms();
    await showRoom(result.body.room.id);
  }

  async function sendRoomMessage(event) {
    event.preventDefault();
    if (!state.room || state.roomSending) return;
    const field = $('#room-send-body');
    const body = field ? field.value : '';
    if (body.trim() === '') {
      setStatus('#room-status', 'Write a message first.', 'error');
      return;
    }
    state.roomSending = true;
    state.roomCommandId = state.roomCommandId || newCommandId('room');
    const roomId = state.room.id;
    try {
      const result = await hub(`/api/mail/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: 'POST', body: { commandId: state.roomCommandId, body },
      });
      // The user may have moved on; leave the other room's draft alone.
      if (state.roomId !== roomId) return;
      if (!result.ok) {
        setStatus('#room-status', `Send failed: ${(result.body && result.body.reason) || result.status}`, 'error');
        return;
      }
      state.roomCommandId = null;
      if (field) field.value = '';
      setStatus('#room-status', 'Sent to the room.');
      await refreshRooms();
    } finally {
      state.roomSending = false;
    }
  }

  async function renameRoom() {
    if (!state.room) return;
    const name = window.prompt('Room name', scrub(state.room.name));
    if (name === null) return;
    const result = await hub(`/api/mail/rooms/${encodeURIComponent(state.room.id)}/rename`, { method: 'POST', body: { name } });
    if (!result.ok) setStatus('#room-status', `Rename failed: ${(result.body && result.body.reason) || result.status}`, 'error');
    await refreshRooms();
  }

  async function deleteRoom() {
    if (!state.room || !window.confirm(scrub(`Delete the room "${state.room.name}" and its timeline?`))) return;
    await hub(`/api/mail/rooms/${encodeURIComponent(state.room.id)}/delete`, { method: 'POST', body: {} });
    state.roomId = null;
    state.room = null;
    goBack();
    await refreshRooms();
  }

  function recipientsForSend() {
    if (state.colony) return '@colony';
    if (state.group.size > 0) return [...state.group];
    const select = $('#recipient');
    const single = select ? select.value.trim() : '';
    return single === '' ? null : single;
  }

  function renderFanout(results) {
    const fanoutList = $('#fanout-results');
    if (!fanoutList || !Array.isArray(results)) return;
    fanoutList.replaceChildren();
    for (const entry of results) {
      const stage = stageLabel(entry.delivery);
      const item = element('li', `${peerLabel(entry.to)}: ${stage}`);
      if (stage === 'accepted') item.append(element('span', ' — not delivered', 'muted'));
      fanoutList.append(item);
    }
    fanoutList.hidden = results.length === 0;
  }

  async function sendMessage(event) {
    event.preventDefault();
    const bodyField = $('#compose-body');
    const body = bodyField ? bodyField.value : '';
    const to = recipientsForSend();
    const files = state.attach.compose;
    if (to === null || (body.trim() === '' && files.length === 0)) {
      setStatus('#compose-status', 'Choose a recipient and write a message.', 'error');
      return;
    }
    if (files.length > 0 && typeof to !== 'string') {
      setStatus('#compose-status', 'Files go to one recipient. Clear the files or choose one recipient.', 'error');
      return;
    }
    state.composeCommandId = state.composeCommandId || newCommandId('client');
    const result = await hub('/api/mail/messages', {
      method: 'POST',
      body: {
        commandId: state.composeCommandId,
        to,
        body: body.trim() === '' ? 'Attachment' : body,
        ...(files.length > 0 ? { attachments: files.map((file) => file.id) } : {}),
      },
    });
    if (!result.ok) {
      setStatus('#compose-status', `Send failed: ${(result.body && result.body.reason) || result.status}`, 'error');
      return;
    }
    state.composeCommandId = null;
    if (bodyField) bodyField.value = '';
    clearAttachments('compose');
    sentTo(Array.isArray(result.body?.results) ? result.body.results.map((entry) => entry.to) : [to].flat());
    if (result.body && Array.isArray(result.body.results)) renderFanout(result.body.results);
    setStatus('#compose-status', 'Sent. Accepted is not delivered: the stage rises only from recorded evidence.');
    await refreshChat();
  }

  // Mirrors the proven fanoutTargetAction (tools/ghub-client-rules.ts):
  // 0 = send nothing, 1 = repeat the recorded request, 2 = send a new one.
  function fanoutTargetAction(recorded, sameMessage, sent, sameAddress) {
    if (recorded < 1) return 2;
    if (sameMessage < 1) return 2;
    if (sent >= 1) return 0;
    if (sameAddress < 1) return 2;
    return 1;
  }

  // The two functions a test compares with what they stand for.
  window.ghubRules = { parsePeer, fanoutTargetAction, activityPollAllowed, defaultPinApplies };

  // A stored file belongs to the first message that names it, so every further
  // request uploads a copy of its own.
  async function ownAttachment(entry) {
    if (!entry.used) {
      entry.used = true;
      return entry.id;
    }
    const result = await uploadAttachment(entry.file);
    const id = result.body?.attachment?.id;
    if (!result.ok || typeof id !== 'string' || !ATTACHMENT_ID.test(id)) throw new Error(result.body?.reason || result.status);
    return id;
  }

  // One target's request is built once, so a retry repeats it byte for byte.
  async function sendRecord(record) {
    if (!record.payload) {
      const attachments = [];
      try {
        for (const entry of record.files) attachments.push(await ownAttachment(entry));
      } catch (error) {
        return { ok: false, reason: error.message };
      }
      record.payload = { ...record.request, ...(attachments.length > 0 ? { attachments } : {}) };
    }
    const result = await hub('/api/mail/messages', { method: 'POST', body: record.payload });
    if (!result.ok) return { ok: false, reason: result.body?.reason || result.status };
    record.sent = true;
    sentTo([record.request.to]);
    return { ok: true, delivery: result.body?.receipt?.outcome };
  }

  // The message goes once to each target, on that instance's newest thread, and
  // one refusal does not hide or stop the others.
  async function sendReply(event) {
    event.preventDefault();
    const chat = state.chat;
    if (!chat || chat.sending) return;
    const bodyField = $('#reply-body');
    const body = bodyField ? bodyField.value : '';
    const files = [...state.attach.reply];
    if (body.trim() === '' && files.length === 0) {
      setStatus('#reply-status', 'Write a reply first.', 'error');
      return;
    }
    const content = JSON.stringify([body, files.map((file) => file.id)]);
    const targets = targetsOf(chat);
    const rows = [];
    const due = [];
    for (const target of targets) {
      let record = chat.records.get(target.key);
      const action = fanoutTargetAction(
        Number(record !== undefined), Number(record?.content === content),
        Number(record?.sent === true), Number(record?.address === target.address),
      );
      if (action === 2) {
        // A reply answers the last message in the thread, so the hub records the
        // reply-to link and keeps the conversation in one durable thread.
        const history = chat.histories.get(target.threadId);
        const last = history?.length ? history[history.length - 1] : target.latest;
        record = {
          content, address: target.address, files, sent: false, payload: null,
          request: {
            commandId: newCommandId('reply'),
            to: target.address || undefined,
            body: body.trim() === '' ? 'Attachment' : body,
            threadId: target.threadId,
            ...(typeof last?.id === 'string' ? { replyTo: last.id } : {}),
          },
        };
        chat.records.set(target.key, record);
      }
      const row = { label: target.label, ok: true, text: action === 0 ? 'already sent' : 'sending…' };
      rows.push(row);
      if (action !== 0) due.push({ key: target.key, record, row });
    }
    chat.results = rows;
    renderResults();
    if (due.length === 0) {
      setStatus('#reply-status', `Already sent to ${targets.map((target) => target.label).join(', ')}. Nothing was sent again.`);
      return;
    }
    const button = $('#reply-send');
    chat.sending = true;
    if (button) button.disabled = true;
    setStatus('#reply-status', 'Sending…');
    let failure = null;
    await Promise.all(due.map(async ({ key, record, row }) => {
      const outcome = await sendRecord(record);
      row.ok = outcome.ok;
      if (outcome.ok) {
        const stage = stageLabel(outcome.delivery);
        row.text = stage === 'accepted' ? 'accepted — not delivered' : stage;
      } else {
        failure = outcome.reason;
        row.text = `failed (${outcome.reason})`;
        // These requests can never succeed as recorded; the next try is new.
        if (outcome.reason === 'attachment-expired' || outcome.reason === 'command-id-conflict') chat.records.delete(key);
      }
      if (state.chat === chat) renderResults();
    }));
    chat.sending = false;
    if (state.chat !== chat) return;
    if (button) button.disabled = false;
    const sent = rows.filter((row) => row.ok).length;
    const waiting = [...chat.records.values()].some((record) => record.content === content && !record.sent);
    if (failure !== null) {
      setStatus('#reply-status', isSplit(chat)
        ? `Sent to ${sent} of ${rows.length}. Send again to retry only what failed.`
        : `Reply failed: ${failure}`, 'error');
    } else if (waiting) {
      setStatus('#reply-status', 'Sent. Another session has still not received this message.');
    } else {
      chat.records.clear();
      if (bodyField && bodyField.value === body) bodyField.value = '';
      clearAttachments('reply');
      setStatus('#reply-status', 'Reply sent.');
    }
    if (sent === 0) return;
    await loadChat(chat);
    await refreshChat();
  }

  // What a scan or paste holds: `ghub:pair:CODE@ADDRESS`, `ghub:pair:CODE` or
  // the bare code. The shell validates the address; this only splits it.
  function splitPairingText(text) {
    let rest = text.trim();
    if (rest.toLowerCase().startsWith('ghub:pair:')) rest = rest.slice('ghub:pair:'.length);
    const at = rest.indexOf('@');
    if (at === -1) return { code: rest.trim(), hub: '' };
    return { code: rest.slice(0, at).trim(), hub: rest.slice(at + 1).trim() };
  }

  // The reason a reply refused something. A reply that never arrived or has no
  // body is named as such, never passed off as a bad address.
  function refusalReason(result) {
    if (result && result.body && result.body.reason) return result.body.reason;
    if (result && result.unreachable) return 'shell-unreachable';
    if (result && !result.body) return 'no-reply-from-app';
    return 'hub-url-invalid';
  }

  async function checkHub(address) {
    return call('/api/client/hub', { method: 'POST', body: { hub_url: address, preview: true } });
  }

  // Applying a new address forgets the old device token and everything cached
  // from the old hub, and drops replies still on their way.
  function resetForHubChange() {
    state.epoch += 1;
    state.paired = false;
    state.recipients = [];
    state.group = new Set();
    state.colony = false;
    state.threads = [];
    state.chat = null;
    forgetHub();
    state.composeCommandId = null;
    state.rooms = [];
    state.roomId = null;
    state.room = null;
    state.roomCommandId = null;
    state.lanes = null;
    state.forge = null;
    state.commands = [];
    renderCommands();
    renderWork();
    renderRecipients();
    renderThreads();
    renderMessages();
    renderComposer();
    renderRoomList();
    renderRoom();
  }

  async function applyHub(address) {
    const result = await call('/api/client/hub', { method: 'POST', body: { hub_url: address } });
    if (!result.ok || !result.body) return result;
    if (result.body.changed === true) resetForHubChange();
    state.hubUrl = typeof result.body.hub_url === 'string' ? result.body.hub_url : state.hubUrl;
    const field = $('#hub-address');
    if (field) field.value = state.hubUrl;
    renderPairing();
    return result;
  }

  function showConfirm(text, pending) {
    state.pendingHub = pending;
    const box = $('#hub-confirm');
    const label = $('#hub-confirm-text');
    if (label) label.textContent = text;
    if (box) box.hidden = false;
  }

  function hideConfirm() {
    state.pendingHub = null;
    const box = $('#hub-confirm');
    if (box) box.hidden = true;
  }

  async function redeem(code, label, showHub) {
    const result = await call('/api/hub/api/pairing/redeem', { method: 'POST', body: { code, label } });
    if (!result.ok || !result.body || result.body.paired !== true) {
      const reason = result.body && result.body.reason ? result.body.reason : 'pairing-refused';
      setStatus('#pairing-status', `Pairing refused: ${reason}`, 'error');
      return;
    }
    const codeField = $('#pairing-code');
    if (codeField) codeField.value = '';
    state.paired = true;
    renderPairing();
    setStatus('#pairing-status', showHub && state.hubUrl
      ? `Paired with ${state.hubUrl}. This device now has its own token in secure storage.`
      : 'Paired. This device now has its own token in secure storage.');
    await refreshChat();
  }

  async function pair(event) {
    event.preventDefault();
    await pairFromField();
  }

  // Pasted text and a scanned QR code both end here. The address is always
  // checked by the client rules first. Pasted text then waits for the owner to
  // confirm a changed address; a camera scan (scanned = true) does not.
  async function pairFromField(scanned) {
    const codeField = $('#pairing-code');
    const labelField = $('#pairing-label');
    const parsed = splitPairingText(codeField ? codeField.value : '');
    if (parsed.code === '') {
      setStatus('#pairing-status', 'Enter the pairing code shown on the hub.', 'error');
      return;
    }
    const label = labelField && labelField.value.trim() !== '' ? labelField.value.trim() : 'Garden Hub client';
    if (parsed.hub !== '') {
      // The code is only sent once the user has seen the address it goes to.
      const checked = await checkHub(parsed.hub);
      if (!checked.ok || !checked.body) {
        const reason = refusalReason(checked);
        setStatus('#pairing-status', `The scanned hub address was refused: ${reason}`, 'error');
        return;
      }
      if (checked.body.changed === true && scanned === true) {
        const applied = await applyHub(checked.body.hub_url);
        if (!applied.ok) {
          const reason = refusalReason(applied);
          setStatus('#pairing-status', `Hub address refused: ${reason}`, 'error');
          return;
        }
      } else if (checked.body.changed === true) {
        showConfirm(
          `Send this pairing code to ${checked.body.hub_url}? This device will be signed out of ${state.hubUrl || 'its current hub'}.`,
          { kind: 'pair', hub: checked.body.hub_url, code: parsed.code, label },
        );
        setStatus('#pairing-status', 'Confirm the hub address to continue.');
        return;
      }
    }
    await redeem(parsed.code, label, scanned === true);
  }

  const SCAN_MESSAGES = {
    denied: 'Camera permission was refused. Paste the pairing text instead.',
    unavailable: 'No camera is available. Paste the pairing text instead.',
    cancelled: 'Scan cancelled. Nothing was sent.',
    invalid: 'That QR code is not a Garden Hub pairing code.',
    'already-paired': 'This device is already paired. Unpair it first.',
  };

  // Android only: the shell opens the camera and decodes on the device. The
  // page asks for a scan, then polls for the answer.
  async function scanPairing() {
    const button = $('#pairing-scan');
    if (button) button.disabled = true;
    try {
      const started = await call('/api/client/scan', { method: 'POST', body: {} });
      if (!started.ok) {
        const reason = started.body && started.body.reason;
        setStatus('#pairing-status', SCAN_MESSAGES[reason] || 'Scanning is not available here. Paste the pairing text instead.', 'error');
        return;
      }
      setStatus('#pairing-status', 'Point the camera at the QR code on the hub.');
      for (let i = 0; i < 600; i += 1) {
        const polled = await call('/api/client/scan', { method: 'GET' });
        const body = polled.body || {};
        if (!polled.ok || body.state === 'idle') {
          setStatus('#pairing-status', 'Scanning stopped. Paste the pairing text instead.', 'error');
          return;
        }
        if (body.state === 'done' && typeof body.text === 'string') {
          if (state.paired) {
            setStatus('#pairing-status', SCAN_MESSAGES['already-paired'], 'error');
            return;
          }
          const codeField = $('#pairing-code');
          if (codeField) codeField.value = body.text;
          setStatus('#pairing-status', '');
          await pairFromField(true);
          return;
        }
        if (body.state !== 'pending') {
          setStatus('#pairing-status', SCAN_MESSAGES[body.reason] || SCAN_MESSAGES.unavailable, body.state === 'cancelled' ? undefined : 'error');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function saveHub(event) {
    event.preventDefault();
    const field = $('#hub-address');
    const checked = await checkHub(field ? field.value : '');
    if (!checked.ok || !checked.body) {
      const reason = refusalReason(checked);
      setStatus('#hub-status', `Hub address refused: ${reason}`, 'error');
      return;
    }
    if (checked.body.changed !== true) {
      setStatus('#hub-status', 'That is already the hub address.');
      return;
    }
    showConfirm(
      `Use ${checked.body.hub_url} as the hub? This device will forget its pairing with ${state.hubUrl || 'the current hub'} and must pair again.`,
      { kind: 'hub', hub: checked.body.hub_url },
    );
  }

  async function confirmHub() {
    const pending = state.pendingHub;
    hideConfirm();
    if (!pending) return;
    const applied = await applyHub(pending.hub);
    if (!applied.ok) {
      const reason = refusalReason(applied);
      setStatus(pending.kind === 'pair' ? '#pairing-status' : '#hub-status', `Hub address refused: ${reason}`, 'error');
      return;
    }
    if (pending.kind === 'pair') {
      await redeem(pending.code, pending.label);
    } else {
      setStatus('#hub-status', `Hub address set to ${state.hubUrl}. Pair this device again.`);
    }
  }

  async function unpair() {
    const result = await call('/api/client/unpair', { method: 'POST', body: {} });
    if (result.ok) {
      state.paired = false;
      state.threads = [];
      state.chat = null;
      state.recipients = [];
      forgetHub();
      state.rooms = [];
      state.roomId = null;
      state.room = null;
      state.lanes = null;
      state.forge = null;
      state.commands = [];
      renderCommands();
      renderWork();
      renderPairing();
      renderThreads();
      renderMessages();
      renderComposer();
      renderRoomList();
      renderRoom();
    }
  }

  function updateCounter(textarea, counter) {
    if (!textarea || !counter) return;
    const length = textarea.value.length;
    counter.textContent = `${length.toLocaleString('en-US')} / ${MAX_BODY_CHARS.toLocaleString('en-US')}`;
  }

  for (const button of document.querySelectorAll('#tabs button')) {
    button.addEventListener('click', () => {
      showView(button.dataset.tab);
      void refreshOpenView();
    });
  }
  for (const button of document.querySelectorAll('#work-segments button')) {
    button.addEventListener('click', () => {
      state.lane = button.dataset.lane;
      renderWork();
      void (state.lane === 'forge' ? refreshForge() : refreshLanes());
    });
  }
  const backButton = $('#nav-back');
  if (backButton) backButton.addEventListener('click', goBack);
  const newMessage = $('#new-message');
  if (newMessage) newMessage.addEventListener('click', () => showView('compose'));
  window.addEventListener('popstate', () => {
    const view = document.body.dataset.view;
    if (PARENT_VIEW[view]) showView(PARENT_VIEW[view]);
  });
  window.setInterval(() => { void refreshOpenView(); }, 10_000);

  const pairingForm = $('#pairing-form');
  if (pairingForm) pairingForm.addEventListener('submit', (event) => { void pair(event); });
  const pairingScan = $('#pairing-scan');
  if (pairingScan) pairingScan.addEventListener('click', () => { void scanPairing(); });
  const composeForm = $('#compose-form');
  if (composeForm) composeForm.addEventListener('submit', (event) => { void sendMessage(event); });
  for (const kind of ['compose', 'reply']) {
    const input = $(`#${kind}-file`);
    if (input) input.addEventListener('change', () => { void addAttachment(kind, input); });
    const clear = $(`#${kind}-files-clear`);
    if (clear) clear.addEventListener('click', () => clearAttachments(kind));
  }
  const replyForm = $('#reply-form');
  if (replyForm) replyForm.addEventListener('submit', (event) => { void sendReply(event); });
  const hubForm = $('#hub-form');
  if (hubForm) hubForm.addEventListener('submit', (event) => { void saveHub(event); });
  const hubYes = $('#hub-confirm-yes');
  if (hubYes) hubYes.addEventListener('click', () => { void confirmHub(); });
  const hubNo = $('#hub-confirm-no');
  if (hubNo) hubNo.addEventListener('click', () => { const kind = state.pendingHub && state.pendingHub.kind; hideConfirm(); setStatus(kind === 'pair' ? '#pairing-status' : '#hub-status', 'Cancelled. Nothing was sent.'); });
  const roomsCreateForm = $('#rooms-create-form');
  if (roomsCreateForm) roomsCreateForm.addEventListener('submit', (event) => { void createRoom(event); });
  const roomSendForm = $('#room-send-form');
  if (roomSendForm) roomSendForm.addEventListener('submit', (event) => { void sendRoomMessage(event); });
  const roomRenameButton = $('#room-rename');
  if (roomRenameButton) roomRenameButton.addEventListener('click', () => { void renameRoom(); });
  const roomDeleteButton = $('#room-delete');
  if (roomDeleteButton) roomDeleteButton.addEventListener('click', () => { void deleteRoom(); });
  const roomMemberAddButton = $('#room-member-add-button');
  if (roomMemberAddButton) {
    roomMemberAddButton.addEventListener('click', () => {
      const select = $('#room-member-add');
      if (select && select.value) void changeRoomMember('add', select.value);
    });
  }
  const unpairButton = $('#unpair');
  if (unpairButton) unpairButton.addEventListener('click', () => { void unpair(); });

  const approveAllButton = $('#approve-all');
  if (approveAllButton) approveAllButton.addEventListener('click', () => { void approveAllShown(); });
  const approvalsRefresh = $('#approvals-refresh');
  if (approvalsRefresh) approvalsRefresh.addEventListener('click', () => { void refreshApprovals(); });

  const colonyBox = $('#group-colony');
  if (colonyBox) {
    colonyBox.addEventListener('change', () => { state.colony = colonyBox.checked; });
  }

  const composeBody = $('#compose-body');
  if (composeBody) {
    composeBody.addEventListener('input', () => updateCounter(composeBody, $('#compose-count')));
  }
  const replyBody = $('#reply-body');
  if (replyBody) {
    replyBody.addEventListener('input', () => updateCounter(replyBody, $('#reply-count')));
  }

  const notifyEnabled = $('#notify-enabled');
  if (notifyEnabled) notifyEnabled.addEventListener('change', () => { void changeNotify({ enabled: notifyEnabled.checked }); });
  const notifyText = $('#notify-text');
  if (notifyText) notifyText.addEventListener('change', () => { void changeNotify({ show_text: notifyText.checked }); });
  const muteButton = $('#mute-thread');
  if (muteButton) {
    muteButton.addEventListener('click', () => { void toggleMute(); });
  }
  const replyTarget = $('#reply-target');
  if (replyTarget) {
    replyTarget.addEventListener('change', () => {
      if (!state.chat) return;
      state.chat.target = replyTarget.value || null;
      renderComposer();
    });
  }
  const pinButton = $('#pin-agent');
  if (pinButton) pinButton.addEventListener('click', () => { if (state.chat?.group.agent != null) togglePin(state.chat.group.agent); });
  // Coming back from a tapped notification opens its conversation.
  document.addEventListener('visibilitychange', () => {
    syncMap();
    if (document.visibilityState === 'visible' && state.paired) {
      void refreshNotify().then(openPendingThread);
    }
  });

  void refreshStatus();
})();
