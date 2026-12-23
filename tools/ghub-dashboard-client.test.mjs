import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function response(body) {
  return { ok: true, json: async () => body };
}

function queue(items, status = 'ok', options = {}) {
  return {
    source: 'available', refresh_seconds: 5,
    categories: [{ id: 'blocked-work', label: 'Blocked work', status,
      complete: status === 'ok', truncated: status === 'truncated', items, ...options }],
    deferred: [],
  };
}

function setup(queueResponses, config = {}) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:47820/', runScripts: 'outside-only' });
  const { window } = dom;
  const timers = new Map();
  const timeouts = new Map();
  const signals = [];
  const agentSignals = [];
  const agentResponses = config.agents || null;
  let agentCalls = 0;
  let nextTimer = 0;
  let calls = 0;
  window.setInterval = (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; };
  window.clearInterval = (id) => timers.delete(id);
  window.setTimeout = (fn, ms) => { const id = ++nextTimer; timeouts.set(id, { fn, ms }); return id; };
  window.clearTimeout = (id) => timeouts.delete(id);
  window.fetch = async (url, options) => {
    switch (new URL(url).pathname) {
      case '/api/agents': {
        if (!agentResponses) throw new Error('unexpected endpoint');
        agentSignals.push(options?.signal);
        const reply = agentResponses[Math.min(agentCalls, agentResponses.length - 1)];
        agentCalls += 1;
        if (reply instanceof Error) throw reply;
        if (typeof reply === 'function') return reply();
        return response(reply);
      }
      case '/api/queue': {
        signals.push(options?.signal);
        const reply = queueResponses[Math.min(calls, queueResponses.length - 1)];
        calls += 1;
        if (reply instanceof Error) throw reply;
        if (typeof reply === 'function') return reply();
        return response(reply);
      }
      case '/api/events': return response({ source: 'available', events: [], next: null });
      case '/api/works': return response({ source: 'available', works: [], next: null });
      default: throw new Error('unexpected endpoint');
    }
  };
  window.eval(script);
  return { window, document: window.document, timers, timeouts, signals, agentSignals,
    queueTimers: () => [...timers.values()].filter(timer => timer.fn.name === 'refreshOwnerQueue'),
    calls: () => calls, agentCalls: () => agentCalls,
    tick: async () => { for (const timer of [...timers.values()]) timer.fn(); await flush(); },
    expireTimeouts: async () => {
      for (const [id, timer] of [...timeouts]) { timeouts.delete(id); timer.fn(); }
      await flush();
    },
    close: () => dom.window.close() };
}

const first = { id: 'works:example/repo:1', category: 'Blocked work', source: 'works',
  repository: 'example/repo', issue: 1, description: 'Needs a decision',
  age_seconds: 60, age_meaning: 'source-updated', stale: false,
  link: { href: 'https://github.com/example/repo/issues/1', label: 'Issue' } };

