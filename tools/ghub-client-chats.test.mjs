// One chat row per agent in the shared client page: threads of the same agent
// are merged, and a message can go to all of its sessions or to one of them.
// Every id here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { fanoutTargetAction } from './ghub-client-rules.ts';

const HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const AT = String.fromCharCode(64);
const XSS = '<img id="chats-xss" src=x onerror="window.chatsXss=true">';
const id = (agent, harness, hex, host) => `${agent}-${harness}-${hex}${AT}${host}`;

const CLAUDE_NEW = id('alpha', 'claude', '1111aaaa', 'host-a');
const CODEX = id('alpha', 'codex', '2222bbbb', 'host-b');
const CLAUDE_OLD = id('alpha', 'claude', '3333cccc', 'host-a');
const BETA = id('beta', 'claude-code', '4444dddd', 'host-a');

const at = (minute) => `2026-12-10T10:${String(minute).padStart(2, '0')}:00.000Z`;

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
function openPage({ threads, histories, send = null, notify = null, pending = null, next = null, storage = {} }) {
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
    if (pathname === '/api/hub/api/mail/recipients') return replyJson({ recipients: [] });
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
    chips: () => all('#agent-chips button'),
    chip: (label) => all('#agent-chips button').find((node) => node.textContent === label),
    row: (name) => page.rows().find((row) => row.querySelector('.thread-peer').textContent === name),
    sessions: () => texts('#threads .session .session-name'),
    session: (label) => all('#threads .session').find((row) => row.querySelector('.session-name').textContent === label),
    // One tap for an agent with one instance; otherwise open the row, then "All sessions".
    async open(name) {
      await waitFor(() => page.rows().length > 0, 'list');
      if (!page.row(name)) page.row('Other agents').click();
      const row = page.row(name);
      if (row.hasAttribute('aria-expanded')) {
        if (row.getAttribute('aria-expanded') !== 'true') row.click();
        page.session('All sessions').click();
      } else row.click();
      await waitFor(() => doc.getElementById('reply-form').hidden === false, 'conversation loaded');
    },
    back: async () => {
      doc.getElementById('nav-back').click();
      await waitFor(() => doc.body.dataset.view === 'chats', 'back to the list');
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

test('CHATS-1: a thread peer maps to an agent and an instance', () => withPage(world(), async ({ dom }) => {
  const parse = (peer) => ({ ...dom.window.ghubRules.parsePeer(peer) });
  assert.deepEqual(parse(CLAUDE_NEW), { agent: 'alpha', harness: 'claude', host: 'host-a', instance: `claude${AT}host-a` });
  assert.deepEqual(parse(BETA), { agent: 'beta', harness: 'claude-code', host: 'host-a', instance: `claude-code${AT}host-a` });
  assert.equal(parse(id('two-part', 'codex', '5555eeee', 'host-a')).agent, 'two-part');
  assert.equal(parse(id('two-part', 'claude-code', '5555eeee', 'host-a')).harness, 'claude-code');
  // The same harness and host is the same instance, whatever the registration.
  assert.equal(parse(CLAUDE_OLD).instance, parse(CLAUDE_NEW).instance);
  for (const other of ['gamma', `gamma${AT}host-a`, `gamma-claude-123${AT}host-a`, 'gamma-claude-1111aaaa', '']) {
    assert.deepEqual(parse(other), { agent: other, harness: '', host: '', instance: `${AT}` }, other);
  }
}));

test('CHATS-2: the page retry rule is the proven rule', () => withPage(world(), async ({ dom }) => {
  for (let bits = 0; bits < 16; bits += 1) {
    const input = [(bits >> 3) & 1, (bits >> 2) & 1, (bits >> 1) & 1, bits & 1];
    assert.equal(dom.window.ghubRules.fanoutTargetAction(...input), fanoutTargetAction(...input), input.join(','));
  }
}));

test('CHATS-3: the list has one compact row per agent, opening into its sessions', () => withPage(world(), async (page) => {
  await waitFor(() => page.rows().length === 2, 'two agents');
  assert.deepEqual(page.texts('#threads .thread-peer'), ['Alpha', 'Beta']);
  const [alpha, beta] = page.rows();
  assert.equal(alpha.getAttribute('aria-expanded'), 'false');
  assert.equal(beta.hasAttribute('aria-expanded'), false);
  assert.equal(alpha.querySelector('small').textContent, `claude: claude answer ${XSS}`);
  assert.equal(beta.querySelector('small').textContent, 'beta here');
  assert.equal(alpha.querySelector('.avatar').textContent, 'A');
  assert.equal(page.doc.querySelector('#chats-xss'), null);

  alpha.click();
  assert.deepEqual(page.sessions(), ['All sessions', 'claude', 'codex']);
  assert.equal(page.doc.body.dataset.view, 'map', 'opening the accordion opens no chat');
  page.row('Alpha').click();
  assert.deepEqual(page.sessions(), []);

  page.row('Alpha').click();
  page.session('codex').click();
  await waitFor(() => page.bubbles().length === 1, 'the codex session');
  assert.equal(page.chip('codex').getAttribute('aria-pressed'), 'true');

  page.row('Beta').click();
  await waitFor(() => page.bubbles()[0] === 'beta here', 'one instance opens directly');
}));

test('CHATS-4: a row opens one timeline of every session, filtered by chip', () => withPage(world(), async (page) => {
  await page.open('Alpha');
  assert.equal(page.doc.getElementById('appbar-title').textContent, 'Alpha');
  assert.deepEqual([...page.log.reads].sort(), ['thr-1', 'thr-2', 'thr-3']);
  assert.deepEqual(page.bubbles(), ['old registration', 'question for claude', 'codex note', `claude answer ${XSS}`]);
  assert.deepEqual(page.all('#messages .message').map((node) => node.classList.contains('out')), [false, true, false, false]);
  assert.deepEqual(page.texts('#messages .message.in .sender'), ['claude', 'codex', 'claude']);
  assert.deepEqual(page.texts('#messages .message.out .sender'), ['to claude']);
  assert.equal(page.doc.querySelector('#chats-xss'), null);
  assert.deepEqual(page.chips().map((node) => node.textContent), ['All', 'claude', 'codex']);
  assert.equal(page.chip('All').getAttribute('aria-pressed'), 'true');
  assert.equal(page.doc.getElementById('history-note').hidden, true);

  page.chip('codex').click();
  assert.deepEqual(page.bubbles(), ['codex note']);
  assert.equal(page.chip('codex').getAttribute('aria-pressed'), 'true');
  page.chip('claude').click();
  assert.deepEqual(page.bubbles(), ['old registration', 'question for claude', `claude answer ${XSS}`]);
  page.chip('All').click();
  assert.equal(page.bubbles().length, 4);

  await page.back();
}));

test('CHATS-5: the recipients are shown, and a bubble or a chip narrows them', () => withPage(world(), async (page) => {
  await page.open('Alpha');
  const target = page.doc.getElementById('reply-target');
  const recipients = () => page.doc.getElementById('reply-recipients').textContent;
  assert.equal(target.options[target.selectedIndex].textContent, 'all 2 sessions');
  assert.equal(recipients(), 'Recipients: claude, codex');

  page.chip('codex').click();
  assert.equal(target.options[target.selectedIndex].textContent, 'codex');
  assert.equal(recipients(), 'Recipients: codex');

  page.chip('All').click();
  page.all('#messages .message.in')[0].click();
  assert.equal(recipients(), 'Recipients: claude');
  assert.equal(page.chip('All').getAttribute('aria-pressed'), 'true', 'tapping targets; it does not filter');

  target.value = '';
  target.dispatchEvent(new page.dom.window.Event('change', { bubbles: true }));
  assert.equal(recipients(), 'Recipients: claude, codex');
}));

test('CHATS-6: sending to all posts once per instance, on its newest thread', () => withPage(world(), async (page) => {
  await page.open('Alpha');
  page.send('hello all');
  await waitFor(() => page.log.posted.length === 2, 'two posts');
  await waitFor(() => page.doc.getElementById('reply-body').value === '', 'draft cleared');
  const [first, second] = page.log.posted;
  assert.deepEqual([first.to, first.threadId, first.replyTo, first.body], [CLAUDE_NEW, 'thr-1', 'm2', 'hello all']);
  assert.deepEqual([second.to, second.threadId, second.replyTo, second.body], [CODEX, 'thr-2', 'm3', 'hello all']);
  assert.notEqual(first.commandId, second.commandId);
  assert.deepEqual(page.texts('#reply-results li'), ['claude: accepted — not delivered', 'codex: accepted — not delivered']);
  assert.equal(page.doc.getElementById('reply-status').textContent, 'Reply sent.');
}));

test('CHATS-7: a failed target is reported, and a retry sends only to it with the same command', () => withPage(
  { ...world(), send: (payload, n) => (n === 2 || n === 3 ? refusal() : replyJson({})) },
  async (page) => {
    await page.open('Alpha');
    page.send('hello all');
    await waitFor(() => page.log.posted.length === 2, 'two posts');
    await page.idle();
    assert.deepEqual(page.texts('#reply-results li'), ['claude: accepted — not delivered', 'codex: failed (mesh-unavailable)']);
    assert.match(page.doc.getElementById('reply-status').textContent, /Sent to 1 of 2/);
    assert.equal(page.doc.getElementById('reply-body').value, 'hello all', 'the draft stays');

    // A second failure, then success: always the same request, only to codex.
    for (const count of [3, 4]) {
      page.send();
      await waitFor(() => page.log.posted.length === count, 'retry');
      await page.idle();
    }
    assert.deepEqual(page.log.posted[2], page.log.posted[1]);
    assert.deepEqual(page.log.posted[3], page.log.posted[1]);
    await waitFor(() => page.doc.getElementById('reply-body').value === '', 'draft cleared');
    assert.equal(page.log.posted.length, 4);
  },
));

test('CHATS-8: an edited message is a new message to every target; one already sent is not sent again', () => withPage(
  { ...world(), send: (payload) => (payload.to === CODEX ? refusal() : replyJson({})) },
  async (page) => {
    await page.open('Alpha');
    page.send('first');
    await waitFor(() => page.log.posted.length === 2, 'two posts');
    await page.idle();

    // Narrowed to the instance that already has it: nothing leaves the page.
    page.chip('claude').click();
    page.send();
    await page.idle();
    assert.equal(page.log.posted.length, 2);
    assert.match(page.doc.getElementById('reply-status').textContent, /Already sent/);

    page.chip('All').click();
    page.send('second');
    await waitFor(() => page.log.posted.length === 4, 'both again');
    assert.deepEqual(page.log.posted.slice(2).map((entry) => [entry.to, entry.body]), [[CLAUDE_NEW, 'second'], [CODEX, 'second']]);
    assert.equal(new Set(page.log.posted.map((entry) => entry.commandId)).size, 4);
  },
));

test('CHATS-9: each target gets its own copy of a file, and a retry reuses it', () => withPage(
  { ...world(), send: (payload, n) => (n === 2 ? refusal() : replyJson({})) },
  async (page) => {
    await page.open('Alpha');
    page.attach('notes.txt');
    await waitFor(() => page.log.uploads.length === 1 && page.doc.getElementById('reply-files').textContent !== '', 'attached');
    page.send('with a file');
    await waitFor(() => page.log.posted.length === 2, 'two posts');
    await page.idle();
    assert.equal(page.log.uploads.length, 2, 'a stored file belongs to one message, so the second target gets a copy');
    assert.notDeepEqual(page.log.posted[0].attachments, page.log.posted[1].attachments);
    page.send();
    await waitFor(() => page.log.posted.length === 3, 'retry');
    assert.deepEqual(page.log.posted[2], page.log.posted[1]);
    assert.equal(page.log.uploads.length, 2);
  },
));

test('CHATS-10: at most the 10 newest threads are read, every instance included, and the rest are announced', () => {
  const threads = [];
  const histories = {};
  for (let n = 0; n < 12; n += 1) {
    const peer = n === 11 ? CODEX : CLAUDE_NEW;
    histories[`thr-${n}`] = [message(`m${n}`, peer, 'owner', `note ${n}`, 50 - n)];
    threads.push({ thread_id: `thr-${n}`, peer, latest_message: histories[`thr-${n}`][0] });
  }
  return withPage({ threads, histories }, async (page) => {
    await page.open('Alpha');
    assert.equal(page.log.reads.length, 10);
    assert.ok(page.log.reads.includes('thr-11'), 'the only codex thread is the oldest, and is still read');
    assert.equal(page.doc.getElementById('history-note').hidden, false);
    assert.equal(page.doc.getElementById('history-note').textContent, 'Showing 10 of 12 conversations.');
  });
});

test('CHATS-11: an agent with one instance reads like a single thread', () => withPage(world(), async (page) => {
  await page.open('Beta');
  assert.equal(page.doc.getElementById('appbar-title').textContent, 'Beta');
  assert.equal(page.chips().length, 0);
  assert.equal(page.doc.getElementById('target-row').hidden, true);
  assert.equal(page.doc.getElementById('reply-recipients').hidden, true);
  assert.equal(page.all('#messages .sender').length, 0);
  page.send('hi');
  await waitFor(() => page.log.posted.length === 1, 'one post');
  await page.idle();
  assert.deepEqual([page.log.posted[0].to, page.log.posted[0].threadId, page.log.posted[0].replyTo], [BETA, 'thr-4', 'm5']);
  assert.equal(page.doc.getElementById('reply-results').hidden, true);
}));

test('CHATS-12: a tapped notification opens the agent on the instance it came from', () => withPage(
  { ...world(), notify: true, pending: 'thr-2' },
  async (page) => {
    await waitFor(() => page.bubbles().length === 1, 'conversation opened');
    assert.equal(page.doc.body.dataset.view, 'thread');
    assert.equal(page.doc.getElementById('appbar-title').textContent, 'Alpha');
    assert.equal(page.chip('codex').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(page.bubbles(), ['codex note']);
  },
));

test('CHATS-13: mute covers every thread of the selected instance, and is off on All', () => withPage(
  { ...world(), notify: true },
  async (page) => {
    await page.open('Alpha');
    const mute = page.doc.getElementById('mute-thread');
    assert.equal(mute.hidden, true);
    page.chip('claude').click();
    assert.equal(mute.hidden, false);
    mute.click();
    await waitFor(() => mute.getAttribute('aria-label') === 'Unmute this conversation', 'muted');
    assert.deepEqual(page.log.mutes, [{ thread_id: 'thr-1', muted: true }, { thread_id: 'thr-3', muted: true }]);
    mute.click();
    await waitFor(() => mute.getAttribute('aria-label') === 'Mute this conversation', 'unmuted');
    assert.equal(page.log.mutes.length, 4);
  },
));

test('CHATS-14: another agent starts with an empty draft and no filter', () => withPage(world(), async (page) => {
  await page.open('Alpha');
  page.chip('codex').click();
  page.doc.getElementById('reply-body').value = 'for alpha only';
  page.doc.getElementById('nav-back').click();
  await waitFor(() => page.doc.body.dataset.view === 'chats', 'back');
  await page.open('Beta');
  await waitFor(() => page.bubbles().length === 1, 'beta history');
  assert.equal(page.doc.getElementById('reply-body').value, '');
  assert.deepEqual(page.bubbles(), ['beta here']);
  assert.equal(page.chips().length, 0);
}));

test('CHATS-15: a new instance appearing does not widen a picked recipient', () => {
  const { threads, histories } = world();
  const omp = id('alpha', 'omp', '6666ffff', 'host-a');
  // While codex is being answered, its thread leaves the hub's page and a third instance appears.
  const send = () => {
    histories['thr-6'] = [message('m6', omp, 'owner', 'omp here', 40)];
    threads.splice(1, 1, { thread_id: 'thr-6', peer: omp, latest_message: histories['thr-6'][0] });
    return replyJson({});
  };
  return withPage({ threads, histories, send }, async (page) => {
    await page.open('Alpha');
    page.chip('codex').click();
    page.send('only codex');
    await waitFor(() => page.chip('omp') !== undefined, 'new chip');
    assert.equal(page.chip('codex').getAttribute('aria-pressed'), 'true');
    assert.equal(page.doc.getElementById('reply-recipients').textContent, 'Recipients: codex');
  });
});

test('CHATS-16: the agent written to most is pinned, open, and the rest fold under one row', () => {
  const { threads, histories } = world();
  histories['thr-4'].unshift(message('m7', 'owner', BETA, 'one', 0), message('m8', 'owner', BETA, 'two', 0));
  return withPage({ threads, histories }, async (page) => {
    await waitFor(() => page.rows().length === 2, 'list');
    page.doc.querySelector('#tabs [data-tab="chats"]').click();
    await waitFor(() => page.row('Other agents') !== undefined, 'default pin');
    assert.deepEqual(page.texts('#threads .thread-peer'), ['Beta', 'Other agents']);
    assert.equal(page.row('Other agents').getAttribute('aria-expanded'), 'false');
    page.row('Other agents').click();
    assert.deepEqual(page.texts('#threads .thread-peer'), ['Beta', 'Other agents', 'Alpha']);

    // A long press pins; a pinned agent with sessions is already open.
    page.row('Alpha').dispatchEvent(new page.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    assert.deepEqual(page.texts('#threads .thread-peer'), ['Alpha', 'Beta']);
    assert.deepEqual(page.sessions(), ['All sessions', 'claude', 'codex']);
    assert.deepEqual(JSON.parse(page.dom.window.localStorage.getItem('ghub.pins')), { list: ['beta', 'alpha'], chosen: true });

    // The chat header unpins.
    page.session('All sessions').click();
    const pin = page.doc.getElementById('pin-agent');
    await waitFor(() => pin.hidden === false, 'pin button');
    assert.equal(pin.getAttribute('aria-pressed'), 'true');
    pin.click();
    assert.equal(pin.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(page.texts('#threads .thread-peer'), ['Beta', 'Other agents', 'Alpha']);
  });
});

test('CHATS-17: new mail shows an unread count until the chat is opened', () => {
  const { threads, histories } = world();
  const seen = Object.fromEntries(threads.map((thread) => [thread.thread_id, { id: thread.latest_message.id, count: 1 }]));
  seen['thr-4'] = { id: 'earlier', count: 0 };
  threads[3].message_count = 3;
  return withPage({ threads, histories, storage: { 'ghub.seen': seen, 'ghub.pins': { list: [], chosen: true } } }, async (page) => {
    await waitFor(() => page.rows().length === 2, 'list');
    assert.equal(page.row('Beta').querySelector('.unread').textContent, '3');
    assert.equal(page.row('Alpha').querySelector('.unread'), null);
    await page.open('Beta');
    await waitFor(() => page.row('Beta').querySelector('.unread') === null, 'read');
  });
});
