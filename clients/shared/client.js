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
    // The conversation on screen: one identity and all of its threads.
    chat: null,
    // The name the hub gives the person using this device.
    actor: 'owner',
    // Which panel is open over the screen: the list, the recipient picker or
    // the actions of one row.
    sheet: null,
    // The row the actions panel is about.
    actionsFor: null,
    // Live state: null until the hub has answered, then whether it reports it;
    // the Mesh ids it says are online; the ids it has named.
    liveLinks: null,
    liveOnline: new Set(),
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
  const MESH_PEER = /^(.+?)-(claude-code|claude-cli|codex-cli|gemini-cli|oh-my-pi|mcp-bridge|[a-z0-9]+(?:-code|-cli)?)-[0-9a-f]{8}@([^@]+)$/;
  // A service that registers under its own name as the harness, such as the hub itself.
  const TWIN_PEER = /^(.+)-(\1)-[0-9a-f]{8}@([^@]+)$/;
  // A static endpoint has no suffix: <agent>@<harness>, for a harness known by name.
  const STATIC_PEER = /^([^@]+)@(claude-code|claude-cli|claude|codex-cli|codex|openclaw|anima|hermes|opencode|goose|agy|gemini-cli|gemini|oh-my-pi|pi|reasonix|mcp-bridge)$/;
  // The system a harness belongs to, and the word that tells two rows apart.
  const SYSTEMS = {
    claude: ['claude', 'Claude'], 'claude-code': ['claude', 'Claude'], 'claude-cli': ['claude', 'Claude'],
    codex: ['codex', 'Codex'], 'codex-cli': ['codex', 'Codex'], gemini: ['gemini', 'Gemini'], 'gemini-cli': ['gemini', 'Gemini'],
    openclaw: ['openclaw', 'OpenClaw'], anima: ['anima', 'ANIMA'], hermes: ['hermes', 'Hermes'], opencode: ['opencode', 'OpenCode'],
    goose: ['goose', 'Goose'], agy: ['agy', 'Antigravity'], pi: ['pi', 'Pi'], 'oh-my-pi': ['pi', 'Pi'], reasonix: ['reasonix', 'Reasonix'],
  };
  // How many of a row's threads are read for its merged timeline.
  const MAX_CHAT_THREADS = 10;
  // Any Mesh id inside a longer text: with a suffix, then without one.
  const MESH_ID_IN_TEXT = /[A-Za-z0-9_][A-Za-z0-9._-]*?-[a-z0-9]+-[0-9a-f]{8}@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;
  const STATIC_ID_IN_TEXT = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_][A-Za-z0-9._-]*@(?:claude-code|claude-cli|claude|codex-cli|codex|openclaw|anima|hermes|opencode|goose|agy|gemini-cli|gemini|oh-my-pi|pi|reasonix|mcp-bridge)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
  // The agent the hub sends this device's messages as.
  const HUB_AGENT = 'garden-hub';
  // A conversation with nothing newer than this is left out of the list.
  const ARCHIVE_MS = 2 * 24 * 60 * 60 * 1000;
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

  // Kept on this device only: pins, the owner's own names for rows, the row
  // used last, the archive setting and the last message seen in each thread.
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
    return value && Array.isArray(value.list) ? value.list : [];
  };
  const readNames = () => {
    const value = stored('ghub.names', null);
    return value && typeof value === 'object' ? value : {};
  };
  state.pins = readPins();
  state.names = readNames();
  state.last = stored('ghub.last', null);
  state.showArchived = stored('ghub.archived', false) === true;
  state.seen = stored('ghub.seen', null);

  const worldMap = window.GhubMap && document.querySelector('#map-canvas')
    ? window.GhubMap.create({ svg: $('#map-canvas'), recent: $('#map-recent'), label: $('#map-label') })
    : null;

  // ---- names -----------------------------------------------------------
  // No Mesh id is ever shown. A row is one identity: a name on a system.
  function parsePeer(peer) {
    const text = String(peer ?? '');
    const match = TWIN_PEER.exec(text) ?? MESH_PEER.exec(text) ?? STATIC_PEER.exec(text);
    const [agent, harness, host = ''] = match ? match.slice(1) : [text, ''];
    const system = Object.hasOwn(SYSTEMS, harness) ? SYSTEMS[harness][0] : harness;
    return { agent, harness, host, system };
  }

  const isUser = (agent) => agent === state.actor || agent === HUB_AGENT;

  // A plain id takes its system from the harness the hub lists for it.
  function identityOf(id) {
    const peer = parsePeer(id);
    let { system } = peer;
    if (!peer.harness) {
      const harness = state.recipients.find((entry) => entry.id === id)?.harness;
      if (typeof harness === 'string') system = Object.hasOwn(SYSTEMS, harness) ? SYSTEMS[harness][0] : harness;
    }
    return { key: `${peer.agent}\n${system}`, agent: peer.agent, system };
  }

  function agentName(agent) {
    if (isUser(agent)) return 'You';
    const at = agent.indexOf('@');
    const base = at > 0 ? agent.slice(0, at) : agent;
    return base.charAt(0).toUpperCase() + base.slice(1);
  }

  const systemWord = (system) => Object.values(SYSTEMS).find(([key]) => key === system)?.[1]
    ?? system.charAt(0).toUpperCase() + system.slice(1);

  // Every identity the page has heard of, once.
  function knownIdentities() {
    const ids = [...state.threads.map((thread) => thread.peer), ...state.recipients.map((entry) => entry.id), ...state.liveIds];
    const found = new Map();
    for (const id of ids) {
      if (!id || id.startsWith('@')) continue;
      const identity = identityOf(id);
      if (identity.agent && !isUser(identity.agent)) found.set(identity.key, identity);
    }
    return [...found.values()];
  }

  // The owner's own name for the row, else the agent's name, with the system
  // only when another row has the same name.
  function label(key, all = knownIdentities()) {
    if (Object.hasOwn(state.names, key)) return state.names[key];
    const [agent, system] = key.split('\n');
    const name = agentName(agent);
    const shared = all.some((other) => other.key !== key && agentName(other.agent).toLowerCase() === name.toLowerCase());
    return shared && system ? `${name} · ${systemWord(system)}` : name;
  }

  function meshName(id) {
    const { key, agent } = identityOf(id);
    return isUser(agent) ? 'You' : label(key);
  }

  // Every remote string goes through here before it is shown.
  const scrub = (text) => String(text).replace(MESH_ID_IN_TEXT, (id) => meshName(id)).replace(STATIC_ID_IN_TEXT, (id) => meshName(id));

  // How a recipient or room member reads.
  function peerLabel(id) {
    const { key, system } = identityOf(id);
    if (Object.hasOwn(state.names, key) || system) return meshName(id);
    const entry = state.recipients.find((item) => item.id === id);
    return scrub(entry?.name || id);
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

  // The plain state under a message: no transport name. A stage this page does
  // not know claims no more than that the message was sent.
  function deliveryNote(delivery) {
    const stage = stageLabel(delivery);
    if (stage === 'unavailable') return delivery.state === 'unknown' ? 'unknown' : 'failed';
    return ['delivered', 'visible', 'read', 'answered'].includes(stage) ? 'delivered' : 'sent';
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
  const PARENT_VIEW = { compose: 'thread', room: 'rooms', rooms: 'thread', needs: 'thread', settings: 'thread' };
  const VIEW_TITLES = { map: 'Map', compose: 'New message', needs: 'Needs you', rooms: 'Rooms', work: 'Work', settings: 'Settings' };

  // `history` is false when the system back button already moved there.
  function showView(name, title, { history = true } = {}) {
    const previous = document.body.dataset.view;
    if (history && PARENT_VIEW[name] && previous !== name) {
      const entry = { view: name };
      // A panel's entry, or a sibling's, is taken over; anything else is added.
      if (window.history.state?.sheet || (PARENT_VIEW[previous] && PARENT_VIEW[name] !== previous)) window.history.replaceState(entry, '');
      else window.history.pushState(entry, '');
    }
    document.body.dataset.view = name;
    const heading = $('#appbar-title');
    if (heading) {
      heading.textContent = scrub(title || VIEW_TITLES[name] || '');
      // On the chat screen the name opens that row's actions.
      if (name === 'thread') {
        heading.setAttribute('role', 'button');
        heading.tabIndex = 0;
        renderHeader();
      } else {
        heading.removeAttribute('role');
        heading.removeAttribute('tabindex');
      }
    }
    const tab = name === 'map' || name === 'work' ? name : 'chats';
    for (const button of document.querySelectorAll('#tabs button')) {
      if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    const details = $('#hub-details');
    if (details) details.open = name === 'settings';
    syncMap();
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
    const words = text.replace(/^[@#]/, '').split(/[\s._·-]+/).filter(Boolean);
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
      for (const entry of pickable()) {
        const option = element('option', entry.label);
        option.value = entry.id;
        select.append(option);
      }
      if (previous && state.recipients.some((entry) => entry.id === previous)) select.value = previous;
    }
    const groupList = $('#group-list');
    if (groupList) {
      groupList.replaceChildren();
      for (const entry of pickable()) {
        const item = element('label', undefined, 'group-item');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = entry.id;
        box.checked = state.group.has(entry.id);
        box.addEventListener('change', () => {
          if (box.checked) state.group.add(entry.id);
          else state.group.delete(entry.id);
        });
        item.append(box, element('span', entry.label));
        groupList.append(item);
      }
    }
  }

  // One choice per identity among those the hub lists as recipients: the
  // address a message to that row goes to.
  function pickable() {
    const chosen = new Map();
    for (const entry of state.recipients) {
      const { key } = identityOf(entry.id);
      if (chosen.has(key)) continue;
      chosen.set(key, { id: chooseSession(sessionsOf(key))?.address ?? entry.id, label: peerLabel(entry.id) });
    }
    return [...chosen.values()];
  }

  // ---- rows and sessions -------------------------------------------------
  // The hub lists one thread per Mesh id. A row gathers the threads of one
  // identity; each Mesh id behind it is a session. Threads arrive newest
  // first, and the rows keep that order.
  const whenOf = (message) => Date.parse(message?.created_at || message?.at);

  function agentGroups() {
    const groups = new Map();
    for (const thread of state.threads) {
      const { key, agent, system } = identityOf(thread.peer || thread.thread_id);
      let group = groups.get(key);
      if (!group) {
        group = { key, agent, system, threads: [], latest: thread.latest_message, latestAt: 0 };
        groups.set(key, group);
      }
      group.threads.push(thread);
      group.latestAt = Math.max(group.latestAt, whenOf(thread.latest_message) || 0);
    }
    return [...groups.values()];
  }

  // The addresses of one row: those it has a thread with, and those the hub
  // lists as recipients.
  function sessionsOf(key) {
    const sessions = new Map();
    for (const thread of state.threads) {
      const address = thread.peer || thread.thread_id;
      if (identityOf(address).key !== key) continue;
      const known = sessions.get(address);
      if (known) known.threadIds.push(thread.thread_id);
      else sessions.set(address, { address, threadId: thread.thread_id, threadIds: [thread.thread_id], latest: thread.latest_message, latestAt: whenOf(thread.latest_message) || 0 });
    }
    for (const { id } of state.recipients) {
      if (!sessions.has(id) && identityOf(id).key === key) sessions.set(id, { address: id, threadId: null, threadIds: [], latest: null, latestAt: 0 });
    }
    return [...sessions.values()];
  }

  const isOnline = (address) => (state.liveLinks === true
    ? state.liveOnline.has(address)
    : state.recipients.find((entry) => entry.id === address)?.online === true);

  // Mirrors sessionBeats in tools/ghub-client-rules.ts.
  function sessionBeats(online, bestOnline, newer) {
    if ((online >= 1) !== (bestOnline >= 1)) return online >= 1 ? 1 : 0;
    return newer >= 1 ? 1 : 0;
  }

  // The online session when there is one, else the newest.
  function chooseSession(sessions) {
    let best = null;
    for (const session of sessions) {
      if (!best || sessionBeats(Number(isOnline(session.address)), Number(isOnline(best.address)), Number(session.latestAt > best.latestAt))) best = session;
    }
    return best;
  }

  // A thread the list does not hold (an old notification): it is read alone,
  // and who it is with is not known.
  function loneGroup(threadId) {
    return { key: `thread:${threadId}`, agent: null, system: '', threads: [{ thread_id: threadId }], latest: null, latestAt: 0 };
  }

  const groupOf = (chat) => chat.lone
    ?? agentGroups().find((group) => group.key === chat.key)
    ?? { key: chat.key, agent: chat.key.split('\n')[0], system: chat.key.split('\n')[1], threads: [], latest: null, latestAt: 0 };
  const chatLabel = (chat) => (chat.lone ? 'Conversation' : label(chat.key));

  const textOf = (message) => (typeof message?.body === 'string' ? message.body.replace(ATTACHMENT_MARKER, '').trim().slice(0, 80) : '');
  const timeOf = (message) => shortTime(message?.created_at || message?.at);
  const fromAgent = (agent, message) => parsePeer(message.from).agent === agent;

  // Online by the hub's live answer when it gives one, else by the recipient
  // list; null when neither says.
  function onlineOf(key) {
    if (state.liveLinks === true) return [...state.liveOnline].some((id) => identityOf(id).key === key);
    const known = state.recipients.filter((entry) => identityOf(entry.id).key === key).map((entry) => entry.online);
    if (known.includes(true)) return true;
    return known.includes(false) ? false : null;
  }

  // Messages from the agent since the last one seen in each thread.
  function unreadIn(group) {
    let total = 0;
    for (const thread of group.threads) {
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

  // Mirrors threadListed in tools/ghub-client-rules.ts.
  function threadListed(age, limit, showArchived) {
    return showArchived >= 1 || age < limit ? 1 : 0;
  }

  // Mirrors needsAnswer in tools/ghub-client-rules.ts.
  function needsAnswer(fromAgent, age, limit, showArchived) {
    return fromAgent >= 1 && threadListed(age, limit, showArchived) === 1 ? 1 : 0;
  }

  // A row whose time is not known is kept.
  const ageOf = (group) => (group.latestAt ? Date.now() - group.latestAt : 0);
  const isListed = (group) => threadListed(ageOf(group), ARCHIVE_MS, Number(state.showArchived)) === 1;

  // What agents raised: rows whose newest message, across all their threads, is
  // theirs. Writing back makes the newest message the owner's.
  const raisedRows = () => agentGroups().filter((group) => !isUser(group.agent) && group.latest
    && needsAnswer(Number(fromAgent(group.agent, group.latest)), ageOf(group), ARCHIVE_MS, Number(state.showArchived)) === 1);

  function renderRaised() {
    const list = $('#raised-list');
    if (!list) return;
    const all = knownIdentities();
    const rows = raisedRows();
    list.replaceChildren(...rows.map((group) => rowButton(group, label(group.key, all), textOf(group.latest), timeOf(group.latest), unreadIn(group), (key) => {
      // This screen's history entry goes, so back does not stop on nothing.
      if (window.history.state?.view === 'needs') window.history.back();
      void openChat(key);
    })));
    setStatus('#raised-status', rows.length ? '' : 'No agent is waiting for an answer.');
  }

  // Pinned rows first, then by newest mail.
  function listedRows() {
    const rows = agentGroups().filter(isListed);
    return [...rows.filter((group) => state.pins.includes(group.key)), ...rows.filter((group) => !state.pins.includes(group.key))];
  }

  function rowButton(group, name, preview, time, unread, pick) {
    const row = listRow(name, preview, time, unread);
    if (onlineOf(group.key) === true) row.querySelector('.avatar').classList.add('online');
    if (state.pins.includes(group.key)) row.classList.add('pinned');
    if (state.chat?.key === group.key) row.setAttribute('aria-current', 'true');
    row.addEventListener('click', () => pick(group.key));
    // A long press renames or pins.
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openActions(group.key);
    });
    return row;
  }

  function renderThreads() {
    const list = $('#threads');
    if (!list) return;
    list.replaceChildren();
    const rows = listedRows();
    const all = knownIdentities();
    for (const group of rows) {
      list.append(rowButton(group, label(group.key, all), textOf(group.latest), timeOf(group.latest), unreadIn(group), (key) => {
        closeSheet();
        void openChat(key);
      }));
    }
    const hidden = agentGroups().length - rows.length;
    if (!rows.length) list.append(element('p', hidden ? 'Nothing new in the last 2 days.' : 'No conversations yet.', 'muted'));
    const note = $('#archived-note');
    if (note) {
      note.hidden = hidden === 0;
      note.textContent = `Show ${hidden} archived`;
    }
    renderRaised();
    renderBadges();
  }

  function renderBadges() {
    const unread = listedRows().filter((group) => group.key !== state.chat?.key).reduce((sum, group) => sum + unreadIn(group), 0);
    const approvals = state.approvals.length;
    const waiting = raisedRows().length + approvals;
    for (const [selector, count] of [['#menu-badge', unread + approvals], ['#needs-count', waiting], ['#tab-count', waiting], ['#rooms-count', state.rooms.reduce((sum, room) => sum + (room.unread || 0), 0)]]) {
      const badge = $(selector);
      if (!badge) continue;
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.hidden = count === 0;
    }
  }

  function setShowArchived(value) {
    state.showArchived = value;
    store('ghub.archived', value);
    const box = $('#show-archived');
    if (box) box.checked = value;
    renderThreads();
  }

  // ---- panels over the screen ------------------------------------------
  // The list, the recipient picker and the row actions. One history entry
  // stands for whichever is open, so the system back button closes it.
  function drawSheet() {
    document.body.dataset.sheet = state.sheet ?? '';
  }

  function openSheet(name) {
    if (state.sheet === null) window.history.pushState({ sheet: true }, '');
    state.sheet = name;
    drawSheet();
  }

  // `keep` leaves the history entry for a screen that is about to take it.
  function closeSheet({ keep = false } = {}) {
    if (state.sheet === null) return;
    state.sheet = null;
    drawSheet();
    if (!keep && window.history.state?.sheet) window.history.back();
  }

  function openDrawer() {
    renderThreads();
    openSheet('drawer');
    void refreshThreads();
    void refreshLive().then(renderThreads);
  }

  // Everyone who can be written to: rows with mail first, then the rest of the
  // recipients. Archived rows are here too.
  function openPicker() {
    const list = $('#picker-list');
    if (!list) return;
    const all = knownIdentities();
    const groups = agentGroups();
    const seen = new Set(groups.map((group) => group.key));
    const rest = state.recipients.map((entry) => identityOf(entry.id))
      .filter((identity) => !isUser(identity.agent) && !seen.has(identity.key) && seen.add(identity.key))
      .map((identity) => ({ ...identity, threads: [], latest: null }))
      .sort((a, b) => label(a.key, all).localeCompare(label(b.key, all)));
    list.replaceChildren(...[...groups, ...rest].map((group) => {
      const online = onlineOf(group.key);
      return rowButton(group, label(group.key, all), online === true ? 'online' : online === false ? 'offline' : '', '', 0, (key) => {
        closeSheet();
        void openChat(key, { carry: true });
      });
    }));
    openSheet('picker');
  }

  function openActions(key) {
    state.actionsFor = key;
    renderActions();
    openSheet('actions');
  }

  function renderActions() {
    const key = state.actionsFor;
    const heading = $('#actions-name');
    if (key === null || !heading) return;
    const lone = key.startsWith('thread:');
    heading.textContent = lone ? 'Conversation' : scrub(label(key));
    for (const selector of ['#action-rename', '#pin-agent']) {
      const button = $(selector);
      if (button) button.hidden = lone;
    }
    const pin = $('#pin-agent');
    if (pin) {
      pin.setAttribute('aria-pressed', String(state.pins.includes(key)));
      pin.textContent = state.pins.includes(key) ? 'Unpin' : 'Pin to top';
    }
    renderMute();
  }

  function renameRow() {
    const key = state.actionsFor;
    if (key === null) return;
    const answer = window.prompt('Name for this conversation (empty for the default)', label(key));
    if (answer === null) return;
    const name = answer.trim().slice(0, 40);
    if (name === '') delete state.names[key];
    else state.names[key] = name;
    store('ghub.names', state.names);
    closeSheet();
    renderNames();
  }

  // Everywhere a row's name shows.
  function renderNames() {
    renderThreads();
    renderRecipients();
    renderHeader();
    renderMessages();
    renderComposer();
    syncPlanets();
  }

  function togglePin(key) {
    state.pins = state.pins.includes(key) ? state.pins.filter((name) => name !== key) : [...state.pins, key];
    store('ghub.pins', state.pins);
    renderThreads();
    renderActions();
  }

  // ---- the conversation on screen --------------------------------------
  // The newest thread of every session first, then the others, newest first,
  // up to the limit.
  function chatThreadIds(chat) {
    const group = groupOf(chat);
    const ids = new Set([
      ...(chat.pinned ? [chat.pinned] : []),
      ...(chat.lone ? [] : sessionsOf(chat.key).map((session) => session.threadId).filter(Boolean)),
      ...group.threads.map((thread) => thread.thread_id),
    ]);
    return [...ids].slice(0, MAX_CHAT_THREADS);
  }

  function chatMessages(chat) {
    const rows = [];
    const ids = chatThreadIds(chat);
    for (const threadId of [...ids].reverse()) {
      for (const message of chat.histories.get(threadId) || []) rows.push({ threadId, message });
    }
    // One thread keeps the hub's order.
    const when = (row) => whenOf(row.message) || 0;
    if (ids.length > 1) rows.sort((a, b) => when(a) - when(b));
    return rows;
  }

  function renderHeader() {
    const view = document.body.dataset.view;
    if (view !== 'thread') return;
    const heading = $('#appbar-title');
    if (heading) heading.textContent = state.chat ? scrub(chatLabel(state.chat)) : 'Chat';
  }

  // Switching conversations empties the screen and the draft at once, so nothing
  // from the last one can be read or sent under the new name while it loads.
  // `carry` keeps the draft: the recipient was changed on purpose.
  function openChat(key, { threadId, lone = null, carry = false } = {}) {
    let chat = state.chat;
    if (!chat || chat.key !== key) {
      chat = { key, lone, pinned: null, histories: new Map(), seen: new Map(), record: null, sending: false, shown: '' };
      state.chat = chat;
      setStatus('#reply-status', '');
      const field = $('#reply-body');
      if (field && !carry) field.value = '';
      const form = $('#reply-form');
      if (form) form.hidden = true;
      const button = $('#reply-send');
      if (button) button.disabled = false;
      const note = $('#history-note');
      if (note) note.hidden = true;
      if (!carry) clearAttachments('reply');
    }
    if (threadId) chat.pinned = threadId;
    if (!lone) {
      state.last = key;
      store('ghub.last', key);
    }
    showView('thread');
    renderMessages();
    renderComposer();
    renderThreads();
    void refreshLive().then(() => { if (state.chat === chat) renderComposer(); });
    return loadChat(chat);
  }

  // The Chat tab: the row used last, else the one with the newest mail.
  function openLastChat() {
    const groups = agentGroups();
    const key = state.chat?.key
      ?? (state.last && (groups.some((group) => group.key === state.last) || sessionsOf(state.last).length) ? state.last : null)
      ?? groups[0]?.key ?? null;
    if (key !== null) return openChat(key);
    showView('thread');
    renderMessages();
    renderComposer();
    return undefined;
  }

  // A poll reads the newest thread and the ones whose latest message changed.
  async function loadChat(chat, { poll = false } = {}) {
    const ids = chatThreadIds(chat);
    const threads = groupOf(chat).threads;
    const latest = (id) => JSON.stringify(threads.find((thread) => thread.thread_id === id)?.latest_message ?? null);
    const wanted = ids.filter((id) => !poll || id === threads[0]?.thread_id || !chat.histories.has(id) || chat.seen.get(id) !== latest(id));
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
    if (loaded === 0 && ids.length > 0) return;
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
    markSeen(groupOf(chat).threads);
  }

  // What the timeline on screen leaves out.
  function renderHistoryNote(chat, wanted, loaded) {
    const note = $('#history-note');
    if (!note) return;
    const parts = [];
    const total = groupOf(chat).threads.length;
    if (total > wanted) parts.push(`Showing ${wanted} of ${total} conversations.`);
    if (state.moreThreads) parts.push('The hub has older conversations that are not listed here.');
    if (loaded < wanted) parts.push(`${wanted - loaded} conversation(s) could not be loaded.`);
    note.textContent = parts.join(' ');
    note.hidden = parts.length === 0;
  }

  // The chip in the input that names who gets the message.
  function renderComposer() {
    const chat = state.chat;
    const chip = $('#recipient-chip');
    if (chip) {
      chip.textContent = chat ? scrub(chatLabel(chat)) : 'Choose who';
      const online = chat !== null && onlineOf(chat.key) === true;
      chip.classList.toggle('online', online);
      chip.setAttribute('aria-label', `To ${chip.textContent}${online ? ', online' : ''}. Change recipient`);
      // Who a thread of unknown origin is with cannot be changed from here.
      chip.disabled = Boolean(chat?.lone);
    }
    // With no conversation the input is there to pick one from.
    const form = $('#reply-form');
    if (form && chat === null) form.hidden = !state.paired;
    const send = $('#reply-send');
    if (send && chat === null) send.disabled = true;
    renderMute();
  }

  // New threads can rename a row or add a session to it.
  function syncChat() {
    if (!state.chat) return;
    renderHeader();
    renderComposer();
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
    const agent = chat ? groupOf(chat).agent : null;
    for (const { message } of chat ? chatMessages(chat) : []) {
      // In a conversation with one agent whatever it did not write is ours.
      const mine = agent !== null && parsePeer(message.from).agent !== agent;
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
      card.append(body, ...attachmentNodes(message.attachments), meta, stage);
      list.append(card);
    }
    const empty = $('#chat-empty');
    if (empty) {
      empty.hidden = list.children.length > 0;
      const name = chat ? chatLabel(chat) : '';
      empty.replaceChildren(...(chat
        ? [avatar(name), element('p', `Write to ${name}`)]
        : [element('p', 'Choose who to write to.')]));
    }
    scrollToEnd(list);
  }


  // ---- approvals (#265) --------------------------------------------------
  const approvalKey = (row) => `${row.repo}#${row.number}`;

  function renderApprovals() {
    renderBadges();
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
      renderBadges();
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

  // Muting is per thread on the shell, so a row's button covers all of its
  // threads. It acts on the row the actions panel is about.
  function muteThreads() {
    const key = state.actionsFor ?? state.chat?.key ?? null;
    if (key === null) return [];
    const group = state.chat?.key === key ? groupOf(state.chat) : agentGroups().find((entry) => entry.key === key);
    return group ? group.threads.map((thread) => thread.thread_id) : [];
  }

  const isMuted = (info, threadId) => Array.isArray(info.muted) && info.muted.includes(threadId);

  function renderMute() {
    const button = $('#mute-thread');
    if (!button) return;
    const info = state.notify;
    const ids = muteThreads();
    button.hidden = !(info && ids.length);
    if (button.hidden) return;
    const muted = ids.every((id) => isMuted(info, id));
    button.textContent = muted ? 'Unmute notifications' : 'Mute notifications';
    button.setAttribute('aria-pressed', String(muted));
  }

  async function toggleMute() {
    const info = state.notify;
    const ids = muteThreads();
    if (!info || !ids.length) return;
    const muted = ids.every((id) => isMuted(info, id));
    for (const id of ids) {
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
    closeSheet();
    if (!known) {
      await openChat(`thread:${threadId}`, { lone: loneGroup(threadId), threadId });
      return;
    }
    await openChat(identityOf(known.peer || known.thread_id).key, { threadId });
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
      renderHeader();
      setStatus('#threads-status', state.threads.length ? `${state.threads.length} thread(s).` : 'No conversations yet.');
    }
  }

  // New messages show up on the screen that is open, without a button.
  async function refreshOpenView() {
    if (!state.paired || document.visibilityState !== 'visible') return;
    const view = document.body.dataset.view;
    const chat = state.chat;
    // Read on every screen: the count of what needs an answer is always shown.
    await refreshThreads();
    if (view === 'rooms') await refreshRooms();
    else if (view === 'needs') await refreshLanes();
    else if (view === 'work') await (state.lane === 'forge' ? refreshForge() : refreshLanes());
    else if (view === 'room' && state.roomId) await openRoom(state.roomId);
    else if (view === 'thread') {
      await refreshLive();
      if (chat && state.chat === chat) await loadChat(chat, { poll: true });
    }
  }

  // ---- the live map ----------------------------------------------------
  // The map is view-only. It draws what the hub reports sent, metadata only,
  // and this device's own mail.
  const planetOf = (id) => {
    const { key, agent } = identityOf(id);
    return isUser(agent) ? window.GhubMap.YOU : key;
  };

  function syncPlanets() {
    if (!worldMap) return;
    const all = knownIdentities();
    worldMap.setAgents(all.map(({ key }) => ({ key, name: label(key, all), online: onlineOf(key) })));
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
      const peer = thread.peer || thread.thread_id;
      const [from, to] = fromAgent(parsePeer(peer).agent, message) ? [peer, state.actor] : [state.actor, peer];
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
      worldMap.traffic(window.GhubMap.YOU, planetOf(id));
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

  // Who the hub says is online, and every id it has named.
  function readRoster(body) {
    state.liveLinks = true;
    const ids = (rows) => rows.filter((id) => typeof id === 'string' && id !== '');
    state.liveOnline = new Set(ids(body.agents.filter((row) => row?.online === true).map((row) => row.id)));
    for (const id of ids(body.agents.map((row) => row?.id))) state.liveIds.add(id);
  }

  // A hub without the route, or that refuses it, is asked again later.
  function noRoute(status) {
    if (status !== 404 && status !== 403) return false;
    state.liveLinks = false;
    state.activityRetryAt = Date.now() + FRESH_MS;
    return true;
  }

  // The live list outside the map: read once, without moving the map's cursor.
  async function refreshLive() {
    if (!state.paired || Date.now() < state.activityRetryAt) return;
    const result = await hub('/api/device/activity');
    if (result.dropped || !state.paired) return;
    if (result.ok && Array.isArray(result.body?.agents)) readRoster(result.body);
    else noRoute(result.status);
  }

  function applyActivity(body, first) {
    readRoster(body);
    state.activityCursor = typeof body.cursor === 'string' ? body.cursor : null;
    const events = body.events.filter((row) => typeof row?.from === 'string' && typeof row.to === 'string');
    for (const id of events.flatMap((row) => [row.from, row.to])) if (id) state.liveIds.add(id);
    syncPlanets();
    for (const event of events) {
      const at = Math.min(Date.parse(event.at) || Date.now(), Date.now());
      worldMap.traffic(planetOf(event.from), planetOf(event.to), {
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
      state.activityFailed = !read && !noRoute(result.status);
      if (read) applyActivity(result.body, first);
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
    closeSheet();
    state.liveLinks = null;
    state.liveOnline = new Set();
    state.liveIds = new Set();
    state.activityCursor = null;
    state.activityRetryAt = 0;
    state.activityFailed = false;
    state.mail = null;
    state.seen = null;
    state.pins = [];
    state.names = {};
    state.last = null;
    state.actionsFor = null;
    for (const key of ['ghub.seen', 'ghub.pins', 'ghub.names', 'ghub.last']) store(key, null);
    worldMap?.clear();
    renderMapNote();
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
    renderBadges();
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
  window.ghubRules = { parsePeer, fanoutTargetAction, activityPollAllowed, sessionBeats, threadListed, needsAnswer };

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
    if (record.request.to) sentTo([record.request.to]);
    return { ok: true, delivery: result.body?.receipt?.outcome };
  }

  // The message goes to the row's online session, else its newest. A retry of
  // the same message to the same session repeats the same request.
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
    const button = $('#reply-send');
    chat.sending = true;
    if (button) button.disabled = true;
    const finish = () => {
      chat.sending = false;
      if (button && state.chat === chat) button.disabled = false;
    };
    setStatus('#reply-status', 'Sending…');
    await refreshLive();
    // A thread of unknown origin is answered by replying to its last message.
    const session = chat.lone
      ? { address: null, threadId: chat.lone.threads[0].thread_id, latest: null }
      : chooseSession(sessionsOf(chat.key));
    if (!session) {
      finish();
      if (state.chat === chat) setStatus('#reply-status', 'No address to send to yet.', 'error');
      return;
    }
    const content = JSON.stringify([body, files.map((file) => file.id)]);
    let record = chat.record;
    const action = fanoutTargetAction(
      Number(record !== null), Number(record?.content === content),
      Number(record?.sent === true), Number(record?.address === session.address),
    );
    if (action === 2) {
      // A reply answers the last message with that session in the thread, so the
      // hub records the reply-to link and keeps one durable thread.
      const history = session.threadId ? chat.histories.get(session.threadId) ?? [] : [];
      const last = session.address === null
        ? history.at(-1)
        : [...history].reverse().find((message) => message.from === session.address || message.to === session.address) ?? session.latest;
      record = {
        content, address: session.address, files, sent: false, payload: null,
        request: {
          commandId: newCommandId('reply'),
          to: session.address || undefined,
          body: body.trim() === '' ? 'Attachment' : body,
          ...(session.threadId ? { threadId: session.threadId } : {}),
          ...(typeof last?.id === 'string' ? { replyTo: last.id } : {}),
        },
      };
      chat.record = record;
    }
    const outcome = await sendRecord(record);
    finish();
    if (!outcome.ok) {
      // These requests can never succeed as recorded; the next try is new.
      if (outcome.reason === 'attachment-expired' || outcome.reason === 'command-id-conflict') chat.record = null;
      if (state.chat === chat) setStatus('#reply-status', `Reply failed: ${outcome.reason}`, 'error');
      return;
    }
    chat.record = null;
    if (state.chat !== chat) return;
    if (bodyField && bodyField.value === body) bodyField.value = '';
    clearAttachments('reply');
    setStatus('#reply-status', stageLabel(outcome.delivery) === 'unavailable' ? 'Not delivered: the recipient is unavailable.' : '');
    await refreshThreads();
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
      closeSheet();
      if (button.dataset.tab === 'chats') void openLastChat();
      else showView(button.dataset.tab);
      void refreshOpenView();
    });
  }
  for (const button of document.querySelectorAll('#drawer [data-view]')) {
    button.addEventListener('click', () => {
      closeSheet({ keep: true });
      showView(button.dataset.view);
      void refreshOpenView();
    });
  }
  const onClick = (selector, run) => {
    const node = $(selector);
    if (node) node.addEventListener('click', run);
  };
  onClick('#nav-menu', openDrawer);
  onClick('#recipient-chip', openPicker);
  onClick('#appbar-title', () => {
    if (document.body.dataset.view === 'thread' && state.chat) openActions(state.chat.key);
  });
  onClick('#action-rename', renameRow);
  onClick('#archived-note', () => setShowArchived(true));
  for (const node of document.querySelectorAll('[data-close-sheet]')) node.addEventListener('click', () => closeSheet());
  const archivedBox = $('#show-archived');
  if (archivedBox) {
    archivedBox.checked = state.showArchived;
    archivedBox.addEventListener('change', () => setShowArchived(archivedBox.checked));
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
    if (state.sheet !== null) {
      state.sheet = null;
      drawSheet();
      return;
    }
    const view = document.body.dataset.view;
    if (PARENT_VIEW[view]) showView(PARENT_VIEW[view], undefined, { history: false });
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
  onClick('#pin-agent', () => { if (state.actionsFor !== null) togglePin(state.actionsFor); });
  // Coming back from a tapped notification opens its conversation.
  document.addEventListener('visibilitychange', () => {
    syncMap();
    if (document.visibilityState === 'visible' && state.paired) {
      void refreshNotify().then(openPendingThread);
    }
  });

  void refreshStatus();
})();
