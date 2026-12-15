// Isolated DOM tests for the slice 2 interface; no live GitHub calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const ATTACK = '<img id="ui-attack" src=x onerror="window.uiAttack=true">';
const REPO = 'example/project';
const OTHER = 'example/other';
const HEAD = 'a'.repeat(40);
const TIME = '2026-12-01T12:00:00.000Z';
const eventPage = { source: 'available', events: [{ ts: TIME, type: 'started', agent: 'Agent', project: 'Project' }], next: 'next-event' };
const workPage = { source: 'available', works: [{ repository: 'Project', issue: 3, reason: 'Review', pr_url: null, updated_at: TIME }], next: 'next-work' };
const data = {
  repo: REPO, fetchedAt: TIME, partial: false,
  issues: [{ number: 12, title: ATTACK, state: 'open' }],
  pullRequests: [{ number: 13, title: `PR ${ATTACK}`, state: 'open' }],
};
const reviewData = {
  repo: REPO, number: 13, title: `PR ${ATTACK}`, body: 'Description', state: 'open',
  head: HEAD, base: 'b'.repeat(40), reviews: [{ author: 'Reviewer', state: 'APPROVED', commit: HEAD, matchesHead: true, body: ATTACK }],
  reviewsPartial: false, diff: `+ ${ATTACK}`, diffAvailable: true, diffTruncated: false,
  headChanged: false, baseChanged: false, intent: { status: 'available', sourcePath: 'openspec/changes/example/intent.md', head: HEAD, text: ATTACK, truncated: false },
  complete: true, incompleteReasons: [], fetchedAt: TIME,
};

function reply(value, ok = true) { return { ok, json: async () => value }; }
function defaultFetch(url) {
  const parsed = new URL(String(url), 'http://127.0.0.1');
  if (parsed.pathname === '/api/events') return reply(parsed.searchParams.has('cursor') ? { ...eventPage, events: [{ ...eventPage.events[0], type: 'finished' }], next: null } : eventPage);
  if (parsed.pathname === '/api/works') return reply(parsed.searchParams.has('cursor') ? { ...workPage, works: [{ ...workPage.works[0], issue: 4 }], next: null } : workPage);
  if (parsed.pathname === '/api/github/repos') return reply({ repositories: [REPO, OTHER] });
  if (parsed.pathname === '/api/github/project') return reply(data);
  if (parsed.pathname === '/api/github/review') return reply(reviewData);
  throw new Error(`unexpected request: ${parsed.pathname}`);
}
function openDom(handler = defaultFetch) {
  const errors = [];
  const console = new VirtualConsole();
  console.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole: console });
  let now = 1000, nextTimer = 1, visibility = 'visible';
  const timers = new Map();
  Object.defineProperty(dom.window.performance, 'now', { value: () => now });
  Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => visibility });
  const arm = (callback, milliseconds, repeat) => {
    const id = nextTimer++;
    timers.set(id, { callback, due: now + milliseconds, repeat });
    return id;
  };
  dom.window.setTimeout = (callback, milliseconds) => arm(callback, milliseconds, false);
  dom.window.setInterval = (callback, milliseconds) => arm(callback, milliseconds, milliseconds);
  dom.window.clearTimeout = dom.window.clearInterval = id => timers.delete(id);
  dom.window.fetch = async (url, options) => handler(url, options);
  dom.window.eval(script);
  const tick = () => {
    for (const [id, timer] of [...timers]) {
      if (!timers.has(id) || timer.due > now) continue;
      if (timer.repeat) timer.due = now + timer.repeat; else timers.delete(id);
      timer.callback();
    }
  };
  return {
    dom, doc: dom.window.document, errors, advance: ms => { now += ms; }, tick,
    setVisibility: value => { visibility = value; dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); },
  };
}
async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}
function click(doc, selector) {
  const node = doc.querySelector(selector);
  assert.ok(node, `missing ${selector}`);
  node.click();
  return node;
}
function text(doc, selector) {
  const node = doc.querySelector(selector);
  assert.ok(node, `missing ${selector}`);
  return node.textContent;
}
function change(win, node) { node.dispatchEvent(new win.Event('change', { bubbles: true })); }

