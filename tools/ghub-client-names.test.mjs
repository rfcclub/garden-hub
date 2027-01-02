// No Mesh id reaches the screen: every view of the shared client page is drawn
// from realistic ids and read back. Every id here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { describeNotification, latestFromThreads, summaryNotification } from './ghub-notify-poll.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const HTML = read('../clients/shared/index.html');
const MAP = read('../clients/shared/map.js');
const SCRIPT = read('../clients/shared/client.js');
const AT = String.fromCharCode(64);
const id = (agent, harness, hex, host) => `${agent}-${harness}-${hex}${AT}${host}`;
const ALPHA = id('alpha', 'claude', '1111aaaa', 'host-a');
const ALPHA_TWIN = id('alpha', 'claude', '5555eeee', 'host-b.example');
const ALPHA_ANIMA = id('alpha', 'anima', '2222bbbb', 'host-a');
const BETA = id('beta', 'openclaw', '3333cccc', 'host-a');
const GAMMA = id('gamma', 'claude-code', '4444dddd', 'host-b');
// Any piece of an id: the hex suffix, or a host name.
const LEAK = new RegExp(`-[0-9a-f]{8}\\b|${AT}host|host-[ab]|(?:alpha|beta|gamma)${AT}`);
// Static endpoints: no suffix at all.
const BETA_STATIC = `beta${AT}openclaw`;
const ALPHA_STATIC = `alpha${AT}claude`;

const replyJson = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value });

async function waitFor(check, label) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

// Everything a person can read or hear: text and the attributes that show it.
function visible(doc) {
  const copy = doc.body.cloneNode(true);
  for (const script of copy.querySelectorAll('script')) script.remove();
  const parts = [...copy.querySelectorAll('*')].flatMap((node) => ['aria-label', 'title', 'alt', 'placeholder'].map((name) => node.getAttribute(name) ?? ''));
  const typed = [...doc.querySelectorAll('input:not([type=checkbox]), textarea')].map((node) => node.value);
  return [copy.textContent, ...parts, ...typed].join('\n');
}

const now = () => new Date().toISOString();
const message = (messageId, from, to, body) => ({ id: messageId, from, to, body, created_at: now(), delivery: { stage: 'delivered' } });

function world() {
  const histories = {
    'thr-1': [message('m1', ALPHA, 'owner', `[mesh from ${ALPHA}] ping ${BETA}.`)],
    'thr-2': [message('m2', ALPHA_TWIN, 'owner', 'second machine')],
    'thr-3': [message('m3', ALPHA_ANIMA, 'owner', 'from anima')],
    'thr-4': [message('m4', BETA, 'owner', `reply to ${GAMMA}`)],
    'thr-5': [message('m5', BETA_STATIC, 'owner', `ask ${ALPHA_STATIC}.`)],
  };
  const threads = [['thr-1', ALPHA], ['thr-2', ALPHA_TWIN], ['thr-3', ALPHA_ANIMA], ['thr-4', BETA], ['thr-5', BETA_STATIC]]
    .map(([threadId, peer]) => ({ thread_id: threadId, peer, latest_message: histories[threadId][0] }));
  const recipients = [ALPHA, ALPHA_TWIN, ALPHA_ANIMA, BETA, GAMMA].map((peer) => ({ id: peer, name: peer, kind: 'mesh', online: null }));
  const room = {
    id: 'rm-0123456789ab', name: `room with ${GAMMA}`, members: [ALPHA, BETA], unread: 0, message_count: 1,
    messages: [
      { id: 'r1', from: 'owner', body: `hi ${GAMMA}`, at: now(), members: [ALPHA], deliveries: [{ member: ALPHA, status: 'failed' }] },
      { id: 'r2', from: BETA, body: 'done', at: now(), members: [], deliveries: [] },
    ],
  };
  return { histories, threads, recipients, room };
}

