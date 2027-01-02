// The live map of the paired client: pure layout and link lifetime in map.js,
// and the page that feeds it. Every id here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { classifyPath } from './ghub-client.mjs';
import { activityPollAllowed, linkAlive } from './ghub-client-rules.ts';

const HTML = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
const MAP = readFileSync(new URL('../clients/shared/map.js', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
const AT = String.fromCharCode(64);
const ALPHA = `alpha-claude-1111aaaa${AT}host-a`;
const BETA = `beta-codex-2222bbbb${AT}host-b`;
const GAMMA = `gamma-anima-3333cccc${AT}host-a`;

const pure = (() => {
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  dom.window.eval(MAP);
  return dom.window.GhubMap;
})();
// Objects from the page's realm, made comparable.
const plain = (value) => JSON.parse(JSON.stringify(value));

const replyJson = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value });

async function waitFor(check, label, tries = 400) {
  for (let i = 0; i < tries; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

// `activity(since)` answers the hub route; null means the hub does not have it.
function openPage({ activity = null, threads = [], recipients = [], calm = false } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole, pretendToBeVisual: true });
  if (calm) dom.window.matchMedia = () => ({ matches: true });
  const log = { activity: [], posted: [] };
  dom.window.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url), 'http://127.0.0.1:47830/');
    const { pathname } = parsed;
    if (pathname === '/api/client/status') return replyJson({ paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (pathname === '/api/hub/api/device/activity') {
      log.activity.push(parsed.search);
      return activity ? replyJson(activity(parsed.searchParams.get('since'))) : replyJson({ reason: 'not-configured' }, 404);
    }
    if (pathname === '/api/hub/api/mail/recipients') return replyJson({ actor: 'owner', recipients });
    if (pathname === '/api/hub/api/mail/threads') return replyJson({ actor: 'owner', threads });
    if (pathname === '/api/hub/api/mail/messages' && options.method === 'POST') {
      log.posted.push(JSON.parse(options.body));
      return replyJson({ receipt: { outcome: { stage: 'accepted' } } });
    }
    return replyJson({}, 404);
  };
  dom.window.eval(MAP);
  dom.window.eval(SCRIPT);
  const doc = dom.window.document;
  const texts = (selector) => [...doc.querySelectorAll(selector)].map((node) => node.textContent);
  const planet = (name) => [...doc.querySelectorAll('#map-canvas .map-planet')].find((node) => node.querySelector('text').textContent === name);
  const links = () => doc.querySelectorAll('#map-canvas .map-link');
  const hide = (hidden) => {
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    doc.dispatchEvent(new dom.window.Event('visibilitychange'));
  };
  return { dom, doc, errors, log, texts, planet, links, hide };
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

const now = () => new Date().toISOString();
const live = () => (since) => ({
  cursor: since ? '2.0' : '1.0',
  agents: [{ id: ALPHA, online: true }, { id: BETA, online: true }],
  events: since ? [] : [{ from: ALPHA, to: BETA, at: now() }],
});

test('MAP-1: the user is the centre and every planet has its own place inside the map', () => {
  for (const count of [0, 1, 6, 7, 16, 17, 30]) {
    const keys = Array.from({ length: count }, (_, i) => `agent-${String(i).padStart(2, '0')}`);
    const places = [...pure.layout([pure.YOU, ...keys], { width: 360, height: 460 })];
    assert.equal(places.length, count + 1);
    assert.deepEqual(plain(places[0][1]), { x: 180, y: 230, r: 15 });
    for (const [key, { x, y, r }] of places) {
      assert.ok(x - r >= 0 && x + r <= 360 && y - r >= 0 && y + r <= 460, `${key} of ${count} is inside`);
    }
    for (let i = 0; i < places.length; i += 1) {
      for (let j = i + 1; j < places.length; j += 1) {
        const [a, b] = [places[i][1], places[j][1]];
        assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r, `${count} planets do not overlap`);
      }
    }
  }
});

test('MAP-2: planets drift slowly and keep their place when traffic changes', () => {
  const at = (time) => pure.layout(['you', 'b', 'a'], { width: 360, height: 460, time }).get('a');
  const moved = Math.hypot(at(0).x - at(1000).x, at(0).y - at(1000).y);
  assert.ok(moved > 0 && moved < 6, `${moved} px in a second`);
  assert.deepEqual(plain(pure.layout(['a', 'b'], { width: 360, height: 460 }).get('a')), plain(at(0)), 'order of arrival does not matter');
});

