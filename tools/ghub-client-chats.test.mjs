// The chat screen of the shared client page: one row per identity (a name on a
// system), the list behind the menu, and a message that goes to one session.
// Every id here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { fanoutTargetAction, needsAnswer, sessionBeats, threadListed } from './ghub-client-rules.ts';

const HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const AT = String.fromCharCode(64);
const XSS = '<img id="chats-xss" src=x onerror="window.chatsXss=true">';
const id = (agent, harness, hex, host) => `${agent}-${harness}-${hex}${AT}${host}`;

const CLAUDE_NEW = id('alpha', 'claude', '1111aaaa', 'host-a');
const CODEX = id('alpha', 'codex', '2222bbbb', 'host-b');
const CLAUDE_OLD = id('alpha', 'claude', '3333cccc', 'host-a');
const BETA = id('beta', 'claude-code', '4444dddd', 'host-a');

// Within the last hour, so nothing here is archived.
const START = Date.now() - 60 * 60_000;
const at = (minute) => new Date(START + minute * 60_000).toISOString();

function message(messageId, from, to, body, minute, extra = {}) {
  return { id: messageId, from, to, body, created_at: at(minute), delivery: { stage: 'delivered' }, ...extra };
}

// Threads as the hub lists them: newest first.
function world() {
  const histories = {
    'thr-1': [message('m1', 'owner', CLAUDE_NEW, 'question for claude', 5), message('m2', CLAUDE_NEW, 'owner', `claude answer ${XSS}`, 30)],
    'thr-2': [message('m3', CODEX, 'owner', 'codex note', 20)],
    'thr-3': [message('m4', CLAUDE_OLD, 'owner', 'old registration', 2)],
    'thr-4': [message('m5', BETA, 'owner', 'beta here', 1)],
  };
  const threads = [['thr-1', CLAUDE_NEW], ['thr-2', CODEX], ['thr-3', CLAUDE_OLD], ['thr-4', BETA]]
    .map(([threadId, peer]) => ({ thread_id: threadId, peer, latest_message: histories[threadId].at(-1) }));
  return { threads, histories };
}

const replyJson = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value, headers: { get: () => 'application/json' } });