test('automatic GitHub view refresh waits ten minutes and manual refresh remains available after one', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    let calls = 0;
    const { dom, doc, advance, tick } = openDom((url, options) => {
      if (new URL(String(url)).pathname === '/api/github/' + target) calls++;
      return defaultFetch(url, options);
    });
    try {
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      advance(60_001); tick();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(calls, 1, 'an open view must not auto-refresh after one minute');
      click(doc, target === 'project' ? '#githubProjectRefresh' : '#githubReviewRefresh');
      await waitFor(() => calls === 2, 'manual refresh after one minute');
      advance(599_999); tick();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(calls, 2, 'manual refresh must start a new ten-minute interval');
      advance(2); tick();
      await waitFor(() => calls === 3, 'automatic refresh after ten minutes');
    } finally { dom.window.close(); }
  });
});

test('a hung GitHub view times out, can recover, and ignores the late response', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    let calls = 0, release;
    const pending = new Promise(resolve => { release = resolve; });
    const { dom, doc, advance, tick } = openDom((url, options) => {
      if (new URL(String(url)).pathname !== '/api/github/' + target) return defaultFetch(url, options);
      calls++;
      if (calls === 2) return pending; // Deliberately ignores AbortSignal to test late responses.
      if (calls === 3 && target === 'project') return reply({ ...data, issues: [{ number: 20, title: 'Fresh result', state: 'open' }] });
      if (calls === 3) return reply({ ...reviewData, title: 'Fresh result' });
      return defaultFetch(url, options);
    });
    try {
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      const prefix = target === 'project' ? 'githubProject' : 'githubReview';
      const content = target === 'project' ? '#githubProjectItems' : '#githubReviewContent';
      advance(60_001); click(doc, '#' + prefix + 'Refresh');
      await waitFor(() => calls === 2, 'hung refresh');
      advance(70_001); tick();
      await waitFor(() => /failed.*stale/i.test(text(doc, '#' + prefix + 'Status')), 'timeout stale state');
      click(doc, '#' + prefix + 'Refresh');
      await waitFor(() => calls === 3 && text(doc, content).includes('Fresh result'), 'recovered refresh');
      const old = target === 'project' ? { ...data, issues: [{ number: 21, title: 'Late result', state: 'open' }] }
        : { ...reviewData, title: 'Late result' };
      release(reply(old));
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.match(text(doc, content), /Fresh result/);
      assert.doesNotMatch(text(doc, content), /Late result/);
    } finally { release(reply(target === 'project' ? data : reviewData)); dom.window.close(); }
  });
});

// A positive fixture control: existing events/work remain real paginated views.
test('UI fixture control preserves both paginated event and work feeds', async () => {
  const { dom, doc, errors } = openDom();
  try {
    await waitFor(() => doc.querySelectorAll('#events-body tr').length === 1 && doc.querySelectorAll('#works-body tr').length === 1, 'first pages');
    click(doc, '#events-more'); click(doc, '#works-more');
    await waitFor(() => doc.querySelectorAll('#events-body tr').length === 2 && doc.querySelectorAll('#works-body tr').length === 2, 'second pages');
    assert.match(text(doc, '#events-body'), /started/);
    assert.match(text(doc, '#events-body'), /finished/);
    assert.match(text(doc, '#works-body'), /3/);
    assert.match(text(doc, '#works-body'), /4/);
    assert.equal(errors.length, 0);
  } finally { dom.window.close(); }
});

test('Project and Review render untrusted strings as inert text with provenance', async () => {
  const { dom, doc, errors } = openDom();
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('#githubProjectItems')?.textContent.includes(ATTACK), 'Project data');
    assert.equal(doc.querySelector('#ui-attack'), null);
    assert.equal(dom.window.uiAttack, undefined);
    assert.match(text(doc, '#githubProjectItems'), /#12/);
    click(doc, '[data-review-number="13"]');
    await waitFor(() => doc.querySelector('#githubReviewContent')?.textContent.includes(HEAD), 'Review data');
    assert.match(text(doc, '#githubReviewContent'), /openspec\/changes\/example\/intent\.md/);
    assert.match(text(doc, '#githubReviewContent'), /APPROVED/);
    assert.ok(text(doc, '#githubReviewContent').includes(ATTACK));
    assert.equal(doc.querySelector('#ui-attack'), null);
    assert.equal(dom.window.uiAttack, undefined);
    assert.equal(errors.length, 0);
  } finally { dom.window.close(); }
});

