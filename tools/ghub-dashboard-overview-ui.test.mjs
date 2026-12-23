import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const repo = 'example/project';
const other = 'example/other';
const time = '2026-12-06T12:00:00.000Z';
const attack = '<img id="overview-attack" src=x onerror="window.overviewAttack=true">';
const work = { source: 'available', observed_at: time, truncated: true, works: [
  { repository: repo, issue: 12, state: 'running', updated_at: time },
  { repository: repo, issue: 13, state: 'in-review', updated_at: time },
  { repository: other, issue: 14, state: 'revising', updated_at: time },
] };
const milestones = { repo, fetchedAt: time, partial: true, milestones: [
  { number: 1, title: attack, state: 'open', open: 3, closed: 1, progress: 0.25 },
  { number: 2, title: 'Empty milestone', state: 'open', open: 0, closed: 0, progress: null },
] };
function reply(value, ok = true) { return { ok, json: async () => value }; }
function defaults(url) {
  const parsed = new URL(String(url));
  if (parsed.pathname === '/api/work-overview') return reply(work);
  if (parsed.pathname === '/api/github/repos') return reply({ repositories: [repo, other] });
  if (parsed.pathname === '/api/github/milestones') return reply(milestones);
  if (parsed.pathname === '/api/events') return reply({ source: 'available', events: [], next: null });
  if (parsed.pathname === '/api/works') return reply({ source: 'available', works: [], next: null });
  if (parsed.pathname === '/api/queue') return reply({ source: 'available', categories: [{ label: 'Owner', status: 'ok', complete: true, items: [] }], refresh_seconds: 60 });
  throw new Error(`unexpected request ${parsed.pathname}`);
}
function openDom(handler = defaults, fakeTime = false) {
  const errors = [];
  const console = new VirtualConsole();
  console.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole: console });
  let now = 1000, id = 0;
  const timers = new Map();
  if (fakeTime) {
    Object.defineProperty(dom.window.performance, 'now', { value: () => now });
    const arm = (fn, ms, repeat) => { const key = ++id; timers.set(key, { fn, due: now + ms, repeat }); return key; };
    dom.window.setTimeout = (fn, ms) => arm(fn, ms, 0);
    dom.window.setInterval = (fn, ms) => arm(fn, ms, ms);
    dom.window.clearTimeout = dom.window.clearInterval = key => timers.delete(key);
  }
  dom.window.fetch = async (url, options) => handler(url, options);
  dom.window.eval(script);
  return { dom, doc: dom.window.document, errors, advance(ms) {
    now += ms;
    for (const [key, timer] of [...timers]) {
      if (!timers.has(key) || timer.due > now) continue;
      if (timer.repeat) timer.due = now + timer.repeat; else timers.delete(key);
      timer.fn();
    }
  } };
}
async function waitFor(check, label) {
  for (let i = 0; i < 120; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}
function text(doc, id) { const el = doc.getElementById(id); assert.ok(el, `missing #${id}`); return el.textContent; }

test('Floor displays recorded work, projects, review issues and milestone progress as inert text', async () => {
  const { dom, doc, errors } = openDom();
  try {
    await waitFor(() => doc.getElementById('overview-milestones')?.textContent.includes(attack), 'milestones');
    assert.match(text(doc, 'overview-work-status'), /recorded/i);
    assert.match(text(doc, 'overview-work-status'), /incomplete|partial/i);
    assert.match(text(doc, 'overview-lane'), /running/i);
    assert.match(text(doc, 'overview-lane'), /#12/);
    assert.match(text(doc, 'overview-lane'), /2026-12-06/);
    assert.match(text(doc, 'overview-projects'), /example\/project/);
    assert.match(text(doc, 'overview-projects'), /example\/other/);
    assert.match(text(doc, 'overview-reviews'), /#13/);
    assert.match(text(doc, 'overview-reviews'), /#14/);
    assert.match(text(doc, 'overview-milestone-status'), /incomplete|partial/i);
    assert.match(text(doc, 'overview-milestones'), /25%/);
    assert.match(text(doc, 'overview-milestones'), /no items/i);
    assert.equal(doc.querySelector('#overview-attack'), null);
    assert.equal(dom.window.overviewAttack, undefined);
    assert.equal(errors.length, 0);
  } finally { dom.window.close(); }
});

test('Floor reports unavailable work and GitHub sources without claiming empty results', async () => {
  const calls = [];
  const { dom, doc } = openDom(url => {
    const pathname = new URL(String(url)).pathname;
    calls.push(pathname);
    if (pathname === '/api/work-overview') return reply({ source: 'unavailable', works: [], truncated: false });
    if (pathname === '/api/github/milestones') return reply({}, false);
    return defaults(url);
  });
  try {
    await waitFor(() => /unavailable/i.test(doc.getElementById('overview-milestone-status')?.textContent || ''), 'unavailable milestone');
    assert.match(text(doc, 'overview-work-status'), /unavailable/i);
    assert.doesNotMatch(text(doc, 'overview-lane'), /no (work|items)/i);
    assert.match(text(doc, 'overview-milestone-status'), /unavailable/i);
    assert.ok(calls.includes('/api/github/milestones'));
  } finally { dom.window.close(); }
});

test('a delayed milestone response cannot replace the newly selected repository', async () => {
  let releaseFirst;
  const pending = new Promise(resolve => { releaseFirst = resolve; });
  const { dom, doc } = openDom(url => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/github/milestones') {
      if (parsed.searchParams.get('repo') === repo) return pending;
      return reply({ repo: other, fetchedAt: time, partial: false, milestones: [{ number: 3, title: 'Correct repository', state: 'open', open: 0, closed: 1, progress: 1 }] });
    }
    return defaults(url);
  });
  try {
    await waitFor(() => doc.getElementById('overview-repository')?.options.length === 2, 'repository choices');
    const select = doc.getElementById('overview-repository');
    select.value = other;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => doc.getElementById('overview-milestones')?.textContent.includes('Correct repository'), 'second repository');
    releaseFirst(reply(milestones));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(text(doc, 'overview-milestones'), /Correct repository/);
    assert.doesNotMatch(text(doc, 'overview-milestones'), /Empty milestone/);
  } finally { releaseFirst(reply(milestones)); dom.window.close(); }
});

for (const settleBeforeReturn of [false, true]) {
  test(`returning to Floor preserves a pending first milestone response (${settleBeforeReturn ? 'settles away' : 'settles after return'})`, async () => {
    let release;
    let calls = 0;
    const pending = new Promise(resolve => { release = resolve; });
    const { dom, doc } = openDom(url => {
      if (new URL(String(url)).pathname === '/api/github/milestones') { calls++; return pending; }
      return defaults(url);
    });
    try {
      await waitFor(() => calls === 1, 'first milestone request');
      doc.querySelector('[data-go="project"]').click();
      if (settleBeforeReturn) {
        release(reply(milestones));
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      doc.querySelector('[data-go="floor"]').click();
      if (!settleBeforeReturn) release(reply(milestones));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(calls, 1, 'view changes must not bypass the automatic refresh interval');
      assert.match(text(doc, 'overview-milestones'), /Empty milestone/,
        `calls=${calls}; status=${text(doc, 'overview-milestone-status')}`);
    } finally { release(reply(milestones)); dom.window.close(); }
  });
}

test('pagehide preserves an in-flight milestone response without rendering it until return', async () => {
  let release;
  let calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const { dom, doc } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/github/milestones') { calls++; return pending; }
    return defaults(url);
  });
  try {
    await waitFor(() => calls === 1, 'first milestone request');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    release(reply(milestones));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.doesNotMatch(text(doc, 'overview-milestones'), /Empty milestone/);
    const restored = new dom.window.Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    dom.window.dispatchEvent(restored);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 1, 'restoring a page must not bypass the automatic refresh interval');
    assert.match(text(doc, 'overview-milestones'), /Empty milestone/);
  } finally { release(reply(milestones)); dom.window.close(); }
});