test('QUEUE-UI-1: refresh_seconds reloads and replaces prior results', async () => {
  const app = setup([queue([first]), queue([])]);
  try {
    await flush();
    assert.equal(app.calls(), 1);
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    assert.deepEqual(app.queueTimers().map((timer) => timer.ms), [5000]);
    await app.tick();
    assert.equal(app.calls(), 2);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-UI-2: the refresh timer is cleared when the page unmounts', async () => {
  const app = setup([queue([first])]);
  try {
    await flush();
    assert.equal(app.queueTimers().length, 1);
    app.window.dispatchEvent(new app.window.Event('pagehide'));
    assert.equal(app.timers.size, 0);
    await app.tick();
    assert.equal(app.calls(), 1);
  } finally { app.close(); }
});

test('QUEUE-UI-3: uncertain source states never claim a complete empty queue', async () => {
  for (const status of ['stale', 'unknown', 'truncated', 'unavailable', 'rule-missing']) {
    const app = setup([queue([], status)]);
    try {
      await flush();
      const statusText = `${app.document.getElementById('queue-status').textContent} ${app.document.getElementById('queue-categories').textContent} ${app.document.getElementById('queue-list').textContent}`;
      assert.doesNotMatch(statusText, /No active items|Source checked and current/i, status);
      assert.match(statusText, /stale|unknown|incomplete|unavailable|rule|not configured|cut.off/i, status);
    } finally { app.close(); }
  }
});

test('QUEUE-UI-4: labels are text and unsafe URLs are not linked', async () => {
  const app = setup([queue([{ ...first, description: '<img src=x onerror=alert(1)>', link: { href: 'javascript:alert(1)', label: 'Open' } }])]);
  try {
    await flush();
    const list = app.document.getElementById('queue-list');
    assert.match(list.textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal(list.querySelector('img'), null);
    assert.equal(list.querySelector('a'), null);
  } finally { app.close(); }
});

test('QUEUE-UI-5: a refresh failure is shown as unavailable, not an empty success', async () => {
  const app = setup([queue([]), new Error('offline')]);
  try {
    await flush();
    await app.tick();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    assert.doesNotMatch(app.document.getElementById('queue-status').textContent, /empty|current/i);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /no active items|no matching items|current/i);
    assert.deepEqual(app.queueTimers().map((timer) => timer.ms), [5000]);
  } finally { app.close(); }
});

test('QUEUE-UI-9: refresh updates ages and replaces a changed interval', async () => {
  const app = setup([queue([first]), { ...queue([{ ...first, age_seconds: 600 }]), refresh_seconds: 10 }]);
  try {
    await flush();
    assert.match(app.document.getElementById('queue-list').textContent, /source updated less than two minutes ago/i);
    await app.tick();
    assert.match(app.document.getElementById('queue-list').textContent, /source updated 10 minutes ago/i);
    assert.deepEqual(app.queueTimers().map((timer) => timer.ms), [10000]);
  } finally { app.close(); }
});

test('QUEUE-UI-10: an old request after pagehide cannot replace restored results', async () => {
  let finishOld;
  const old = () => new Promise((resolve) => { finishOld = resolve; });
  const app = setup([old, queue([])]);
  try {
    await flush();
    app.window.dispatchEvent(new app.window.Event('pagehide'));
    app.window.dispatchEvent(new app.window.PageTransitionEvent('pageshow', { persisted: true }));
    await flush();
    finishOld(response(queue([first])));
    await flush();
    assert.equal(app.calls(), 2);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-UI-11: duplicate issues are not silently deduplicated', async () => {
  const app = setup([queue([{ ...first, id: 'one' }, { ...first, id: 'two' }], 'unknown')]);
  try {
    await flush();
    assert.equal(app.document.querySelectorAll('#queue-list .queue-item').length, 2);
    assert.equal(app.document.querySelectorAll('#colony-focus .queue-item').length, 2);
  } finally { app.close(); }
});

test('QUEUE-UI-6: a cutoff is visible even with another uncertain source state', async () => {
  const app = setup([queue([first], 'stale', { truncated: true })]);
  try {
    await flush();
    const text = app.document.getElementById('queue-list').textContent;
    assert.match(text, /stale/i);
    assert.match(text, /incomplete|more items|cut.off/i);
  } finally { app.close(); }
});

test('QUEUE-UI-7: reopening from pagehide resumes refreshing', async () => {
  const app = setup([queue([first]), queue([])]);
  try {
    await flush();
    app.window.dispatchEvent(new app.window.Event('pagehide'));
    assert.equal(app.timers.size, 0);
    app.window.dispatchEvent(new app.window.PageTransitionEvent('pageshow', { persisted: true }));
    await flush();
    assert.equal(app.calls(), 2);
    assert.equal(app.queueTimers().length, 1);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-UI-8: an initial failure is retried while mounted', async () => {
  const app = setup([new Error('offline'), queue([first])]);
  try {
    await flush();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    assert.equal(app.queueTimers().length, 1);
    await app.tick();
    assert.equal(app.calls(), 2);
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-UI-12: a response without categories is unavailable, not an empty queue', async () => {
  const app = setup([{ source: 'available', refresh_seconds: 5, categories: [], deferred: [] }]);
  try {
    await flush();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable|unknown|incomplete/i);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /no matching items/i);
  } finally { app.close(); }
});

test('QUEUE-UI-13: a category without items is unavailable, not an empty queue', async () => {
  const app = setup([{ source: 'available', refresh_seconds: 5,
    categories: [{ id: 'blocked-work', status: 'ok', complete: true }], deferred: [] }]);
  try {
    await flush();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable|unknown|incomplete/i);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /no matching items/i);
  } finally { app.close(); }
});