test('Project keeps pull requests before issues in a flat, compact workspace', async () => {
  const { dom, doc } = openDom();
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelectorAll('#githubProjectItems section').length === 2, 'Project columns');
    const columns = [...doc.querySelectorAll('#githubProjectItems section')];
    assert.equal(columns[0].querySelector('h2')?.textContent, 'Pull requests');
    assert.equal(columns[1].querySelector('h2')?.textContent, 'Issues');
    assert.ok(columns.every(section => !section.classList.contains('panel')), 'lists are flat, not raised cards');
    assert.ok(doc.querySelector('[data-view="project"] .page-heading .workspace-bar'), 'scope controls share the heading');
  } finally { dom.window.close(); }
});

test('Review places its no-approval warning before flat review content', async () => {
  const { dom, doc } = openDom();
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => doc.querySelector('#githubReviewContent section'), 'Review content');
    const notice = doc.querySelector('#githubReviewNotice'), content = doc.querySelector('#githubReviewContent');
    assert.ok(notice);
    assert.match(notice.textContent, /not a review or approval/i);
    assert.ok(notice.compareDocumentPosition(content) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok([...content.querySelectorAll('section')].every(section => !section.classList.contains('panel')));
  } finally { dom.window.close(); }
});

test('Project reports loading, empty, partial, stale and unavailable distinctly', async () => {
  let calls = 0, release;
  const delayed = new Promise(resolve => { release = resolve; });
  const { dom, doc, advance } = openDom(async (url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/github/project') return defaultFetch(url, options);
    calls++;
    if (calls === 1) return delayed;
    if (calls === 2) return reply({ ...data, partial: true });
    return reply({}, false);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => calls === 1, 'Project request');
    assert.match(text(doc, '#githubProjectStatus'), /loading/i);
    release(reply({ ...data, issues: [], pullRequests: [] }));
    await waitFor(() => /no (issues|open|items)/i.test(text(doc, '#githubProjectItems')), 'empty view');
    advance(60_001); click(doc, '#githubProjectRefresh');
    await waitFor(() => /partial/i.test(text(doc, '#githubProjectStatus')), 'partial state');
    advance(60_001); click(doc, '#githubProjectRefresh');
    await waitFor(() => /stale/i.test(text(doc, '#githubProjectStatus')), 'stale state');
    assert.ok(text(doc, '#githubProjectItems').includes(ATTACK), 'stale data must remain visible');
  } finally { dom.window.close(); }
  const second = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    return parsed.pathname === '/api/github/project' ? reply({}, false) : defaultFetch(url, options);
  });
  try {
    click(second.doc, '[data-go="project"]');
    await waitFor(() => /unavailable/i.test(text(second.doc, '#githubProjectStatus')), 'unavailable state');
  } finally { second.dom.window.close(); }
});

test('a delayed old repository response cannot replace the current selection', async () => {
  let release, firstRequested = false;
  const delayed = new Promise(resolve => { release = resolve; });
  const { dom, doc } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/github/project') return defaultFetch(url, options);
    if (parsed.searchParams.get('repo') === REPO) { firstRequested = true; return delayed; }
    return reply({ ...data, repo: OTHER, issues: [{ number: 99, title: 'Current selection', state: 'open' }], pullRequests: [] });
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => firstRequested, 'first selection request');
    const select = doc.querySelector('#githubRepo');
    assert.ok(select);
    select.value = OTHER; change(dom.window, select);
    await waitFor(() => doc.querySelector('#githubProjectItems')?.textContent.includes('Current selection'), 'new selection');
    release(reply(data));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.match(text(doc, '#githubProjectItems'), /Current selection/);
    assert.doesNotMatch(text(doc, '#githubProjectItems'), /#12/);
  } finally { dom.window.close(); }
});

