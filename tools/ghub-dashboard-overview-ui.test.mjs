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

test('ARTBOARD-1: repository links and verified orbiting agents', async () => {
  const order = { kind: 'implement', state: 'claimed', open: true, order_id: 'orbit-job', repository: repo, issue: 5, assignee: 'worker' };
  const row = { order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active', execution_started_at: time };
  const { dom, doc } = openDom(url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/work-orders') return reply({ source: 'available', observed_at: time, orders: [order], truncated: false, attempt_evidence: { available: true, rows: [row] } });
    return defaults(url);
  });
  try {
    await waitFor(() => doc.querySelector('.colony-repo[data-active="true"]'), 'active repo');
    const card = doc.querySelector('.colony-repo[data-active="true"]');
    assert.equal(card.querySelector('h3 a')?.href, 'https://github.com/' + repo);
    assert.equal(card.querySelector('.colony-satellite')?.textContent, 'worker');
  } finally { dom.window.close(); }
});

test('ARTBOARD-2: worklane contains CLI and reviewer assignments are grouped by identity', async () => {
  const orders = [1, 2].map(i => ({ kind: 'review', state: 'claimed', open: true, order_id: 'review-' + i, repository: repo, pull_request: i, assignee: 'reviewer' }));
  const rows = orders.map(order => ({ order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active', execution_started_at: time }));
  const { dom, doc } = openDom(url => new URL(String(url)).pathname === '/api/work-orders'
    ? reply({ source: 'available', observed_at: time, orders, truncated: false, attempt_evidence: { available: true, rows } }) : defaults(url));
  try {
    await waitFor(() => doc.querySelector('[data-order="review-2"]'), 'review assignments');
    assert.equal(doc.querySelectorAll('#colony-reviewers .colony-reviewer').length, 1);
    assert.equal(doc.querySelectorAll('#colony-reviewers .colony-reviewer [data-order]').length, 2);
    assert.equal(doc.querySelector('[aria-labelledby="colony-work-title"]').contains(doc.getElementById('colony-local')), true);
  } finally { dom.window.close(); }
});

test('ARTBOARD-3: configured reviewer roster and observed intent requests', async () => {
  const { dom, doc } = openDom(url => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/work-orders') return reply({ source: 'available', observed_at: time, orders: [], truncated: false, reviewer_roster: { agents: ['reviewer-a', 'reviewer-b'], observed_at: time } });
    if (parsed.pathname === '/api/github/project') return reply({ repo: parsed.searchParams.get('repo'), fetchedAt: time, partial: false, pullRequests: [], issues: [{ number: 7, title: 'Review intent', intentApprovalRequested: true }] });
    return defaults(url);
  });
  try {
    await waitFor(() => text(doc, 'colony-review-roster').includes('reviewer-a'), 'review roster');
    assert.match(text(doc, 'colony-review-roster'), /reviewer-a/);
    await waitFor(() => doc.querySelector('#colony-approve a'), 'intent approval link');
    assert.equal(doc.querySelector('#colony-approve a').href, 'https://github.com/' + repo + '/issues/7');
  } finally { dom.window.close(); }
});

test('ARTBOARD-4: selected CLI identities use their exact registration and host group', async () => {
  const agents = [{id:'old',name:'old',online:false},{id:'live',name:'live',online:true,harness:'codex'},{id:'remote',name:'remote',online:true,harness:'goose'}];
  const cli_agents = [{name:'Coda',group:'local',registration:'live'},{name:'Vesta',group:'remote',registration:'remote'}];
  const {dom,doc} = openDom(url => new URL(String(url)).pathname === '/api/agents'
    ? reply({agents,cli_agents,complete:true}) : defaults(url));
  try {
    await waitFor(() => text(doc,'colony-remote').includes('Vesta'),'remote CLI card');
    assert.equal(doc.querySelectorAll('#colony-local .colony-agent').length,1);
    assert.match(text(doc,'colony-local'),/Coda/);
    assert.match(text(doc,'colony-remote'),/Activity unknown/);
  } finally {dom.window.close();}
});

test('ARTBOARD-11: a CLI card shows its own report and says when it is old', async () => {
  const agents = [{id:'live',name:'live',online:true},{id:'remote',name:'remote',online:true}];
  const cli_agents = [{name:'Coda',group:'local',registration:'live'},{name:'Vesta',group:'remote',registration:'remote'}];
  const reports = {
    live: {at: new Date(Date.now() - 4 * 60_000).toISOString(), state:'working', activity:'Drafting the intent', repo:null, issue:null, pr:null},
    remote: {at: new Date(Date.now() - 5 * 3600_000).toISOString(), state:'working', activity:'Old task', repo:null, issue:null, pr:null},
  };
  const {dom,doc} = openDom(url => new URL(String(url)).pathname === '/api/agents'
    ? reply({agents,cli_agents,reports,complete:true}) : defaults(url));
  try {
    await waitFor(() => text(doc,'colony-local').includes('Drafting'),'local report');
    assert.match(text(doc,'colony-local'),/Working · Drafting the intent/);
    assert.match(text(doc,'colony-local'),/reported 4m ago/);
    assert.equal(doc.querySelector('#colony-local .colony-agent').dataset.activity,'reported-working');
    assert.match(text(doc,'colony-remote'),/No report for 5h/);
    assert.doesNotMatch(text(doc,'colony-remote'),/Working/);
    assert.equal(doc.querySelector('#colony-remote .colony-agent').dataset.activity,'unknown');
    assert.doesNotMatch(text(doc,'colony-local'),/Running verified/);
  } finally {dom.window.close();}
});

test('ARTBOARD-12: fresh mesh activity wins over an older self report and stale activity says so', async () => {
  const at = ms => new Date(Date.now() - ms).toISOString();
  const activity = {code:'pr_opened', state:'working', observed_at:at(10_000), freshness:'fresh', repo:'o/garden-hub', issue:null, pr:9};
  const agents = [{id:'live',name:'live',online:true,activity},
    {id:'remote',name:'remote',online:true,activity:{...activity, freshness:'stale', observed_at:at(6 * 60_000)}}];
  const cli_agents = [{name:'Coda',group:'local',registration:'live'},{name:'Vesta',group:'remote',registration:'remote'}];
  const reports = {live:{at:at(30 * 60_000), state:'waiting', activity:'Old words', repo:null, issue:null, pr:null}};
  const {dom,doc} = openDom(url => new URL(String(url)).pathname === '/api/agents'
    ? reply({agents,cli_agents,reports,complete:true}) : defaults(url));
  try {
    await waitFor(() => text(doc,'colony-local').includes('PR opened'),'mesh activity');
    assert.match(text(doc,'colony-local'),/Working · PR opened · garden-hub PR#9/);
    assert.doesNotMatch(text(doc,'colony-local'),/Old words/);
    assert.equal(doc.querySelector('#colony-local .colony-agent').dataset.activity,'reported-working');
    assert.match(text(doc,'colony-remote'),/No report for 6m/);
    assert.equal(doc.querySelector('#colony-remote .colony-agent').dataset.activity,'unknown');
  } finally {dom.window.close();}
});

test('ARTBOARD-5: review stack is compact and a reviewer moves between lanes on a fast refresh', async () => {
  const orders = Array.from({length: 8}, (_, i) => ({kind:'review',state:'open',open:true,order_id:'queued-'+i,repository:repo,pull_request:173+i,assignee:null}));
  const page = {source:'available',observed_at:time,orders,truncated:false,reviewer_roster:{agents:['reviewer-a'],observed_at:time},attempt_evidence:{available:true,rows:[]}};
  const calls = {work:0,agents:0,queue:0};
  const {dom,doc,advance} = openDom(url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/work-orders') {calls.work++; return reply(page);}
    if (path === '/api/agents') {calls.agents++; return reply({agents:[],complete:true});}
    if (path === '/api/queue') calls.queue++;
    return defaults(url);
  },true);
  try {
    await waitFor(() => doc.querySelector('#colony-review-roster .colony-reviewer'),'waiting reviewer');
    const avatar = doc.querySelector('#colony-review-roster .colony-reviewer');
    assert.equal(doc.querySelectorAll('#colony-review-queue [data-order]:not([hidden])').length,6);
    assert.match(text(doc,'colony-review-queue'),/PR#173/);
    assert.match(text(doc,'colony-review-queue-count'),/8/);
    assert.match(text(doc,'colony-review-queue'),/\+2 more/);
    orders[0].state = 'claimed'; orders[0].assignee = 'reviewer-a';
    page.attempt_evidence.rows.push({order_id:'queued-0',is_current:1,state:'running',liveness:'active',execution_started_at:time});
    const initial = {...calls};
    advance(5001);
    await waitFor(() => doc.querySelector('#colony-reviewers .colony-reviewer') === avatar,'same reviewer moves');
    assert.equal(calls.work,initial.work+1);
    assert.equal(calls.agents,initial.agents);
    assert.equal(calls.queue,initial.queue);
    assert.match(avatar.textContent,/PR#173/);
    advance(5001);
    await waitFor(() => calls.agents === initial.agents+1,'independent agent poll');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    const stopped = {...calls};
    advance(60001);
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(calls,stopped);
  } finally {dom.window.close();}
});

 test('ARTBOARD-6: work queue is compact and worker identities retain assigned orders', async () => {
  const orders = Array.from({length:8}, (_,i)=>({kind:'implement',state:'open',open:true,order_id:'work-'+i,repository:repo,issue:20+i}));
  const page = {source:'available',observed_at:time,orders,truncated:false,worker_roster:{agents:['worker-a','worker-b'],observed_at:time},attempt_evidence:{available:true,rows:[]}};
  const {dom,doc,advance}=openDom(url=>new URL(String(url)).pathname==='/api/work-orders'?reply(page):defaults(url),true);
  try {
    await waitFor(()=>doc.querySelector('#colony-worker-roster .colony-reviewer'),'waiting worker');
    const worker=doc.querySelector('#colony-worker-roster .colony-reviewer');
    assert.equal(doc.querySelectorAll('#colony-queue [data-order]:not([hidden])').length,6);
    assert.match(text(doc,'colony-work-queue-count'),/8/);
    orders[0].state='claimed'; orders[0].assignee='worker-a';
    page.attempt_evidence.rows.push({order_id:'work-0',state:'running',liveness:'active',is_current:1,execution_started_at:time});
    advance(5001);
    await waitFor(()=>doc.querySelector('#colony-workers [data-order="work-0"]'),'order taken');
    assert.equal(worker.isConnected,false);
    assert.equal(doc.querySelector('#colony-workers [data-order="work-0"] strong').textContent,'worker-a');
  } finally {dom.window.close();}
});

test('ARTBOARD-7: a refresh keeps the globe, satellite and reviewer nodes', async () => {
  const order = { kind: 'implement', state: 'claimed', open: true, order_id: 'keep-job', repository: repo, issue: 5, assignee: 'worker' };
  const row = { order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active', execution_started_at: time };
  const { dom, doc, advance } = openDom(url => new URL(String(url)).pathname === '/api/work-orders'
    ? reply({ source: 'available', observed_at: time, orders: [order], truncated: false, reviewer_roster: { agents: ['reviewer-a'], observed_at: time }, attempt_evidence: { available: true, rows: [row] } })
    : defaults(url), true);
  try {
    await waitFor(() => doc.querySelector('.colony-satellite') && doc.querySelector('#colony-review-roster .colony-reviewer'), 'first render');
    const nodes = ['.colony-globe', '.colony-satellite', '#colony-review-roster .colony-reviewer', '#colony-workers [data-order]'];
    const before = nodes.map(selector => doc.querySelector(selector));
    assert.equal(before[0].querySelectorAll('i').length, 64);
    advance(5001);
    await new Promise(resolve => setTimeout(resolve, 20));
    nodes.forEach((selector, i) => assert.equal(doc.querySelector(selector), before[i], selector));
  } finally { dom.window.close(); }
});

test('ARTBOARD-8: motion is on by default and the button turns it off', async () => {
  const { dom, doc } = openDom();
  try {
    const floor = doc.querySelector('[data-view="floor"]');
    const button = doc.getElementById('colony-motion');
    assert.equal(floor.dataset.motion, 'on');
    button.click();
    assert.equal(floor.dataset.motion, 'off');
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    button.click();
    assert.equal(floor.dataset.motion, 'on');
  } finally { dom.window.close(); }
});

test('ARTBOARD-9: a repository without attempt evidence reads as unknown, not idle', async () => {
  for (const available of [false, true]) {
    const { dom, doc } = openDom(url => new URL(String(url)).pathname === '/api/work-orders'
      ? reply({ source: 'available', observed_at: time, orders: [], truncated: false, attempt_evidence: { available, rows: [] } })
      : defaults(url));
    try {
      await waitFor(() => doc.querySelector('.colony-repo') && text(doc, 'colony-work-status').includes('open orders'), 'repositories');
      const card = doc.querySelector('.colony-repo');
      assert.equal(card.dataset.active, available ? 'false' : 'unknown');
      assert.equal(card.querySelector('.colony-none').textContent, available ? 'no agent on it' : 'agent activity unknown');
    } finally { dom.window.close(); }
  }
});

test('ARTBOARD-10: a pull request without a fresh review verdict is shown as unknown', async () => {
  const order = { kind: 'implement', state: 'claimed', open: true, order_id: 'pr-job', repository: repo, issue: 5, pull_request: 9, assignee: 'worker' };
  const row = { order_id: order.order_id, is_current: 1, state: 'running', liveness: 'active', execution_started_at: time };
  const { dom, doc } = openDom(url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/work-orders') return reply({ source: 'available', observed_at: time, orders: [order], truncated: false, attempt_evidence: { available: true, rows: [row] } });
    if (path === '/api/github/review-state') return reply({}, false);
    return defaults(url);
  });
  try {
    await waitFor(() => doc.querySelector('#colony-workers [data-order="pr-job"]'), 'held order');
    const card = doc.querySelector('#colony-workers [data-order="pr-job"]');
    assert.equal(card.dataset.k, 'unverified');
    assert.match(card.textContent, /review unknown/);
  } finally { dom.window.close(); }
});

test('ARTBOARD-13: a card at work is animated and the motion switch still stops it', () => {
  const css = readFileSync(new URL('../dashboard/styles.css', import.meta.url), 'utf8');
  for (const state of ['reported-working', 'running']) {
    const card = '.colony-agent[data-activity="' + state + '"]';
    for (const part of ['', '::before', '::after']) {
      const rule = css.split('\n').find(line => line.includes(card + part + ',') || line.includes(card + part + ' {'));
      const name = /animation: (colony-(?:glow|load|turn)) /.exec(rule ?? '')?.[1];
      assert.ok(name, card + part);
      assert.ok(css.includes('@keyframes ' + name + ' '), 'missing keyframes ' + name);
    }
  }
  // The switch must reach the card itself and both of its pseudo-elements.
  const off = '.colony-floor[data-motion="off"] ';
  assert.ok(css.includes(off + '*, ' + off + '*::before, ' + off + '*::after { animation: none !important;'));
});

test('ARTBOARD-13b: the Motion button, not the device setting, decides whether the floor moves', () => {
  const css = readFileSync(new URL('../dashboard/styles.css', import.meta.url), 'utf8');
  // Only a reduced-motion rule that reaches the colony floor counts; rules elsewhere are fine.
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  for (let at = stripped.indexOf('@media'); at !== -1; at = stripped.indexOf('@media', at + 1)) {
    const open = stripped.indexOf('{', at);
    let depth = 0, end = open;
    for (; end < stripped.length; end++) {
      if (stripped[end] === '{') depth++;
      else if (stripped[end] === '}' && --depth === 0) break;
    }
    if (/prefers-reduced-motion(?!\s*:\s*no-preference)/.test(stripped.slice(at, open))) blocks.push(stripped.slice(open, end + 1));
  }
  // A selector reaches the floor when it names the floor, a colony part or the motion switch,
  // or its last compound is universal or a root element (so it matches inside the floor).
  const floorClasses = new Set();
  for (const rule of stripped.matchAll(/([^{}]+)\{/g)) {
    for (const part of rule[1].split(',')) {
      if (/colony-/.test(part)) for (const c of part.matchAll(/\.([\w-]+)/g)) floorClasses.add(c[1]);
    }
  }
  // Classes and ids of the floor section and everything around it in the page.
  const pageNames = new Set();
  const page = new JSDOM(readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8')).window.document;
  for (let el = page.querySelector('.colony-floor'); el; el = el.parentElement) {
    if (el.id) pageNames.add(el.id);
    el.classList.forEach(c => pageNames.add(c));
  }
  // The floor's own element also carries other classes (such as .surface); a rule on them reaches the floor.
  page.querySelector('.colony-floor')?.classList.forEach(c => floorClasses.add(c));
  const reaches = selector => selector.split(',').some(part => {
    const text = part.trim();
    if (/colony-|data-motion/.test(text)) return true;
    const strip = c => c.replace(/::?[\w-]+(\([^)]*\))?/g, '').replace(/\[[^\]]*\]/g, '');
    const compounds = text.split(/[\s>+~]+/).filter(Boolean).map(strip);
    const last = compounds.pop() ?? '';
    // Every earlier compound must be able to hold, or sit beside, a floor element.
    for (const c of compounds) {
      const named = [...c.matchAll(/[.#]([\w-]+)/g)].map(m => m[1]);
      if (named.length && !named.some(n => floorClasses.has(n) || pageNames.has(n))) return false;
    }
    // A bare type or universal compound can match inside the floor.
    if (!/[.#]/.test(last)) return true;
    // A class counts unless it never appears in a floor rule.
    return [...last.matchAll(/\.([\w-]+)/g)].some(c => floorClasses.has(c[1]));
  });
  // A declaration removes motion when it sets none or a zero time (vendor prefix allowed).
  const stopsMotion = decls => decls.split(';').some(decl => {
    const m = /^\s*(?:-\w+-)?(animation|transition)(-[\w-]+)?\s*:\s*([^!]*)/.exec(decl);
    if (!m) return false;
    const [, , longhand, value] = m;
    if (!longhand) {
      if (/\bnone\b/.test(value)) return true;
      // Any time token in the shorthand at most 1ms is a reset (the first is the duration).
      const times = [...value.matchAll(/(?:^|\s)(\d*\.?\d+)(m?s)(?=\s|,|$)/g)];
      return times.length > 0 && Number(times[0][1]) * (times[0][2] === 's' ? 1000 : 1) <= 1;
    }
    if (longhand === '-iteration-count') return value.split(',').every(v => /^\s*0(?:\.0+)?\s*$/.test(v));
    if (longhand === '-name' || longhand === '-property') return /^\s*none\s*$/.test(value);
    if (longhand === '-duration') {
      // Zero, or a reset so short (at most 1ms) that nothing visibly moves.
      return value.split(',').every(v => {
        const t = /^\s*([\d.]+)(m?s)\s*$/.exec(v);
        return t ? Number(t[1]) * (t[2] === 's' ? 1000 : 1) <= 0.01 : false;
      });
    }
    if (longhand === '-play-state') return /^\s*paused\s*$/.test(value);
    return false;
  });
  for (const body of blocks) {
    const inner = body.slice(1, -1);
    for (const rule of inner.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      assert.ok(!(reaches(rule[1]) && stopsMotion(rule[2])), 'a device setting must not stop the floor; the Motion button does: ' + rule[1].trim());
    }
  }
  assert.ok(/\.colony-floor\[\s*data-motion\s*=\s*["']?off["']?\s*\]\s*\*[^{]*\{[^}]*animation\s*:\s*none/.test(stripped), 'the Motion button switch must reach the floor');
});

test('ARTBOARD-14: a held work lane names its provider and an unknown one says nothing', async () => {
  const orders = ['known', 'unknown'].map((id, i) => ({ kind: 'implement', state: 'claimed', open: true, order_id: id, repository: repo, issue: i + 1, assignee: 'worker' }));
  const { dom, doc } = openDom(url => new URL(String(url)).pathname === '/api/work-orders'
    ? reply({ source: 'available', observed_at: time, orders, truncated: false, lane_providers: { known: { provider: 'kiro', model: 'auto' } } })
    : defaults(url));
  try {
    await waitFor(() => doc.querySelector('[data-order="unknown"]'), 'lane cards');
    assert.equal(doc.querySelector('#colony-workers [data-order="known"] .colony-provider')?.textContent, 'kiro');
    assert.equal(doc.querySelector('#colony-workers [data-order="known"] .colony-provider')?.title, 'Model auto');
    assert.equal(doc.querySelector('#colony-workers [data-order="unknown"] .colony-provider')?.textContent, '');
  } finally { dom.window.close(); }
});

test('ARTBOARD-15: a link that leaves the dashboard opens a new tab, a page anchor does not', async () => {
  const { dom, doc } = openDom();
  try {
    await waitFor(() => doc.getElementById('colony-approve'), 'approve panel');
    doc.addEventListener('click', event => event.preventDefault());
    const click = href => {
      const link = doc.createElement('a');
      link.setAttribute('href', href);
      link.textContent = 'Open to approve';
      doc.getElementById('colony-approve').append(link);
      link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      return link;
    };
    const away = click('https://github.com/' + repo + '/issues/1');
    assert.equal(away.target, '_blank');
    assert.equal(away.rel, 'noopener noreferrer');
    assert.equal(click('#order-abc').target, '');
  } finally { dom.window.close(); }
});

test('ARTBOARD-17: the worklane draws one square per configured slot, eight when the layout is unknown', async () => {
  for (const [extra, expected] of [[{ lane_slots: 10 }, 10], [{}, 8]]) {
    const body = { source: 'available', observed_at: new Date().toISOString(), orders: [], truncated: false, ...extra };
    const { dom, doc } = openDom(url => new URL(String(url)).pathname === '/api/work-orders' ? reply(body) : defaults(url));
    try {
      await waitFor(() => doc.querySelectorAll('#colony-workers .colony-slot').length === expected, 'slots ' + expected);
    } finally { dom.window.close(); }
  }
});

test('ARTBOARD-16: the floor is compact by default and the view button switches and remembers it', async () => {
  const { dom, doc } = openDom();
  try {
    const button = doc.getElementById('colony-view');
    assert.equal(doc.body.classList.contains('compact'), true);
    assert.equal(button.textContent, 'View: compact');
    button.click();
    assert.equal(doc.body.classList.contains('compact'), false);
    assert.equal(button.textContent, 'View: full');
    assert.equal(dom.window.localStorage.getItem('colony-view'), 'full');
    button.click();
    assert.equal(doc.body.classList.contains('compact'), true);
    assert.equal(dom.window.localStorage.getItem('colony-view'), 'compact');
  } finally { dom.window.close(); }
});

test('STANDALONE-240-3 absent integrations hide lanes and approvals but retain repositories and agents', async () => {
  const { dom, doc } = openDom(url => {
    if (new URL(String(url)).pathname === '/api/github/repos') return reply({ repositories: [repo], integrations: { approvals: false, lanes: false } });
    return defaults(url);
  });
  try {
    await waitFor(() => doc.querySelector('#colony-repositories a')?.getAttribute('href') === 'https://github.com/' + repo, 'repository');
    assert.equal(doc.querySelector('[aria-labelledby="colony-review-title"]').hidden, true);
    assert.equal(doc.querySelector('#colony-queue').closest('[data-lane-source]').hidden, true);
    assert.equal(doc.querySelector('#colony-approve').closest('[data-approval-source]').hidden, true);
    assert.equal(doc.querySelector('.colony-cli').closest('[hidden]'), null);
    assert.equal(doc.querySelector('[aria-labelledby="workload-heading"]').hidden, true);
  } finally { dom.window.close(); }
});
