// #230: the Colony view's review-verdict cache must not keep entries for pull
// requests that are no longer listed. The cache is private to the client, so the
// test instruments the window's `Map` before the script runs and then inspects
// the instance that holds verdict keys -- no test hook is added to `app.js`.
// Run: node --test tools/ghub-dashboard-colony-verdicts-230.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const REPO = 'example/project';
const TIME = '2026-12-01T12:00:00.000Z';
const KEY = `${REPO}#13`;

function reply(value, ok = true) { return { ok, json: async () => value }; }

// A mutable fixture: the test closes the pull request by closing its work order,
// which is what takes the pull request out of the Colony listing the cache keys on.
function fixture() {
  const views = {
    pullRequests: [{ number: 13, title: 'Fixture PR', state: 'open' }],
    orders: [{ order_id: 'ord-1', repository: REPO, pull_request: 13, kind: 'review', open: true }],
    reviewReads: 0,
  };
  const orders = { source: 'available', truncated: false, get orders() { return views.orders; } };
  const handler = async (url) => {
    const path = new URL(String(url), 'http://127.0.0.1').pathname;
    if (path === '/api/work-orders') return reply(orders);
    if (path === '/api/github/repos') return reply({ repositories: [REPO] });
    if (path === '/api/github/project') {
      return reply({ repo: REPO, partial: false, issues: [], pullRequests: views.pullRequests });
    }
    if (path === '/api/github/review-state') {
      views.reviewReads += 1;
      return reply({ state: 'approved' });
    }
    if (path === '/api/events' || path === '/api/works') return reply({ source: 'available', items: [], next: null });
    return reply({}, false);
  };
  return { views, handler };
}

function openDom(handler) {
  const errors = [];
  const console = new VirtualConsole();
  console.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole: console });
  let now = 1000, nextTimer = 1;
  const timers = new Map();
  Object.defineProperty(dom.window.performance, 'now', { value: () => now });
  Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'visible' });
  const arm = (callback, milliseconds, repeat) => {
    const id = nextTimer++;
    timers.set(id, { callback, due: now + milliseconds, repeat });
    return id;
  };
  dom.window.setTimeout = (callback, milliseconds) => arm(callback, milliseconds, false);
  dom.window.setInterval = (callback, milliseconds) => arm(callback, milliseconds, milliseconds);
  dom.window.clearTimeout = dom.window.clearInterval = id => timers.delete(id);
  dom.window.fetch = async (url, options) => handler(url, options);

  // The client keeps its caches in `new Map()`. Recording the instances the
  // script creates lets the test read a cache the client never exposes.
  const maps = [];
  const NativeMap = dom.window.Map;
  class TrackedMap extends NativeMap {
    constructor(...args) { super(...args); maps.push(this); }
  }
  Object.defineProperty(dom.window, 'Map', { configurable: true, writable: true, value: TrackedMap });

  dom.window.eval(script);

  const settle = async () => {
    for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve));
  };
  // Draining between callbacks keeps a request's own timeout from firing while
  // the response it awaits is still pending; without it the clock manufactures
  // failures the page would never see.
  const tick = async (ms) => {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of timers) if (timer.due <= target && (!next || timer.due < next.due)) next = { id, timer, due: timer.due };
      if (!next) break;
      timers.delete(next.id);
      now = next.due;
      next.timer.callback();
      if (next.timer.repeat) timers.set(next.id, { callback: next.timer.callback, due: now + next.timer.repeat, repeat: next.timer.repeat });
      await settle();
    }
    now = target;
    await settle();
  };
  return { dom, errors, maps, tick, settle };
}

// `wanted` uses the same key and holds an order; the verdict cache holds {state, at}.
const verdictMap = (maps) => maps.find((map) => {
  const value = map.get(KEY);
  return value && typeof value === 'object' && 'state' in value && 'at' in value;
});

test('Colony verdict cache drops entries for pull requests no longer listed', async () => {
  const { views, handler } = fixture();
  const { dom, errors, maps, tick, settle } = openDom(handler);
  try {
    await settle();
    assert.equal(errors.length, 0, `client threw: ${errors.map(error => error.message).join('; ')}`);

    assert.ok(verdictMap(maps), 'the client should cache a verdict read under repository#number');
    assert.ok(views.reviewReads >= 1, 'the fixture must have been read at least once');

    // The pull request closes: its order stops being open, so it leaves the Colony listing.
    views.orders = views.orders.map(order => ({ ...order, open: false }));
    views.pullRequests = [];
    await tick(60_000 + 1);
    await settle();

    const cached = verdictMap(maps);
    assert.equal(cached, undefined, 'a verdict for a pull request that is no longer listed must be dropped');
    assert.equal(errors.length, 0, `client threw while pruning: ${errors.map(error => error.message).join('; ')}`);
  } finally { dom.window.close(); }
});

test('Colony verdict cache keeps a verdict for a pull request that is still listed', async () => {
  const { handler } = fixture();
  const { dom, errors, maps, tick, settle } = openDom(handler);
  try {
    await settle();
    await tick(60_000 + 1);
    await settle();
    assert.equal(errors.length, 0, `client threw: ${errors.map(error => error.message).join('; ')}`);
    const cached = verdictMap(maps);
    assert.ok(cached, 'a listed pull request keeps its verdict');
    assert.equal(cached.get(KEY)?.state, 'approved');
  } finally { dom.window.close(); }
});

test('Colony verdict cache drops a verdict it can no longer refresh', async () => {
  // Forty reads per refresh is the cap, so an order that stays listed but falls past the cap is
  // never refreshed: its verdict must expire instead of sitting in the cache for the whole session.
  const orders = [{ order_id: 'ord-x', repository: REPO, pull_request: 13, kind: 'review', open: true },
    ...Array.from({ length: 40 }, (_, i) => ({ order_id: `ord-${i}`, repository: REPO, pull_request: 101 + i, kind: 'review', open: true }))];
  const page = { source: 'available', truncated: false, orders };
  const handler = async (url) => {
    const path = new URL(String(url), 'http://127.0.0.1').pathname;
    if (path === '/api/work-orders') return reply(page);
    if (path === '/api/github/repos') return reply({ repositories: [REPO] });
    if (path === '/api/github/project') return reply({ repo: REPO, partial: false, issues: [], pullRequests: [] });
    if (path === '/api/github/review-state') return reply({ state: 'approved' });
    return reply({ source: 'available', items: [], next: null });
  };
  const { dom, errors, maps, tick, settle } = openDom(handler);
  try {
    await settle();
    assert.ok(verdictMap(maps), 'the first order is read on the first refresh');

    // The order moves to the end of the listing: still open, no longer inside the read cap.
    page.orders.reverse();
    await tick(60_000 + 1);
    assert.ok(verdictMap(maps), 'a fresh verdict survives while its lifetime holds');

    await tick(120_000);
    assert.equal(verdictMap(maps), undefined, 'a verdict that is never refreshed must expire out of the cache');
    assert.equal(errors.length, 0, `client threw: ${errors.map(error => error.message).join('; ')}`);
  } finally { dom.window.close(); }
});