test('Meeting and Shift identify the prototype snapshot', () => {
  const { dom, doc } = openDom();
  try {
    click(doc, '[data-go="meeting"]');
    assert.match(text(doc, '[data-view="meeting"]'), /prototype snapshot/i);
    click(doc, '[data-go="shift"]');
    assert.match(text(doc, '[data-view="shift"]'), /prototype snapshot/i);
  } finally { dom.window.close(); }
});

test('a delayed old Review cannot replace a newer selected pull request', async () => {
  let release, firstRequested = false;
  const delayed = new Promise(resolve => { release = resolve; });
  const { dom, doc } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname === '/api/github/project') return reply({ ...data, pullRequests: [
      { number: 13, title: 'Earlier', state: 'open' }, { number: 14, title: 'Later', state: 'open' },
    ] });
    if (parsed.pathname !== '/api/github/review') return defaultFetch(url, options);
    if (parsed.searchParams.get('number') === '13') { firstRequested = true; return delayed; }
    return reply({ ...reviewData, number: 14, title: 'Newer selection', head: 'b'.repeat(40) });
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'first PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => firstRequested, 'first Review request');
    click(doc, '[data-go="project"]');
    click(doc, '[data-review-number="14"]');
    await waitFor(() => doc.querySelector('#githubReviewContent')?.textContent.includes('Newer selection'), 'new Review selection');
    release(reply(reviewData));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.match(text(doc, '#githubReviewContent'), /Newer selection/);
    assert.doesNotMatch(text(doc, '#githubReviewContent'), /PR <img/);
  } finally { dom.window.close(); }
});

test('Review failure after success shows stale data and all UI requests are read-only', async () => {
  let reviewCalls = 0;
  const methods = [];
  const { dom, doc, advance } = openDom((url, options) => {
    methods.push((options?.method || 'GET').toUpperCase());
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname === '/api/github/review' && ++reviewCalls > 1) return reply({}, false);
    return defaultFetch(url, options);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => doc.querySelector('#githubReviewContent')?.textContent.includes(HEAD), 'Review');
    advance(60_001); click(doc, '#githubReviewRefresh');
    await waitFor(() => /stale/i.test(text(doc, '#githubReviewStatus')), 'stale Review');
    assert.ok(text(doc, '#githubReviewContent').includes(HEAD));
    assert.ok(methods.length >= 4);
    assert.ok(methods.every(method => method === 'GET'));
  } finally { dom.window.close(); }
});

test('Project re-entry refreshes overdue data and retains it as stale after a failure', async () => {
  let calls = 0;
  const { dom, doc, advance } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/github/project') return defaultFetch(url, options);
    return ++calls === 1 ? reply(data) : reply({}, false);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'initial Project');
    click(doc, '[data-go="floor"]');
    advance(600_001);
    click(doc, '[data-go="project"]');
    await waitFor(() => calls === 2, 'overdue Project refresh');
    await waitFor(() => /stale/i.test(text(doc, '#githubProjectStatus')), 'stale Project on failed re-entry');
    assert.ok(text(doc, '#githubProjectItems').includes(ATTACK));
  } finally { dom.window.close(); }
});

test('Review re-entry refreshes overdue data and retains it as stale after a failure', async () => {
  let calls = 0;
  const { dom, doc, advance } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/github/review') return defaultFetch(url, options);
    return ++calls === 1 ? reply(reviewData) : reply({}, false);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'initial Review');
    click(doc, '[data-go="floor"]');
    advance(600_001);
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'return to PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => calls === 2, 'overdue Review refresh');
    await waitFor(() => /stale/i.test(text(doc, '#githubReviewStatus')), 'stale Review on failed re-entry');
    assert.ok(text(doc, '#githubReviewContent').includes(HEAD));
  } finally { dom.window.close(); }
});

test('Project and Review throttle rapid manual and timer refreshes by selection', async () => {
  let projectCalls = 0, reviewCalls = 0;
  const { dom, doc, advance, tick } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname === '/api/github/project') projectCalls++;
    if (parsed.pathname === '/api/github/review') reviewCalls++;
    return defaultFetch(url, options);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'initial Project');
    click(doc, '#githubProjectRefresh'); click(doc, '#githubProjectRefresh'); tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(projectCalls, 1, 'Project must not refresh twice in a minute');
    advance(600_001); tick();
    await waitFor(() => projectCalls === 2, 'Project refresh due');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'initial Review');
    click(doc, '#githubReviewRefresh'); click(doc, '#githubReviewRefresh'); tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(reviewCalls, 1, 'Review must not refresh twice in a minute');
    advance(600_001); tick();
    await waitFor(() => reviewCalls === 2, 'Review refresh due');
  } finally { dom.window.close(); }
});