async function waitFor(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

// The page with a fake hub. `send(payload, n)` answers the nth message POST.
function openPage({ threads, histories, send = null, notify = null, pending = null, next = null, storage = {}, recipients = [], live = null }) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole });
  const log = { posted: [], reads: [], uploads: [], mutes: [] };
  let pendingThread = pending;
  const muted = new Set();
  dom.window.fetch = async (url, options = {}) => {
    const { pathname, searchParams } = new URL(String(url), 'http://127.0.0.1:47830/');
    if (pathname === '/api/client/status') return replyJson({ source: 'available', paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (pathname === '/api/client/notify' && notify) {
      if (options.method === 'POST') {
        const { mute } = JSON.parse(options.body);
        log.mutes.push(mute);
        if (mute.muted) muted.add(mute.thread_id);
        else muted.delete(mute.thread_id);
      }
      return replyJson({ source: 'available', enabled: true, state: 'connected', muted: [...muted] });
    }
    if (pathname === '/api/client/pending-thread') {
      const threadId = pendingThread;
      pendingThread = null;
      return replyJson({ thread_id: threadId });
    }
    if (pathname === '/api/hub/api/mail/recipients') return replyJson({ recipients });
    if (pathname === '/api/hub/api/device/activity' && live) return replyJson({ cursor: '1.0', agents: live().map((agent) => ({ id: agent, online: true })), events: [] });
    if (pathname === '/api/hub/api/mail/threads') return replyJson({ actor: 'owner', threads, next });
    if (pathname.startsWith('/api/hub/api/mail/threads/')) {
      const threadId = decodeURIComponent(pathname.split('/').pop());
      // The newest end of a thread, not the hub's default of the oldest page.
      assert.equal(searchParams.get('latest'), '1');
      assert.equal(searchParams.get('limit'), '100');
      log.reads.push(threadId);
      return replyJson({ messages: histories[threadId] ?? [] });
    }
    if (pathname === '/api/hub/api/mail/attachments' && options.method === 'POST') {
      log.uploads.push(searchParams.get('name'));
      const attachmentId = String(log.uploads.length).padStart(32, '0');
      return replyJson({ attachment: { id: attachmentId, name: searchParams.get('name') } }, 201);
    }
    if (pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      log.posted.push(payload);
      return send ? send(payload, log.posted.length) : replyJson({ receipt: { outcome: { stage: 'accepted' } } });
    }
    return replyJson({}, 404);
  };
  for (const [key, value] of Object.entries(storage)) dom.window.localStorage.setItem(key, JSON.stringify(value));
  dom.window.eval(SCRIPT);
  const doc = dom.window.document;
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const texts = (selector) => all(selector).map((node) => node.textContent);
  const page = {
    dom, doc, errors, log, all, texts,
    rows: () => all('#threads .thread'),
    bubbles: () => texts('#messages .message p'),
    row: (name) => page.rows().find((row) => row.querySelector('.thread-peer').textContent === name),
    names: () => texts('#threads .thread-peer'),
    chip: () => doc.getElementById('recipient-chip').textContent,
    title: () => doc.getElementById('appbar-title').textContent,
    sheet: () => doc.body.dataset.sheet ?? '',
    press: (node) => node.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    tab: () => doc.querySelector('#tabs [data-tab="chats"]').click(),
    // The menu, then the row.
    async open(name) {
      await waitFor(() => page.row(name) !== undefined, `row ${name}`);
      page.row(name).click();
      await waitFor(() => doc.getElementById('reply-form').hidden === false, 'conversation loaded');
    },
    send(text) {
      if (text !== undefined) doc.getElementById('reply-body').value = text;
      doc.getElementById('reply-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    },
    attach(name) {
      const input = doc.getElementById('reply-file');
      const file = new dom.window.File(['hello'], name, { type: 'text/plain' });
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    },
    idle: () => waitFor(() => doc.getElementById('reply-send').disabled === false, 'send finished'),
  };
  return page;
}

async function withPage(options, run) {
  const page = openPage(options);
  try {
    await run(page);
    assert.deepEqual(page.errors, []);
  } finally {
    page.dom.window.close();
  }
}

const refusal = () => replyJson({ reason: 'mesh-unavailable' }, 503);

test('CHATS-1: a Mesh id, with or without its suffix, names an agent and a system', () => withPage(world(), async ({ dom }) => {
  const parse = (peer) => ({ ...dom.window.ghubRules.parsePeer(peer) });
  assert.deepEqual(parse(CLAUDE_NEW), { agent: 'alpha', harness: 'claude', host: 'host-a', system: 'claude' });
  assert.deepEqual(parse(BETA), { agent: 'beta', harness: 'claude-code', host: 'host-a', system: 'claude' });
  assert.deepEqual(parse(`alpha${AT}claude`), { agent: 'alpha', harness: 'claude', host: '', system: 'claude' });
  assert.deepEqual(parse(`two-part${AT}anima`), { agent: 'two-part', harness: 'anima', host: '', system: 'anima' });
  assert.equal(parse(id('two-part', 'codex', '5555eeee', 'host-a')).agent, 'two-part');
  assert.equal(parse(id('two-part', 'oh-my-pi', '5555eeee', 'host-a')).agent, 'two-part');
  assert.equal(parse(id('two-part', 'oh-my-pi', '5555eeee', 'host-a')).system, 'pi');
  for (const other of ['gamma', `gamma${AT}host-a`, `gamma-claude-123${AT}host-a`, 'gamma-claude-1111aaaa', '']) {
    assert.deepEqual(parse(other), { agent: other, harness: '', host: '', system: '' }, other);
  }
}));

test('CHATS-2: the page retry, session and archive rules are the proven rules', () => withPage(world(), async ({ dom }) => {
  const rules = dom.window.ghubRules;
  for (let bits = 0; bits < 16; bits += 1) {
    const input = [(bits >> 3) & 1, (bits >> 2) & 1, (bits >> 1) & 1, bits & 1];
    assert.equal(rules.fanoutTargetAction(...input), fanoutTargetAction(...input), input.join(','));
    if (bits < 8) assert.equal(rules.sessionBeats(...input.slice(1)), sessionBeats(...input.slice(1)), input.join(','));
  }
  for (const input of [[0, 10, 0], [9, 10, 0], [10, 10, 0], [11, 10, 0], [11, 10, 1]]) {
    assert.equal(rules.threadListed(...input), threadListed(...input), input.join(','));
    for (const fromAgent of [0, 1]) assert.equal(rules.needsAnswer(fromAgent, ...input), needsAnswer(fromAgent, ...input), [fromAgent, ...input].join(','));
  }
}));

test('CHATS-3: one row per name and system, and the system is named only when it tells two apart', () => {
  const { threads, histories } = world();
  // A static endpoint of the same identity, and a plain recipient listed with its harness.
  histories['thr-5'] = [message('m9', `beta${AT}claude`, 'owner', 'beta again', 0)];
  threads.push({ thread_id: 'thr-5', peer: `beta${AT}claude`, latest_message: histories['thr-5'][0] });
  const recipients = [{ id: 'beta', name: 'beta', harness: 'claude-code' }, { id: `alpha${AT}anima`, name: `alpha${AT}anima` }];
  return withPage({ threads, histories, recipients }, async (page) => {
    await waitFor(() => page.rows().length === 3, 'three rows');
    await waitFor(() => page.names()[0] === 'Alpha · Claude', 'labels');
    assert.deepEqual(page.names(), ['Alpha · Claude', 'Alpha · Codex', 'Beta']);
    const [claude, codex, beta] = page.rows();
    assert.equal(claude.querySelector('small').textContent, `claude answer ${XSS}`);
    assert.equal(codex.querySelector('small').textContent, 'codex note');
    assert.equal(beta.querySelector('small').textContent, 'beta here');
    assert.equal(claude.querySelector('.avatar').textContent, 'AC');
    assert.equal(page.doc.querySelector('#chats-xss'), null);
    assert.equal(page.doc.querySelector('[aria-expanded]'), null, 'rows are flat');
    await page.open('Beta');
    await waitFor(() => page.bubbles().length === 2, 'both endpoints of beta');
    assert.deepEqual(page.bubbles(), ['beta again', 'beta here']);
  });
});

test('CHATS-4: a row opens one timeline of all its sessions, named in the title and the chip', () => withPage(world(), async (page) => {
  await page.open('Alpha · Claude');
  assert.equal(page.doc.body.dataset.view, 'thread');
  assert.equal(page.sheet(), '');
  assert.equal(page.title(), 'Alpha · Claude');
  assert.equal(page.chip(), 'Alpha · Claude');
  assert.deepEqual([...page.log.reads].sort(), ['thr-1', 'thr-3']);
  assert.deepEqual(page.bubbles(), ['old registration', 'question for claude', `claude answer ${XSS}`]);
  assert.deepEqual(page.all('#messages .message').map((node) => node.classList.contains('out')), [false, true, false]);
  assert.equal(page.doc.querySelector('#chats-xss'), null);
  assert.equal(page.doc.getElementById('history-note').hidden, true);
  assert.equal(page.doc.getElementById('chat-empty').hidden, true);
}));

test('CHATS-5: without a live list a message goes to the newest session of the row', () => withPage(world(), async (page) => {
  await page.open('Alpha · Claude');
  page.send('hello');
  await waitFor(() => page.log.posted.length === 1, 'one post');
  await page.idle();
  const [sent] = page.log.posted;
  assert.deepEqual([sent.to, sent.threadId, sent.replyTo, sent.body], [CLAUDE_NEW, 'thr-1', 'm2', 'hello']);
  await waitFor(() => page.doc.getElementById('reply-body').value === '', 'draft cleared');
  assert.equal(page.log.posted.length, 1);
}));

test('CHATS-6: a message goes to the online session when there is one', () => withPage(
  { ...world(), live: () => [CLAUDE_OLD] },
  async (page) => {
    await page.open('Alpha · Claude');
    await waitFor(() => page.doc.getElementById('recipient-chip').classList.contains('online'), 'online');
    page.send('to the live one');
    await waitFor(() => page.log.posted.length === 1, 'one post');
    const [sent] = page.log.posted;
    assert.deepEqual([sent.to, sent.threadId, sent.replyTo], [CLAUDE_OLD, 'thr-3', 'm4']);
  },
));

test('CHATS-7: an online address the hub lists but has no thread with starts a new one', () => {
  const fresh = id('alpha', 'claude', '7777abab', 'host-b');
  return withPage({ ...world(), recipients: [{ id: fresh, name: fresh, online: true }] }, async (page) => {
    await page.open('Alpha · Claude');
    page.send('hello');
    await waitFor(() => page.log.posted.length === 1, 'one post');
    const [sent] = page.log.posted;
    assert.equal(sent.to, fresh);
    assert.equal('threadId' in sent || 'replyTo' in sent, false);
  });
});

test('CHATS-8: a retry repeats the same request; an edit or a moved session makes a new one', () => {
  let online = [];
  let refuse = true;
  return withPage({ ...world(), live: () => online, send: () => (refuse ? refusal() : replyJson({})) }, async (page) => {
    await page.open('Alpha · Claude');
    const attempt = async (count, text) => {
      page.send(text);
      await waitFor(() => page.log.posted.length === count, `post ${count}`);
      await page.idle();
    };
    await attempt(1, 'first');
    assert.equal(page.doc.getElementById('reply-status').textContent, 'Reply failed: mesh-unavailable');
    assert.equal(page.doc.getElementById('reply-body').value, 'first', 'the draft stays');
    await attempt(2);
    assert.deepEqual(page.log.posted[1], page.log.posted[0]);
    await attempt(3, 'second');
    assert.notEqual(page.log.posted[2].commandId, page.log.posted[0].commandId);
    online = [CLAUDE_OLD];
    refuse = false;
    await attempt(4);
    assert.equal(page.log.posted[3].to, CLAUDE_OLD);
    assert.notEqual(page.log.posted[3].commandId, page.log.posted[2].commandId);
    await waitFor(() => page.doc.getElementById('reply-body').value === '', 'draft cleared');
  });
});

test('CHATS-9: a retry reuses the uploaded file', () => withPage(
  { ...world(), send: (payload, n) => (n === 1 ? refusal() : replyJson({})) },
  async (page) => {
    await page.open('Alpha · Claude');
    page.attach('notes.txt');
    await waitFor(() => page.log.uploads.length === 1 && page.doc.getElementById('reply-files').textContent !== '', 'attached');
    page.send('with a file');
    await waitFor(() => page.log.posted.length === 1, 'post');
    await page.idle();
    page.send();
    await waitFor(() => page.log.posted.length === 2, 'retry');
    assert.deepEqual(page.log.posted[1], page.log.posted[0]);
    assert.equal(page.log.uploads.length, 1);
    await waitFor(() => page.doc.getElementById('reply-files').textContent === '', 'files cleared');
  },
));

test('CHATS-10: at most the 10 newest threads are read, every session included, and the rest are announced', () => {
  const threads = [];
  const histories = {};
  for (let n = 0; n < 12; n += 1) {
    const peer = n === 11 ? CLAUDE_OLD : CLAUDE_NEW;
    histories[`thr-${n}`] = [message(`m${n}`, peer, 'owner', `note ${n}`, 50 - n)];
    threads.push({ thread_id: `thr-${n}`, peer, latest_message: histories[`thr-${n}`][0] });
  }
  return withPage({ threads, histories }, async (page) => {
    await page.open('Alpha');
    assert.equal(page.log.reads.length, 10);
    assert.ok(page.log.reads.includes('thr-11'), 'the only thread of one session is the oldest, and is still read');
    assert.equal(page.doc.getElementById('history-note').hidden, false);
    assert.equal(page.doc.getElementById('history-note').textContent, 'Showing 10 of 12 conversations.');
  });
});

test('CHATS-11: a tapped notification opens the row it came from', () => withPage(
  { ...world(), notify: true, pending: 'thr-2' },
  async (page) => {
    await waitFor(() => page.bubbles().length === 1, 'conversation opened');
    assert.equal(page.doc.body.dataset.view, 'thread');
    assert.equal(page.title(), 'Alpha · Codex');
    assert.deepEqual(page.bubbles(), ['codex note']);
  },
));

test('CHATS-12: mute covers every thread of the row', () => withPage(
  { ...world(), notify: true },
  async (page) => {
    await page.open('Alpha · Claude');
    page.doc.getElementById('appbar-title').click();
    assert.equal(page.sheet(), 'actions');
    const mute = page.doc.getElementById('mute-thread');
    assert.equal(mute.hidden, false);
    mute.click();
    await waitFor(() => mute.textContent === 'Unmute notifications', 'muted');
    assert.deepEqual(page.log.mutes, [{ thread_id: 'thr-1', muted: true }, { thread_id: 'thr-3', muted: true }]);
    mute.click();
    await waitFor(() => mute.textContent === 'Mute notifications', 'unmuted');
    assert.equal(page.log.mutes.length, 4);
  },
));

test('CHATS-13: another row starts with an empty draft; changing the recipient keeps it', () => withPage(world(), async (page) => {
  await page.open('Alpha · Claude');
  page.doc.getElementById('reply-body').value = 'for alpha only';
  await page.open('Beta');
  await waitFor(() => page.bubbles()[0] === 'beta here', 'beta history');
  assert.equal(page.doc.getElementById('reply-body').value, '');

  page.doc.getElementById('reply-body').value = 'meant for codex';
  page.doc.getElementById('recipient-chip').click();
  assert.equal(page.sheet(), 'picker');
  page.all('#picker-list .thread').find((row) => row.querySelector('.thread-peer').textContent === 'Alpha · Codex').click();
  assert.equal(page.sheet(), '');
  assert.equal(page.chip(), 'Alpha · Codex');
  assert.equal(page.doc.getElementById('reply-body').value, 'meant for codex');
}));

test('CHATS-14: the Chat tab opens the row used last, and on the first run the newest', async () => {
  await withPage(world(), async (page) => {
    await waitFor(() => page.rows().length === 3, 'list');
    page.tab();
    assert.equal(page.doc.body.dataset.view, 'thread');
    assert.equal(page.title(), 'Alpha · Claude');
    await page.open('Beta');
    assert.equal(JSON.parse(page.dom.window.localStorage.getItem('ghub.last')), 'beta\nclaude');
  });
  await withPage({ ...world(), storage: { 'ghub.last': 'beta\nclaude' } }, async (page) => {
    await waitFor(() => page.rows().length === 3, 'list');
    page.tab();
    await waitFor(() => page.bubbles()[0] === 'beta here', 'the row used last');
  });
  await withPage({ threads: [], histories: {} }, async (page) => {
    await waitFor(() => page.doc.querySelector('#threads p') !== null, 'empty list');
    page.tab();
    assert.equal(page.doc.body.dataset.view, 'thread');
    assert.equal(page.chip(), 'Choose who');
    assert.equal(page.doc.getElementById('chat-empty').hidden, false);
    assert.equal(page.doc.getElementById('reply-send').disabled, true);
  });
});

function withOldThread() {
  const { threads, histories } = world();
  const old = new Date(Date.now() - 2 * 24 * 60 * 60_000 - 60_000).toISOString();
  histories['thr-4'] = [{ ...histories['thr-4'][0], created_at: old }];
  threads[3] = { ...threads[3], latest_message: histories['thr-4'][0] };
  return { threads, histories };
}

test('CHATS-15: a row with nothing new for 2 days is hidden until archived rows are shown', async () => {
  await withPage(withOldThread(), async (page) => {
    await waitFor(() => page.rows().length === 2, 'recent rows');
    assert.deepEqual(page.names(), ['Alpha · Claude', 'Alpha · Codex']);
    const note = page.doc.getElementById('archived-note');
    assert.deepEqual([note.hidden, note.textContent], [false, 'Show 1 archived']);
    note.click();
    assert.deepEqual(page.names(), ['Alpha · Claude', 'Alpha · Codex', 'Beta']);
    assert.equal(note.hidden, true);
    assert.equal(page.doc.getElementById('show-archived').checked, true);
    assert.equal(page.dom.window.localStorage.getItem('ghub.archived'), 'true');
  });
  await withPage({ ...withOldThread(), storage: { 'ghub.archived': true } }, async (page) => {
    await waitFor(() => page.rows().length === 3, 'shown as stored');
    const box = page.doc.getElementById('show-archived');
    assert.equal(box.checked, true);
    box.checked = false;
    box.dispatchEvent(new page.dom.window.Event('change', { bubbles: true }));
    assert.equal(page.rows().length, 2);
  });
});

test('CHATS-16: a row can be renamed and pinned on this device', () => withPage(world(), async (page) => {
  await waitFor(() => page.rows().length === 3, 'list');
  let answer = '  Night shift  ';
  page.dom.window.prompt = () => answer;
  page.press(page.row('Beta'));
  assert.equal(page.sheet(), 'actions');
  assert.equal(page.doc.getElementById('actions-name').textContent, 'Beta');
  page.doc.getElementById('pin-agent').click();
  page.doc.getElementById('action-rename').click();
  assert.deepEqual(page.names(), ['Night shift', 'Alpha · Claude', 'Alpha · Codex']);
  assert.deepEqual(JSON.parse(page.dom.window.localStorage.getItem('ghub.names')), { 'beta\nclaude': 'Night shift' });
  assert.deepEqual(JSON.parse(page.dom.window.localStorage.getItem('ghub.pins')), ['beta\nclaude']);

  await page.open('Night shift');
  assert.equal(page.title(), 'Night shift');
  assert.equal(page.chip(), 'Night shift');

  answer = '';
  page.doc.getElementById('appbar-title').click();
  page.doc.getElementById('action-rename').click();
  assert.equal(page.title(), 'Beta');
}));

test('CHATS-17: unread counts show in the list and on the menu until the row is opened', () => {
  const { threads, histories } = world();
  const seen = Object.fromEntries(threads.map((thread) => [thread.thread_id, { id: thread.latest_message.id, count: 1 }]));
  seen['thr-4'] = { id: 'earlier', count: 0 };
  threads[3].message_count = 3;
  return withPage({ threads, histories, storage: { 'ghub.seen': seen } }, async (page) => {
    await waitFor(() => page.rows().length === 3, 'list');
    assert.equal(page.row('Beta').querySelector('.unread').textContent, '3');
    assert.equal(page.row('Alpha · Codex').querySelector('.unread'), null);
    const badge = page.doc.getElementById('menu-badge');
    assert.deepEqual([badge.hidden, badge.textContent], [false, '3']);
    await page.open('Beta');
    await waitFor(() => page.row('Beta').querySelector('.unread') === null, 'read');
    assert.equal(badge.hidden, true);
  });
});

test('CHATS-18: the recipient picker also offers listed recipients with no conversation, and back closes it', () => withPage(
  { ...world(), recipients: [{ id: id('gamma', 'openclaw', '8888cdcd', 'host-a'), name: 'gamma' }] },
  async (page) => {
    await page.open('Beta');
    assert.equal(page.row('Gamma'), undefined, 'the list holds conversations only');
    page.doc.getElementById('recipient-chip').click();
    const names = page.texts('#picker-list .thread-peer');
    assert.deepEqual(names, ['Alpha · Claude', 'Alpha · Codex', 'Beta', 'Gamma']);
    page.dom.window.history.back();
    await waitFor(() => page.sheet() === '', 'closed');
    assert.equal(page.doc.body.dataset.view, 'thread');
    page.doc.getElementById('recipient-chip').click();
    page.all('#picker-list .thread').at(-1).click();
    await waitFor(() => page.doc.getElementById('reply-form').hidden === false, 'new conversation');
    assert.equal(page.chip(), 'Gamma');
    assert.equal(page.doc.getElementById('chat-empty').textContent, 'GWrite to Gamma');
  },
));

// The fake hub records what the owner sends, as the newest message of its thread.
function answering() {
  const { threads, histories } = world();
  const send = (payload) => {
    const sent = message(`sent-${payload.commandId}`, 'owner', payload.to, payload.body, 59);
    histories[payload.threadId].push(sent);
    const index = threads.findIndex((thread) => thread.thread_id === payload.threadId);
    threads.unshift({ ...threads.splice(index, 1)[0], latest_message: sent });
    return replyJson({});
  };
  return { threads, histories, send };
}

const raised = (page) => page.texts('#raised-list .thread-peer');
const counts = (page) => ['tab-count', 'needs-count'].map((name) => {
  const badge = page.doc.getElementById(name);
  return badge.hidden ? '' : badge.textContent;
});
const openNeeds = (page) => {
  page.doc.getElementById('nav-menu').click();
  page.doc.querySelector('#drawer [data-view="needs"]').click();
};

test('CHATS-19: Needs you lists what agents raised, one row per identity, until it is answered', () => withPage(answering(), async (page) => {
  await waitFor(() => raised(page).length === 3, 'raised rows');
  assert.deepEqual(raised(page), ['Alpha · Claude', 'Alpha · Codex', 'Beta']);
  assert.deepEqual(page.texts('#raised-list small'), [`claude answer ${XSS}`, 'codex note', 'beta here']);
  assert.equal(page.doc.querySelector('#chats-xss'), null);
  assert.deepEqual(counts(page), ['3', '3']);

  page.tab();
  openNeeds(page);
  assert.equal(page.doc.body.dataset.view, 'needs');
  page.all('#raised-list .thread')[0].click();
  await waitFor(() => page.doc.getElementById('reply-form').hidden === false, 'conversation');
  assert.equal(page.doc.body.dataset.view, 'thread');
  assert.equal(page.title(), 'Alpha · Claude');
  await waitFor(() => page.dom.window.history.state?.view !== 'needs', 'no dead entry behind the conversation');
  assert.deepEqual(counts(page), ['3', '3'], 'reading is not answering');

  // The older session of the same identity still ends with its own message.
  page.send('go ahead');
  await waitFor(() => raised(page).length === 2, 'answered');
  assert.deepEqual(raised(page), ['Alpha · Codex', 'Beta']);
  assert.deepEqual(counts(page), ['2', '2']);
}));

test('CHATS-20: a raise that is archived stays out of Needs you until archived rows are shown', () => withPage(withOldThread(), async (page) => {
  await waitFor(() => raised(page).length === 2, 'recent raises');
  assert.deepEqual(raised(page), ['Alpha · Claude', 'Alpha · Codex']);
  assert.deepEqual(counts(page), ['2', '2']);
  page.doc.getElementById('archived-note').click();
  assert.deepEqual(raised(page), ['Alpha · Claude', 'Alpha · Codex', 'Beta']);
  assert.deepEqual(counts(page), ['3', '3']);
}));

test('CHATS-21: with nothing raised Needs you says so and shows no count', () => {
  const histories = { 'thr-1': [message('m1', 'owner', BETA, 'ping', 5)] };
  const threads = [{ thread_id: 'thr-1', peer: BETA, latest_message: histories['thr-1'][0] }];
  return withPage({ threads, histories }, async (page) => {
    await waitFor(() => page.rows().length === 1, 'list');
    assert.deepEqual(raised(page), []);
    assert.equal(page.doc.getElementById('raised-status').textContent, 'No agent is waiting for an answer.');
    assert.deepEqual(counts(page), ['', '']);
  });
});

test('CHATS-22: under a message stands only its plain state, never a transport name', () => {
  const cases = [['accepted', 'queued', 'sent'], ['delivered', 'delivered', 'delivered'], ['answered', 'replied', 'delivered'], ['unavailable', 'failed', 'failed'], ['unavailable', 'unknown', 'unknown']];
  const sent = cases.map(([stage, status], i) => message(`m${i}`, 'owner', BETA, `note ${i}`, i, { delivery: { stage, state: status, provenance: 'mesh-conversation' } }));
  const world1 = { threads: [{ thread_id: 'thr-1', peer: BETA, latest_message: sent.at(-1) }], histories: { 'thr-1': sent } };
  return withPage(world1, async (page) => {
    await page.open('Beta');
    await waitFor(() => page.bubbles().length === cases.length, 'history');
    assert.deepEqual(page.texts('#messages .message.out .note'), cases.map(([, , shown]) => shown));  });
});