for (const settleBeforeReturn of [false, true]) {
  test(`returning to Floor preserves a pending first work observation (${settleBeforeReturn ? 'settles away' : 'settles after return'})`, async () => {
    let release;
    let calls = 0;
    const pending = new Promise(resolve => { release = resolve; });
    const { dom, doc } = openDom(url => {
      if (new URL(String(url)).pathname === '/api/work-overview') { calls++; return pending; }
      return defaults(url);
    });
    try {
      await waitFor(() => calls === 1, 'first work observation');
      doc.querySelector('[data-go="project"]').click();
      if (settleBeforeReturn) {
        release(reply(work));
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      assert.doesNotMatch(text(doc, 'overview-lane'), /#12/);
      doc.querySelector('[data-go="floor"]').click();
      if (!settleBeforeReturn) release(reply(work));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(calls, 1, 'view changes must not duplicate the pending observation');
      assert.match(text(doc, 'overview-lane'), /#12/);
    } finally { release(reply(work)); dom.window.close(); }
  });
}

test('work observation failure while away is reported on return without a duplicate request', async () => {
  let release;
  let calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const { dom, doc } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/work-overview') { calls++; return pending; }
    return defaults(url);
  });
  try {
    await waitFor(() => calls === 1, 'first work observation');
    doc.querySelector('[data-go="project"]').click();
    release(reply({}, false));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.doesNotMatch(text(doc, 'overview-work-status'), /unavailable/i);
    doc.querySelector('[data-go="floor"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    assert.match(text(doc, 'overview-work-status'), /unavailable/i);
  } finally { release(reply({}, false)); dom.window.close(); }
});

test('milestone refresh is rate-bounded and stops after pagehide', async () => {
  let calls = 0;
  const { dom, doc, advance } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/github/milestones') calls++;
    return defaults(url);
  }, true);
  try {
    await waitFor(() => calls === 1 && doc.getElementById('overview-milestones')?.textContent.includes('Empty milestone'), 'initial milestone');
    doc.getElementById('overview-milestone-refresh').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls, 1);
    advance(60_001);
    doc.getElementById('overview-milestone-refresh').click();
    await waitFor(() => calls === 2, 'manual refresh');
    advance(599_999);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls, 2);
    advance(2);
    await waitFor(() => calls === 3, 'automatic refresh');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    advance(600_001);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls, 3);
  } finally { dom.window.close(); }
});