test('NAMES-1: no view of the page shows a Mesh id', async () => {
  const { histories, threads, recipients, room } = world();
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole, pretendToBeVisual: true });
  let confirmed = '';
  dom.window.confirm = (text) => { confirmed = text; return false; };
  dom.window.fetch = async (url, options = {}) => {
    const { pathname } = new URL(String(url), 'http://127.0.0.1:47830/');
    if (pathname === '/api/client/status') return replyJson({ paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (pathname === '/api/hub/api/device/activity') {
      return replyJson({ cursor: '1.0', agents: [{ id: ALPHA, online: true }, { id: GAMMA, online: true }], events: [{ from: ALPHA, to: GAMMA, at: now() }] });
    }
    if (pathname === '/api/hub/api/device/lanes') {
      return replyJson({
        source: 'available', observed_at: now(), truncated: false, worker_roster: { agents: [GAMMA] }, reviewer_roster: null,
        orders: [{ order_id: 'o1', kind: 'work', state: 'claimed', assignee: BETA, claimed_at: '2026-01-01T00:00:00.000Z', updated_at: now() }],
      });
    }
    if (pathname === '/api/hub/api/mail/recipients') return replyJson({ actor: 'owner', recipients });
    if (pathname === '/api/hub/api/mail/threads') return replyJson({ actor: 'owner', threads });
    if (pathname.startsWith('/api/hub/api/mail/threads/')) return replyJson({ messages: histories[decodeURIComponent(pathname.split('/').pop())] });
    if (pathname === '/api/hub/api/mail/rooms') return replyJson({ rooms: [room] });
    if (pathname === `/api/hub/api/mail/rooms/${room.id}`) return replyJson({ room });
    if (pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      if (Array.isArray(payload.to)) return replyJson({ results: payload.to.map((to) => ({ to, delivery: { stage: 'accepted' } })) });
      return payload.to === ALPHA_ANIMA ? replyJson({ reason: `no route to ${ALPHA_ANIMA}` }, 503) : replyJson({});
    }
    return replyJson({}, 404);
  };
  dom.window.eval(MAP);
  dom.window.eval(SCRIPT);
  const doc = dom.window.document;
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const submit = (formId) => doc.getElementById(formId).dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const clean = (label) => {
    const text = visible(doc);
    const found = LEAK.exec(text);
    assert.equal(found, null, `${label}: ${found && text.slice(Math.max(0, found.index - 60), found.index + 40)}`);
  };
  try {
    await waitFor(() => all('.map-link').length > 0 && all('#recipient option').length > 0, 'loaded');
    await waitFor(() => all('#rooms-list .thread').length === 1 && all('#attention-list .card').length === 1, 'lists');
    all('#map-canvas .map-planet')[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(doc.getElementById('map-label').hidden, false);
    clean('map');

    doc.querySelector('#tabs [data-tab="chats"]').click();
    const row = (name) => all('#threads .thread').find((node) => node.querySelector('.thread-peer').textContent === name);
    // One row per name and system; the static endpoint is the same Beta.
    await waitFor(() => row('Alpha · Claude'), 'chat list');
    assert.deepEqual(all('#threads .thread-peer').map((node) => node.textContent), ['Alpha · Claude', 'Alpha · ANIMA', 'Beta']);
    clean('chat list');

    row('Alpha · Claude').click();
    await waitFor(() => doc.getElementById('reply-form').hidden === false, 'chat');
    assert.match(doc.getElementById('messages').textContent, /\[mesh from Alpha · Claude\] ping Beta\./);
    clean('chat title, bubbles, recipient chip');
    row('Beta').click();
    await waitFor(() => /ask Alpha · Claude\./.test(doc.getElementById('messages').textContent), 'static id in text');
    clean('static ids');
    doc.getElementById('recipient-chip').click();
    assert.deepEqual(all('#picker-list .thread-peer').map((node) => node.textContent), ['Alpha · Claude', 'Alpha · ANIMA', 'Beta', 'Gamma']);
    clean('recipient picker');
    all('#picker-list .thread')[1].click();
    await waitFor(() => doc.getElementById('reply-form').hidden === false, 'chat with the failing one');
    doc.getElementById('reply-body').value = 'hello';
    submit('reply-form');
    await waitFor(() => /failed/.test(doc.getElementById('reply-status').textContent), 'refusal');
    assert.match(doc.getElementById('reply-status').textContent, /no route to Alpha · ANIMA/);
    clean('send refusal');

    assert.deepEqual(all('#recipient option').map((node) => node.textContent),
      ['Alpha · Claude', 'Alpha · ANIMA', 'Beta', 'Gamma']);
    for (const box of all('#group-list input')) {
      box.checked = true;
      box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    }
    doc.getElementById('compose-body').value = 'group';
    submit('compose-form');
    await waitFor(() => all('#fanout-results li').length === 4, 'fan-out results');
    clean('new message picker and results');

    doc.querySelector('#drawer [data-view="rooms"]').click();
    all('#rooms-list .thread')[0].click();
    await waitFor(() => all('#room-messages li').length === 2, 'room');
    clean('room');
    doc.getElementById('room-delete').click();
    await waitFor(() => confirmed !== '', 'confirm');
    assert.equal(LEAK.test(confirmed), false);

    for (const [tab, button] of [['needs', '#drawer [data-view="needs"]'], ['work', '#tabs [data-tab="work"]']]) {
      doc.querySelector(button).click();
      await waitFor(() => all('#attention-list .card').length === 1, tab);
      clean(tab);
    }
    assert.deepEqual(errors, []);
  } finally {
    dom.window.close();
  }
});

test('NAMES-2: a notification names the agent and harness, not the id', () => {
  const body = { threads: [ALPHA, BETA].map((peer, i) => ({ thread_id: `thr-${i}`, peer, latest_message: message(`m${i}`, peer, 'owner', `[mesh from ${peer}] hi`) })) };
  const items = latestFromThreads(body);
  assert.deepEqual(describeNotification(items[0], true), { title: 'Alpha (claude)', text: '[mesh from Alpha (claude)] hi' });
  assert.equal(summaryNotification(items, true).text, 'Alpha (claude), Beta (openclaw)');
  assert.equal(LEAK.test(JSON.stringify([describeNotification(items[1], true), summaryNotification(items, true)])), false);
  const still = latestFromThreads({ threads: [{ thread_id: 't', peer: BETA_STATIC, latest_message: message('m', BETA_STATIC, 'owner', `ask ${ALPHA_STATIC}, not mail${AT}hermes.example`) }] });
  assert.deepEqual(describeNotification(still[0], true), { title: 'Beta (openclaw)', text: `ask Alpha (claude), not mail${AT}hermes.example` });
});

test('NAMES-4: a service registered under its own name keeps that name', () => {
  const hub = id('garden-hub', 'garden-hub', '6666ffff', 'host-a');
  const pattern = new RegExp(/const TWIN_PEER = \/(.*)\/;/.exec(SCRIPT)[1]);
  assert.deepEqual(pattern.exec(hub).slice(1), ['garden-hub', 'garden-hub', 'host-a']);
  for (const other of [ALPHA, GAMMA]) assert.equal(pattern.exec(other), null);
  const items = latestFromThreads({ threads: [{ thread_id: 't', peer: hub, latest_message: message('m', hub, 'owner', 'hi') }] });
  assert.equal(describeNotification(items[0], true).title, 'Garden-hub (garden-hub)');
});

test('NAMES-3: the Android notification uses the same patterns and applies them', () => {
  const rules = read('../android/app/src/main/java/com/anima/gardenhub/NotifyRules.kt');
  const poll = read('./ghub-notify-poll.mjs');
  for (const name of ['MESH_ID_IN_TEXT', 'MESH_PEER', 'TWIN_PEER', 'STATIC_ID_IN_TEXT']) {
    const js = new RegExp(`const ${name} = /(.*)/g?;`).exec(poll)[1];
    const kotlin = new RegExp(`${name} = Regex\\("""(.*)"""\\)`).exec(rules)[1];
    assert.equal(kotlin, js, name);
  }
  const service = read('../android/app/src/main/java/com/anima/gardenhub/NotifyService.kt');
  assert.equal([...service.matchAll(/NotifyRules\.withoutMeshIds\(/g)].length, 3, 'title, text and summary');
  assert.equal(/(title|text) = item\.(peer|body)/.test(service), false);
});