test('MAP-3: a link lasts 6 seconds by default and new traffic starts it again', () => {
  assert.equal(pure.LINK_TTL_MS, 6000);
  let links = pure.addLink([], 'a', 'b', 1000);
  links = pure.addLink(links, 'b', 'a', 2000);
  links = pure.addLink(links, 'a', 'a', 2000);
  assert.equal(links.length, 2, 'one per direction, none to itself');
  links = pure.addLink(links, 'a', 'b', 5000);
  assert.equal(links.length, 2);
  assert.deepEqual(plain(pure.liveLinks(links, 8500)).map((link) => link.from), ['a']);
  assert.equal(pure.liveLinks(links, 11_000).length, 0);

  const link = { at: 0 };
  assert.deepEqual(plain(pure.linkState(link, 0)), { progress: 0, opacity: 1 });
  assert.deepEqual(plain(pure.linkState(link, 800)), { progress: 0.5, opacity: 1 });
  assert.equal(pure.linkState(link, 3800).progress, 1);
  assert.ok(Math.abs(pure.linkState(link, 3800).opacity - 0.5) < 1e-9);
  assert.equal(pure.linkState(link, 6000), null);
  assert.equal(pure.linkState(link, 3000, 3000), null);
});

test('MAP-11: a link bends aside, starts and ends on its planets, and the way back takes the other side', () => {
  const [a, b] = [{ x: 0, y: 0 }, { x: 100, y: 0 }];
  const there = pure.curve(a, b);
  assert.deepEqual(plain([there.point(0), there.point(1)]), [a, b]);
  assert.ok(there.point(0.5).y > 5, 'clear of a planet on the straight line');
  assert.equal(pure.curve(b, a).point(0.5).y, -there.point(0.5).y);
  assert.match(there.path, /^M0\.0 0\.0Q50\.0 18\.0 100\.0 0\.0$/);
  assert.match(pure.curve(a, a).path, /^M0\.0 0\.0Q/, 'no division by zero');
});

test('MAP-4: recent exchanges are newest first, one per direction, with their age', () => {
  let list = pure.addExchange([], { from: 'a', to: 'b', at: 1 });
  list = pure.addExchange(list, { from: 'b', to: 'a', at: 2 });
  list = pure.addExchange(list, { from: 'a', to: 'b', at: 3 });
  list = pure.addExchange(list, { from: 'a', to: 'b', at: 0 });
  assert.deepEqual(plain(list).map((entry) => [entry.from, entry.at]), [['a', 3], ['b', 2]]);
  assert.deepEqual([12_000, 200_000, 7_200_000, 260_000_000].map(pure.ago), ['12s ago', '3m ago', '2h ago', '3d ago']);
});

test('MAP-5: the map is home: one planet per agent, links from the hub, and a text line', () => withPage(
  { activity: live(), recipients: [{ id: GAMMA, name: GAMMA, online: null }] },
  async (page) => {
    await waitFor(() => page.links().length === 1, 'a link');
    assert.equal(page.doc.body.dataset.view, 'map');
    assert.deepEqual(page.texts('#map-canvas .map-planet text').sort(), ['Alpha', 'Beta', 'Gamma', 'You']);
    assert.ok(page.planet('Alpha').classList.contains('online'));
    assert.ok(page.planet('Gamma').classList.contains('offline'), 'the hub does not list it');
    assert.match(page.texts('#map-recent li')[0], /^Alpha → Beta, \ds ago$/);
    assert.equal(page.doc.getElementById('map-note').hidden, true);

    // The next poll continues from the cursor.
    await waitFor(() => page.log.activity.includes('?since=1.0'), 'cursor', 400);
  },
));

test('MAP-6: tapping a planet labels it and opens no chat', () => withPage({ activity: live() }, async (page) => {
  await waitFor(() => page.links().length === 1, 'a link');
  const tap = (node) => node.dispatchEvent(new page.dom.window.MouseEvent('click', { bubbles: true }));
  const label = page.doc.getElementById('map-label');
  tap(page.planet('Beta'));
  assert.equal(label.hidden, false);
  assert.match(label.textContent, /^Beta · online · Alpha → Beta, \ds ago$/);
  assert.ok(page.planet('Beta').classList.contains('selected'));
  assert.equal(page.doc.body.dataset.view, 'map');
  assert.equal(page.doc.getElementById('reply-form').hidden, true);
  tap(page.doc.getElementById('map-canvas'));
  assert.equal(label.hidden, true);
}));