test('recorded work refreshes with the queue and stops after pagehide', async () => {
  let calls = 0;
  const { dom, doc, advance } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/work-overview') calls++;
    return defaults(url);
  }, true);
  try {
    await waitFor(() => calls === 1 && /recorded/i.test(doc.getElementById('overview-work-status')?.textContent || ''), 'initial work');
    await waitFor(() => /ordered for triage/i.test(doc.getElementById('queue-status')?.textContent || ''), 'queue timer');
    advance(60_001);
    await waitFor(() => calls === 2, 'work refresh with queue');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    advance(60_001);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls, 2);
  } finally { dom.window.close(); }
});

function openOrders(page) {
  return openDom(url => new URL(String(url)).pathname === '/api/work-orders' ? reply(page) : defaults(url));
}

test('Floor separates current orders from finished work', async () => {
  const orders = ['implement', 'review', 'resolve-review', 'review'].map((kind, i) => ({
    kind, state: ['open', 'claimed', 'waiting', 'done'][i], open: i !== 3,
    order_id: 'order-' + i, repository: repo, issue: 12, assignee: 'agent-' + i,
    claimed_at: i === 1 ? time : null, updated_at: time, review_round: null, pull_request: null,
  }));
  const { dom, doc } = openOrders({ source: 'available', observed_at: time, orders, truncated: false });
  try {
    await waitFor(() => text(doc, 'workload-groups').includes('agent-1'), 'work orders');
    assert.match(text(doc, 'working-orders'), /Working lane.*2.*agent-0.*waiting.*agent-2/s);
    assert.match(text(doc, 'review-orders'), /Review lane.*1.*claimed.*agent-1/s);
    assert.doesNotMatch(text(doc, 'review-orders'), /agent-3|since/);
    assert.match(doc.querySelector('#workload-groups details:not([open])').textContent, /agent-3/);
    assert.ok(doc.querySelector('#workload-heading').compareDocumentPosition(doc.querySelector('#overview-heading')) & 4);
  } finally { dom.window.close(); }
});

test('Floor missing orders do not imply zero work', async () => {
  const { dom, doc } = openOrders({ source: 'unavailable' });
  try {
    await waitFor(() => /unavailable/.test(text(doc, 'workload-status')), 'missing orders');
    assert.equal(text(doc, 'workload-groups'), '');
  } finally { dom.window.close(); }
});