test('Review separately throttles rapid manual and timer refreshes', async () => {
  let calls = 0;
  const { dom, doc, advance, tick } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname === '/api/github/review') calls++;
    return defaultFetch(url, options);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'initial Review');
    click(doc, '#githubReviewRefresh'); click(doc, '#githubReviewRefresh'); tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls, 1);
    advance(600_001); tick();
    await waitFor(() => calls === 2, 'Review refresh due');
  } finally { dom.window.close(); }
});

test('switching selection loads a new key immediately and restores a recent previous selection', async () => {
  const counts = new Map();
  const { dom, doc } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/github/project') return defaultFetch(url, options);
    const repo = parsed.searchParams.get('repo');
    counts.set(repo, (counts.get(repo) || 0) + 1);
    return reply({ ...data, repo, issues: [{ number: 12, title: 'Data for ' + repo, state: 'open' }] });
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => text(doc, '#githubProjectItems').includes(REPO), 'first repo');
    const select = doc.querySelector('#githubRepo');
    select.value = OTHER; change(dom.window, select);
    await waitFor(() => text(doc, '#githubProjectItems').includes(OTHER), 'second repo');
    select.value = REPO; change(dom.window, select);
    await waitFor(() => text(doc, '#githubProjectItems').includes(REPO), 'restored repo');
    assert.equal(counts.get(REPO), 1);
    assert.equal(counts.get(OTHER), 1);
  } finally { dom.window.close(); }
});

test('early manual refresh says it is waiting while keeping the previous data', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    const { dom, doc } = openDom();
    try {
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      const prefix = target === 'project' ? 'githubProject' : 'githubReview';
      click(doc, '#' + prefix + 'Refresh');
      assert.match(text(doc, '#' + prefix + 'Status'), /wait|available in/i);
      assert.ok(text(doc, target === 'project' ? '#githubProjectItems' : '#githubReviewContent').includes(ATTACK));
    } finally { dom.window.close(); }
  });
});

test('overdue cached data is marked stale until refresh finishes', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    let calls = 0, release;
    const pending = new Promise(resolve => { release = resolve; });
    const { dom, doc, advance } = openDom((url, options) => {
      const parsed = new URL(String(url), 'http://127.0.0.1');
      if (parsed.pathname !== '/api/github/' + target) return defaultFetch(url, options);
      if (++calls === 2) return pending;
      return defaultFetch(url, options);
    });
    try {
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      advance(60_001);
      const prefix = target === 'project' ? 'githubProject' : 'githubReview';
      click(doc, '#' + prefix + 'Refresh');
      await waitFor(() => calls === 2, 'refresh in flight');
      assert.match(text(doc, '#' + prefix + 'Status'), /stale/i);
      release(reply(target === 'project' ? data : reviewData));
      await waitFor(() => text(doc, '#' + prefix + 'Status').includes('Updated'), 'refresh finished');
    } finally { dom.window.close(); }
  });
});

test('refresh deadline follows the selected fetch, even when it is off the page-load cadence', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    let calls = 0;
    const { dom, doc, advance, tick } = openDom((url, options) => {
      const parsed = new URL(String(url), 'http://127.0.0.1');
      if (parsed.pathname === '/api/github/' + target) calls++;
      return defaultFetch(url, options);
    });
    try {
      if (target === 'project') advance(1000);
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        advance(1000); click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      advance(599_000); tick();
      assert.equal(calls, 1);
      advance(1000); tick();
      await waitFor(() => calls === 2, 'selected fetch deadline');
    } finally { dom.window.close(); }
  });
});