test('QUEUE-UI-14: only valid issue or pull-request links use the trusted host', async () => {
  const app = setup([queue([
    first,
    { ...first, link: { href: 'https://github.com.evil.test/example/repo/issues/1', label: 'Spoofed host' } },
    { ...first, link: { href: `https://alice${'@'}github.com/example/repo/issues/1`, label: 'Credentials' } },
    { ...first, link: { href: 'http://github.com/example/repo/issues/1', label: 'Insecure' } },
  ])]);
  try {
    await flush();
    const links = [...app.document.querySelectorAll('#queue-list a')];
    assert.equal(links.length, 1);
    assert.equal(links[0].href, 'https://github.com/example/repo/issues/1');
    assert.equal(links[0].textContent, 'Issue');
  } finally { app.close(); }
});

test('QUEUE-TIMEOUT-1: a hung initial request becomes unavailable, retries, and cannot overwrite the retry', async () => {
  let finishOld;
  const app = setup([() => new Promise((resolve) => { finishOld = resolve; }), queue([first])]);
  try {
    await flush();
    assert.equal(app.calls(), 1);
    assert.equal(app.timeouts.size, 1, `timeouts=${app.timeouts.size}; status=${app.document.getElementById('queue-status').textContent}; calls=${app.calls()}`);
    assert.equal([...app.timeouts.values()][0].ms, 10000);
    await app.expireTimeouts();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    assert.equal(app.signals[0].aborted, true);
    assert.deepEqual(app.queueTimers().map((timer) => timer.ms), [60000]);
    await app.tick();
    assert.equal(app.calls(), 2);
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    finishOld(response(queue([])));
    await flush();
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-TIMEOUT-2: a hung refresh marks previous data stale and allows a later refresh', async () => {
  let finishOld;
  const app = setup([queue([first]), () => new Promise((resolve) => { finishOld = resolve; }), queue([])]);
  try {
    await flush();
    await app.tick();
    await app.tick();
    assert.equal(app.calls(), 2);
    assert.equal(app.timeouts.size, 1, `timeouts=${app.timeouts.size}; status=${app.document.getElementById('queue-status').textContent}; calls=${app.calls()}`);
    await app.expireTimeouts();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    assert.match(app.document.getElementById('queue-categories').textContent, /out of date/i);
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    assert.equal(app.signals[1].aborted, true);
    await app.tick();
    assert.equal(app.calls(), 3);
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    finishOld(response(queue([first])));
    await flush();
    assert.doesNotMatch(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-TIMEOUT-3: pagehide cancels a pending request and a restored page starts cleanly', async () => {
  let finishOld;
  const app = setup([() => new Promise((resolve) => { finishOld = resolve; }), queue([first])]);
  try {
    await flush();
    assert.equal(app.timeouts.size, 1);
    app.window.dispatchEvent(new app.window.Event('pagehide'));
    assert.equal(app.timeouts.size, 0);
    assert.equal(app.signals[0].aborted, true);
    app.window.dispatchEvent(new app.window.PageTransitionEvent('pageshow', { persisted: true }));
    await flush();
    assert.equal(app.calls(), 2);
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    finishOld(response(queue([])));
    await flush();
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-TIMEOUT-4: a late old response cannot unlock a newer request in flight', async () => {
  let finishOld;
  let finishNew;
  const app = setup([
    () => new Promise((resolve) => { finishOld = resolve; }),
    () => new Promise((resolve) => { finishNew = resolve; }),
    queue([]),
  ]);
  try {
    await flush();
    await app.expireTimeouts();
    await app.tick();
    assert.equal(app.calls(), 2);
    finishOld(response(queue([])));
    await flush();
    await app.tick();
    assert.equal(app.calls(), 2);
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    finishNew(response(queue([first])));
    await flush();
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-TIMEOUT-5: a response whose JSON body stalls is also timed out', async () => {
  let finishBody;
  const app = setup([
    () => ({ ok: true, json: () => new Promise((resolve) => { finishBody = resolve; }) }),
    queue([first]),
  ]);
  try {
    await flush();
    await app.expireTimeouts();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
    await app.tick();
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
    finishBody(queue([]));
    await flush();
    assert.match(app.document.getElementById('queue-list').textContent, /Needs a decision/);
  } finally { app.close(); }
});

test('QUEUE-SOURCE-1: unknown source with missing rule is not labelled unavailable', async () => {
  const app = setup([{ ...queue([], 'rule-missing'), source: 'unknown' }]);
  try {
    await flush();
    const status = app.document.getElementById('queue-status').textContent;
    const detail = app.document.getElementById('queue-list').textContent;
    assert.match(status, /unknown|incomplete/i);
    assert.doesNotMatch(status, /unavailable/i);
    assert.match(detail, /rule.*not|no.*rule|not.*configured/i);
  } finally { app.close(); }
});

test('QUEUE-SOURCE-2: an unavailable source is labelled unavailable', async () => {
  const app = setup([{ ...queue([], 'unavailable'), source: 'unavailable' }]);
  try {
    await flush();
    assert.match(app.document.getElementById('queue-status').textContent, /unavailable/i);
  } finally { app.close(); }
});

function sessionsPage(overrides = {}) {
  return {
    source: 'available', adapter: 'event-log', observed_at: '2026-12-08T12:00:00.000Z',
    complete: true, incomplete_reasons: [],
    sessions: [
      { id: 'event-log:aaa', harness: 'harness-a', workspace: null, state: 'working',
        observed_at: '2026-12-08T11:40:00.000Z', stale: false,
        provenance: { source: 'event-log', kind: 'reported', observed_at: '2026-12-08T11:40:00.000Z', complete: true, reason: null } },
      { id: 'event-log:bbb', harness: 'Other harness', workspace: null, state: 'done',
        observed_at: '2026-12-08T11:20:00.000Z', stale: false,
        provenance: { source: 'event-log', kind: 'reported', observed_at: '2026-12-08T11:20:00.000Z', complete: true, reason: null } },
    ],
    unsupported: [
      { id: 'answer', label: 'Answer a question or permission prompt', status: 'unsupported' },
      { id: 'terminal', label: 'Terminal attach', status: 'unsupported' },
    ],
    ...overrides,
  };
}

function setupWithSessions(queueResponses, sessionsReply) {
  const app = setup(queueResponses);
  const originalFetch = app.window.fetch;
  app.window.fetch = async (url, options) => {
    if (new URL(url).pathname === '/api/sessions') {
      if (sessionsReply instanceof Error) throw sessionsReply;
      if (typeof sessionsReply === 'function') return sessionsReply();
      return sessionsReply;
    }
    return originalFetch(url, options);
  };
  app.window.eval(script);
  return app;
}

test('SESSIONS-UI-1: the sessions panel renders rows and unsupported capabilities', async () => {
  const app = setupWithSessions([queue([])], response(sessionsPage()));
  try {
    await flush();
    const body = app.document.getElementById('sessions-body');
    assert.equal(body.querySelectorAll('tr').length, 2);
    assert.match(body.textContent, /working/);
    assert.match(body.textContent, /done/);
    assert.match(body.textContent, /harness-a/);
    assert.match(app.document.getElementById('sessions-status').textContent, /observed/i);
    assert.match(app.document.getElementById('sessions-unsupported').textContent, /Terminal attach/);
    assert.equal(app.document.getElementById('sessions-body').querySelector('script'), null);
  } finally { app.close(); }
});

test('SESSIONS-UI-2: an unauthenticated sessions route is unavailable, not an empty list', async () => {
  const app = setupWithSessions([queue([])], { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) });
  try {
    await flush();
    const status = app.document.getElementById('sessions-status').textContent;
    assert.match(status, /unavailable|authenticated/i);
    assert.doesNotMatch(status, /No sessions in this result/i);
    assert.equal(app.document.getElementById('sessions-body').querySelectorAll('tr').length, 0);
  } finally { app.close(); }
});

test('SESSIONS-UI-3: an incomplete sessions page says so instead of claiming completeness', async () => {
  const page = sessionsPage({ complete: false, incomplete_reasons: ['stale'], source: 'stale' });
  page.sessions[0].state = 'unknown';
  page.sessions[0].stale = true;
  const app = setupWithSessions([queue([])], response(page));
  try {
    await flush();
    const status = app.document.getElementById('sessions-status').textContent;
    assert.match(status, /incomplete|stale/i);
    assert.match(app.document.getElementById('sessions-body').textContent, /unknown \(stale\)/);
  } finally { app.close(); }
});

test('SESSIONS-UI-4: a capped sessions page says how many rows it withheld, and by state', async () => {
  // A page under the cap reports `dropped: { total: 0, by_state: {} }`; a capped
  // page reports what it withheld. Silence here would let the panel show a
  // truncated list as if it were the whole picture (#88).
  const page = sessionsPage({
    complete: false,
    incomplete_reasons: ['truncated'],
    dropped: { total: 3, by_state: { done: 2, unknown: 1 } },
  });
  const app = setupWithSessions([queue([])], response(page));
  try {
    await flush();
    const status = app.document.getElementById('sessions-status').textContent;
    assert.match(status, /3 withheld/i);
    assert.match(status, /done/);
    assert.match(status, /unknown/);
    assert.equal(app.document.getElementById('sessions-body').querySelectorAll('tr').length, 2,
      'the rows that were kept still render');
  } finally { app.close(); }

  // A page that dropped nothing stays quiet about it.
  const whole = setupWithSessions([queue([])], response(sessionsPage({ dropped: { total: 0, by_state: {} } })));
  try {
    await flush();
    assert.doesNotMatch(whole.document.getElementById('sessions-status').textContent, /withheld/i);
  } finally { whole.close(); }
});

function agentsPage(agents = [], overrides = {}) {
  return {
    observed_at: '2026-12-19T12:00:00.000Z', complete: true, incomplete_reasons: [],
    sources: ['agent-runtime'], unavailable: [], agents, ...overrides,
  };
}

const agentRow = (state) => ({ id: 'a1', name: 'aura', harness: 'omp', state, sources: ['agent-runtime'] });

test('AGENTS-UI-1: independent refresh reloads the agent view (#176)', async () => {
  const app = setup([queue([])], { agents: [agentsPage([agentRow('working')]), agentsPage([agentRow('idle')])] });
  try {
    await flush();
    assert.equal(app.agentCalls(), 1);
    assert.match(app.document.getElementById('agents-body').textContent, /working/);
    await app.tick();
    assert.equal(app.agentCalls(), 2);
    const body = app.document.getElementById('agents-body').textContent;
    assert.match(body, /idle/);
    assert.doesNotMatch(body, /working/);
  } finally { app.close(); }
});

test('AGENTS-UI-2: a late old agent response cannot replace a newer one (#176)', async () => {
  let finishOld;
  const app = setup([queue([])], { agents: [
    () => new Promise((resolve) => { finishOld = resolve; }),
    agentsPage([agentRow('idle')]),
  ] });
  try {
    await flush();
    await app.tick();
    assert.equal(app.agentCalls(), 2);
    assert.equal(app.agentSignals[0].aborted, true);
    finishOld(response(agentsPage([agentRow('working')])));
    await flush();
    const body = app.document.getElementById('agents-body').textContent;
    assert.match(body, /idle/);
    assert.doesNotMatch(body, /working/);
  } finally { app.close(); }
});

test('AGENTS-UI-3: an incomplete agent list names both the unavailable source and the cap (#177)', async () => {
  const app = setup([queue([])], { agents: [agentsPage([], {
    complete: false,
    unavailable: [{ source: 'agent-runtime', reason: 'timeout' }],
    incomplete_reasons: ['source-unavailable:agent-runtime', 'truncated'],
  })] });
  try {
    await flush();
    const status = app.document.getElementById('agents-status').textContent;
    assert.match(status, /agent-runtime \(timeout\)/);
    assert.match(status, /truncated/);
    assert.doesNotMatch(status, /source-unavailable/);
  } finally { app.close(); }
});

test('SESSIONS-UI-89: heartbeat does not reset wait age', async () => {
  const page = sessionsPage({ observed_at: '2026-12-08T12:00:00Z' });
  Object.assign(page.sessions[0], { state: 'waiting', observed_at: '2026-12-08T11:59:00Z',
    attention: { open: true, since: '2026-12-08T03:00:00Z' } });
  Object.assign(page.sessions[1], { state: 'waiting', attention: { open: true, since: '2026-12-08T13:00:00Z' } });
  const app = setupWithSessions([queue([])], response(page));
  try {
    await flush();
    const rows = app.document.getElementById('sessions-body').querySelectorAll('tr');
    assert.equal(rows[0].children[1].textContent, 'waiting · 9h');
    assert.match(rows[0].textContent, /11:59/);
    assert.equal(rows[1].children[1].textContent, 'waiting');
  } finally { app.close(); }
});