test('Floor keeps long lanes compact without losing orders', async () => {
  const orders = Array.from({ length: 6 }, (_, i) => ({
    kind: 'implement', state: 'open', open: true, order_id: 'job-' + i,
    repository: repo, issue: i + 1, review_round: null, pull_request: null,
  }));
  const { dom, doc } = openOrders({ source: 'available', observed_at: time, orders, truncated: false });
  try {
    await waitFor(() => text(doc, 'workload-groups').includes('job-5'), 'long lane');
    assert.equal(doc.querySelectorAll('#working-orders > .overview-work-list > .overview-work-item').length, 4);
    assert.equal(doc.querySelectorAll('#working-orders details:not([open]) .overview-work-item').length, 2);
    assert.match(text(doc, 'review-orders'), /Review lane \(0\)/);
  } finally { dom.window.close(); }
});


test('Floor displays verified execution separately from reservations and stale attempts', async () => {
  const orders = ['implement', 'review', 'review', 'review'].map((kind, i) => ({
    kind, state: 'claimed', open: true, order_id: 'job-' + i, repository: repo,
    issue: i + 1, assignee: 'agent-' + i, review_round: null, pull_request: null,
  }));
  const rows = [
    { order_id: 'job-0', attempt: 1, state: 'running', liveness: 'active', execution_started_at: time },
    { order_id: 'job-1', attempt: 1, state: 'claimed', liveness: 'active', execution_started_at: null },
    { order_id: 'job-2', attempt: 1, state: 'running', liveness: 'stale', execution_started_at: time },
  ];
  const { dom, doc } = openOrders({ source: 'available', observed_at: time, orders, truncated: false,
    attempt_evidence: { available: true, rows, activeCounts: { work: 1, review: 0, total: 1 } } });
  try {
    await waitFor(() => text(doc, 'workload-groups').includes('agent-3'), 'execution evidence');
    assert.match(text(doc, 'working-orders'), /Working lane.*1 running.*running verified/s);
    assert.match(text(doc, 'review-orders'), /Review lane.*0 running.*reserved.*stale.*execution unknown/s);
  } finally { dom.window.close(); }
});

test('COLONY-201-1: default floor and separate progress', async () => {
  const { dom, doc } = openDom();
  try {
    assert.equal(doc.querySelector('[data-view="floor"]').hidden, false);
    assert.equal(doc.querySelector('[data-view="track"]').hidden, true);
    await waitFor(() => /unavailable/i.test(text(doc, 'colony-work-status')), 'missing workload');
    assert.match(text(doc, 'colony-approve'), /unavailable/i);
    assert.equal(doc.querySelectorAll('#colony-workers [data-order]').length, 0);
    assert.equal(doc.querySelectorAll('#colony-workers .colony-lane').length, 8);
    doc.querySelector('[data-go="track"]').click();
    assert.equal(doc.querySelector('[data-view="track"]').hidden, false);
    assert.equal(doc.querySelector('[data-view="floor"]').hidden, true);
    assert.ok(doc.querySelector('[data-view="track"] #overview-milestones'));
  } finally { dom.window.close(); }
});

test('COLONY-201-2: verified execution and stable cards', async () => {
  const orders = ['implement', 'review', 'review', 'implement'].map((kind, i) => ({
    kind, state: 'claimed', open: i !== 3, order_id: 'job-' + i, repository: repo,
    issue: i + 1, assignee: 'agent-' + i, pull_request: null, review_round: null,
  }));
  const rows = orders.map((order, i) => ({
    order_id: order.order_id, attempt: 1,
    state: i === 1 ? 'claimed' : 'running',
    liveness: i === 2 ? 'stale' : 'active', execution_started_at: time,
  }));
  const page = { source: 'available', observed_at: time, orders, truncated: false,
    attempt_evidence: { available: true, rows, activeCounts: { work: 2, review: 0 } } };
  const { dom, doc, advance } = openDom(url => new URL(String(url)).pathname === '/api/work-orders' ? reply(page) : defaults(url), true);
  try {
    await waitFor(() => doc.querySelector('#colony-workers [data-order="job-0"]'), 'worker card');
    const card = doc.querySelector('[data-order="job-0"]');
    assert.equal(card.dataset.execution, 'running');
    assert.equal(doc.querySelector('[data-order="job-1"]').dataset.execution, 'reserved');
    assert.equal(doc.querySelector('[data-order="job-2"]').dataset.execution, 'stale');
    assert.equal(doc.querySelector('[data-order="job-3"]'), null);
    assert.equal(doc.querySelector('#colony-workers').children.length, 8);
    const satellite = () => doc.querySelector('#colony-repositories .colony-satellites span');
    await waitFor(() => satellite()?.textContent === 'agent-0', 'orbiting agent');
    rows[0].liveness = 'stale';
    advance(60_001);
    await waitFor(() => card.dataset.execution === 'stale', 'stale refreshed card');
    assert.equal(doc.querySelector('[data-order="job-0"]'), card);
    assert.equal(satellite(), null);
  } finally { dom.window.close(); }
});