test('visible again after the deadline refreshes Project or Review without another page tick', async (t) => {
  for (const target of ['project', 'review']) await t.test(target, async () => {
    let calls = 0;
    const { dom, doc, advance, tick, setVisibility } = openDom((url, options) => {
      const parsed = new URL(String(url), 'http://127.0.0.1');
      if (parsed.pathname === '/api/github/' + target) calls++;
      return defaultFetch(url, options);
    });
    try {
      click(doc, '[data-go="project"]');
      await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project');
      if (target === 'review') {
        click(doc, '[data-review-number="13"]');
        await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review');
      }
      setVisibility('hidden'); advance(600_001); tick();
      assert.equal(calls, 1);
      setVisibility('visible');
      await waitFor(() => calls === 2, 'refresh on visibility restoration');
    } finally { dom.window.close(); }
  });
});

test('the events panel names the records the page withheld instead of certifying the range', async () => {
  // The endpoint reports a loss next to the events it did return (#72): the
  // panel must not answer "Events shown newest first." over a range the
  // reader dropped records from.
  const withheld = {
    source: 'available',
    events: [{ ts: TIME, type: 'started', agent: 'Agent', project: 'Project' }],
    next: null,
    dropped: 2,
    incomplete_reasons: ['oversized-record', 'invalid-record'],
  };
  const lossy = openDom((url, options) => (
    new URL(String(url), 'http://127.0.0.1').pathname === '/api/events'
      ? reply(withheld)
      : defaultFetch(url, options)
  ));
  try {
    await waitFor(() => lossy.doc.querySelectorAll('#events-body tr').length === 1, 'events');
    const status = text(lossy.doc, '#events-status');
    assert.match(status, /\b2\b/, 'the count of records not shown');
    assert.match(status, /oversized-record/, 'and why they were not shown');
  } finally { lossy.dom.window.close(); }

  const complete = openDom();
  try {
    await waitFor(() => complete.doc.querySelectorAll('#events-body tr').length === 1, 'events');
    const status = text(complete.doc, '#events-status');
    assert.match(status, /newest first/i);
    assert.doesNotMatch(status, /withheld/i, 'a complete range claims no loss');
  } finally { complete.dom.window.close(); }
});

test('the events panel keeps the loss of the pages it is still showing', async () => {
  // The panel appends the pages it loads, so the rows on screen are one range
  // made of several pages while each response's `dropped` covers only the page
  // it answered (#72). A later page that dropped nothing must not erase the
  // records an earlier page withheld: the panel would certify the range it is
  // showing as complete.
  const first = {
    source: 'available',
    events: [{ ts: TIME, type: 'started', agent: 'Agent', project: 'Project' }],
    next: 'page-2',
    dropped: 2,
    incomplete_reasons: ['oversized-record', 'invalid-record'],
  };
  const second = {
    source: 'available',
    events: [{ ts: TIME, type: 'finished', agent: 'Agent', project: 'Project' }],
    next: null,
    dropped: 0,
    incomplete_reasons: [],
  };
  const { dom, doc, errors } = openDom((url, options) => {
    const parsed = new URL(String(url), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/events') return defaultFetch(url, options);
    return reply(parsed.searchParams.has('cursor') ? second : first);
  });
  try {
    await waitFor(() => doc.querySelectorAll('#events-body tr').length === 1, 'first page');
    assert.match(text(doc, '#events-status'), /\b2\b/, 'the first page names its loss');
    click(doc, '#events-more');
    await waitFor(() => doc.querySelectorAll('#events-body tr').length === 2, 'second page');
    const status = text(doc, '#events-status');
    assert.match(status, /\b2\b/, 'the loss of a page still on screen is not forgotten');
    assert.match(status, /oversized-record/, 'and neither is its reason');
    assert.equal(errors.length, 0);
  } finally { dom.window.close(); }
});

test('Crew and Status show observed events without claiming current presence', async () => {
  const { dom, doc } = openDom();
  try {
    await waitFor(() => doc.querySelectorAll('#events-body tr').length === 1, 'events');
    click(doc, '[data-go="crew"]');
    assert.match(text(doc, '[data-view="crew"]'), /recent|observed/i);
    assert.match(text(doc, '#rosterList'), /Agent/);
    click(doc, '[data-go="status"]');
    assert.match(text(doc, '[data-view="status"]'), /observed|recent/i);
    assert.match(text(doc, '[data-view="status"]'), /Events/i);
  } finally { dom.window.close(); }
});