test('MAP-7: without the hub route the map says so and draws this device\'s own mail', () => {
  const message = { id: 'm1', from: ALPHA, to: 'owner', body: 'secret words', created_at: now() };
  return withPage({ threads: [{ thread_id: 'thr-1', peer: ALPHA, latest_message: message }], recipients: [{ id: BETA, name: BETA, online: false }] }, async (page) => {
    await waitFor(() => page.doc.getElementById('map-note').hidden === false, 'note');
    assert.match(page.doc.getElementById('map-note').textContent, /Live links are unavailable/);
    assert.deepEqual(page.texts('#map-canvas .map-planet text').sort(), ['Alpha', 'Beta', 'You']);
    assert.ok(page.planet('Beta').classList.contains('offline'));
    assert.match(page.texts('#map-recent li')[0], /^Alpha → You, /);
    assert.equal(page.doc.querySelector('.view[data-name="map"]').textContent.includes('secret'), false, 'metadata only');

    // A message written here draws its own link at once.
    page.doc.getElementById('compose-body').value = 'hello';
    page.doc.getElementById('compose-form').dispatchEvent(new page.dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => page.texts('#map-recent li').some((line) => line.startsWith('You → Beta, ')), 'own link');
    assert.ok(page.links().length >= 1);
    assert.equal(page.log.activity.length, 1, 'a missing route is not asked again at once');
  });
});

test('MAP-8: animation and polling stop when the page is hidden or another screen is open', () => withPage({ activity: live() }, async (page) => {
  await waitFor(() => page.links().length === 1, 'a link');
  const place = () => page.planet('Alpha').getAttribute('transform');
  const first = place();
  await waitFor(() => place() !== first, 'drift');

  const still = async (label) => {
    // A reply already on its way may still redraw once.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const [at, polls] = [place(), page.log.activity.length];
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(place(), at, label);
    assert.equal(page.log.activity.length, polls, label);
  };
  page.hide(true);
  await still('hidden');
  page.hide(false);
  const resumed = place();
  await waitFor(() => place() !== resumed, 'drift again');
  page.doc.querySelector('#drawer [data-view="settings"]').click();
  await still('another screen');
}));

test('MAP-9: with reduced motion nothing drifts or travels', () => withPage({ activity: live(), calm: true }, async (page) => {
  await waitFor(() => page.links().length === 1, 'a link');
  const first = page.planet('Alpha').getAttribute('transform');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(page.planet('Alpha').getAttribute('transform'), first);
  assert.equal(page.doc.querySelector('.map-particle').getAttribute('visibility'), 'hidden');
}));

test('MAP-12: the page runs the proven poll and link rules', () => {
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only' });
  dom.window.fetch = async () => replyJson({ paired: false });
  dom.window.eval(MAP);
  dom.window.eval(SCRIPT);
  const page = dom.window.ghubRules;
  for (let bits = 0; bits < 32; bits += 1) {
    const input = [4, 3, 2, 1, 0].map((bit) => (bits >> bit) & 1);
    assert.equal(page.activityPollAllowed(...input), activityPollAllowed(...input), `poll ${input}`);
  }
  for (const age of [0, 5999, 6000, 6001]) assert.equal(pure.linkAlive(age, 6000), linkAlive(age, 6000), `age ${age}`);
  dom.window.close();
});

test('MAP-13: one planet per name and system; an endpoint without a suffix joins its own', () => {
  const recipients = [`alpha${AT}claude`, `alpha${AT}codex`, `beta${AT}codex`, GAMMA].map((peer) => ({ id: peer, name: peer }));
  return withPage({ activity: live(), recipients }, async (page) => {
    await waitFor(() => page.links().length === 1, 'a link');
    assert.deepEqual(page.texts('#map-canvas .map-planet text').sort(), ['Alpha · Claude', 'Alpha · Codex', 'Beta', 'Gamma', 'You']);
    assert.ok(page.planet('Alpha · Claude').classList.contains('online'));
    assert.ok(page.planet('Alpha · Codex').classList.contains('offline'));
    assert.match(page.texts('#map-recent li')[0], /^Alpha · Claude → Beta, \ds ago$/);
  });
});

test('MAP-10: the shells forward the activity read and serve map.js', () => {
  assert.equal(classifyPath('GET', '/api/device/activity'), 8);
  assert.equal(classifyPath('GET', '/api/device/activity?since=12.34'), 8);
  assert.equal(classifyPath('POST', '/api/device/activity'), 3);
  assert.match(readFileSync(new URL('./ghub-desktop.mjs', import.meta.url), 'utf8'), /'\/map\.js', \['map\.js'/);
  assert.match(readFileSync(new URL('../scripts/install-windows.ps1', import.meta.url), 'utf8'), /'map\.js'/);
  assert.ok(HTML.indexOf('src="/map.js"') < HTML.indexOf('src="/client.js"'), 'map.js loads first');
});