test('COLONY-201-3: partial repository counts', async () => {
  const { dom, doc } = openDom(url => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/github/project') {
      if (parsed.searchParams.get('repo') === other) return reply({}, false);
      return reply({ repo, partial: true, fetchedAt: time, pullRequests: [{ number: 1, title: attack }], issues: [] });
    }
    return defaults(url);
  });
  try {
    await waitFor(() => text(doc, 'colony-repositories').includes('1+ open PR'), 'partial PR count');
    assert.match(text(doc, 'colony-repositories'), /PR count unknown/i);
    assert.equal(doc.querySelector('#overview-attack'), null);
  } finally { dom.window.close(); }
});

test('COLONY-201-4: conflicting attempt and missing agent evidence stay unknown', async () => {
  const order = { kind: 'implement', state: 'claimed', open: true, order_id: 'job-identity',
    repository: repo, issue: 5, assignee: 'worker', pull_request: null };
  const row = { order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active',
    execution_started_at: time, assignee: 'other-worker' };
  const { dom, doc } = openDom(url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/work-orders') return reply({ source: 'available', observed_at: time, orders: [order], truncated: false,
      attempt_evidence: { available: true, rows: [row] } });
    if (path === '/api/agents') return reply({ complete: true, agents: [{ id: 'agent', name: 'worker',
      state: 'idle', harness: 'cli', last_seen: time, order_id: order.order_id, sources: ['agent-registry'] }] });
    return defaults(url);
  });
  try {
    await waitFor(() => doc.querySelector('[data-order="job-identity"]') && text(doc, 'colony-local').includes('worker'), 'observations');
    assert.equal(doc.querySelector('[data-order="job-identity"]').dataset.execution, 'unknown');
    assert.match(text(doc, 'colony-local'), /Activity unknown/);
    assert.notEqual(doc.querySelector('#colony-local .colony-agent').dataset.activity, 'running');
    assert.doesNotMatch(text(doc, 'colony-local'), /Running verified|idle/);
  } finally { dom.window.close(); }
});

test('LANE-222: Track counts only open verified orders and discloses withheld coverage', async () => {
  const orders = ['claimed', 'done', 'claimed', 'waiting'].map((state, i) => ({
    kind: 'implement', state, open: i !== 1, order_id: 'order-' + i,
    repository: i === 2 ? null : repo, repository_withheld: i === 2,
    issue: i + 1, assignee: 'worker-' + i, pull_request: null, review_round: null,
  }));
  const rows = orders.slice(0, 2).map(order => ({
    order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active', execution_started_at: time,
  }));
  const { dom, doc } = openOrders({ source: 'available', observed_at: time, orders, truncated: false,
    attempt_evidence: { available: true, rows, activeCounts: { work: 2, review: 0 } } });
  try {
    await waitFor(() => text(doc, 'workload-groups').includes('worker-3'), 'lane counts');
    assert.match(text(doc, 'working-orders'), /1 running.*permitted repositories/);
    assert.doesNotMatch(text(doc, 'working-orders'), /2 running/);
    assert.match(text(doc, 'colony-queue'), /Waiting/);
    await waitFor(() => text(doc, 'colony-repositories').includes('1 waiting'), 'waiting repository count');
    assert.match(text(doc, 'colony-work-status'), /1\+ verified running/);
  } finally { dom.window.close(); }
});


test('AGENTS-217-4: Colony shows presence separately from activity', async () => {
  const { dom, doc } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/agents') return reply({ complete: true, agents: [
      { id: 'one', name: 'first', online: true, state: 'unknown' },
      { id: 'two', name: 'second', online: false, state: 'offline' },
    ] });
    return defaults(url);
  });
  try {
    await waitFor(() => text(doc, 'colony-local').includes('first'), 'agent presence');
    const cards = [...doc.querySelectorAll('#colony-local .colony-agent')];
    assert.match(cards[0].textContent, /Online/);
    assert.match(cards[0].textContent, /Activity unknown/);
    assert.match(cards[1].textContent, /Offline/);
  } finally { dom.window.close(); }
});
