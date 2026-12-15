// Unit, HTTP transport, and JSDOM UI tests for #45:
// honest rate-limit/auth-failed reporting, Review UI completeness,
// empty-scope refresh controls, and pagehide timer cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { JSDOM, VirtualConsole } from 'jsdom';

const initialHead = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);
const subject = new URL('./ghub-dashboard.mjs', import.meta.url).href;
const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
const metadata = {
  number: 42,
  title: 'Fixture PR',
  body: 'Fixture body',
  state: 'open',
  head: { sha: initialHead, repo: { full_name: 'example/project' } },
  base: { sha: baseHead },
};

async function tlsFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-45-tls-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  const generated = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=api.github.com',
    '-addext', 'subjectAltName=DNS:api.github.com',
  ], { stdio: 'ignore' });
  if (generated.error || generated.status !== 0) {
    throw new Error('local TLS certificate generation failed');
  }

  let mode = null;
  const requests = [];

  const api = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const path = req.url;
    const accept = req.headers.accept || '';
    const stage = path.includes('/milestones?') ? 'milestones'
      : path.includes('/issues?') ? 'project'
      : path.includes('/reviews?') ? 'reviews'
      : path.includes('/files?') ? 'files'
      : path.includes('/contents/') ? 'intent'
      : accept.includes('diff') ? 'diff'
      : 'metadata';
    const count = requests.filter((item) => item.stage === stage).length + 1;
    requests.push({
      path,
      stage,
      count,
      auth: req.headers.authorization === 'Bearer fixture-preferred' ? 'preferred'
        : req.headers.authorization === 'Bearer fixture-secondary' ? 'secondary'
        : req.headers.authorization ? 'other'
        : 'none',
      method: req.method,
    });

    const selected = mode && mode.stage === stage &&
      (mode.repeat ? count <= mode.repeat : (mode.occurrence ?? 1) === count)
      ? mode
      : null;
    if (selected) {
      res.writeHead(selected.status, selected.headers || {});
      return res.end(selected.body ?? 'fixture-private-error');
    }

    res.writeHead(200, { 'content-type': stage === 'diff' ? 'text/plain' : 'application/json' });
    if (stage === 'milestones') {
      return res.end(JSON.stringify([
        { number: 1, title: 'Fixture milestone', state: 'open', open_issues: 1, closed_issues: 2 },
      ]));
    }
    if (stage === 'project') {
      return res.end(JSON.stringify([
        { number: 1, title: 'Fixture issue', state: 'open' },
        { number: 42, title: 'Fixture PR', state: 'open', pull_request: {} },
      ]));
    }
    if (stage === 'reviews') return res.end('[]');
    if (stage === 'diff') return res.end(diff);
    if (stage === 'files') {
      return res.end(JSON.stringify([{ filename: 'openspec/changes/example/intent.md', status: 'modified' }]));
    }
    if (stage === 'intent') {
      return res.end(JSON.stringify({
        type: 'file',
        path: 'openspec/changes/example/intent.md',
        encoding: 'base64',
        content: Buffer.from('Fixture intent').toString('base64'),
      }));
    }
    return res.end(JSON.stringify(metadata));
  });

  await new Promise((resolve, reject) => {
    api.once('error', reject);
    api.listen(0, '127.0.0.1', resolve);
  });

  const childCode = `
    import https from 'node:https';
    import http from 'node:http';
    import { syncBuiltinESMExports } from 'node:module';
    import { urlToHttpOptions } from 'node:url';

    const original = https.request;
    https.request = function(input, ...args) {
      const options = typeof input === 'string' || input instanceof URL ? urlToHttpOptions(new URL(input)) : { ...input };
      if (args[0] && typeof args[0] === 'object') Object.assign(options, args.shift());
      const host = String(options.hostname || options.host || '').replace(/:443$/, '');
      if (host !== 'api.github.com') throw new Error('fixture blocked non-API destination');
      return original.call(https, {
        ...options,
        hostname: '127.0.0.1',
        port: Number(process.env.FIXTURE_TLS_PORT),
        servername: 'api.github.com',
      }, ...args);
    };
    https.get = function(...args) { const request = https.request(...args); request.end(); return request; };
    syncBuiltinESMExports();

    const { createDashboardServer } = await import(process.env.GHUB_TEST_SUBJECT);
    const server = createDashboardServer({ config: { repositories: ['example/project', 'example/other'] } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      const routes = JSON.parse(process.env.FIXTURE_ROUTES);
      const results = [];
      for (const route of routes) {
        const result = await new Promise((resolve, reject) => {
          const request = http.get({
            hostname: '127.0.0.1',
            port: server.address().port,
            path: route,
            agent: new http.Agent(),
          }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { body += chunk; });
            response.once('end', () => {
              try {
                resolve({ status: response.statusCode, body: JSON.parse(body), raw: body });
              } catch (error) {
                reject(error);
              }
            });
          });
          request.on('error', reject);
        });
        results.push(result);
      }
      process.send({ event: 'result', ...results[0], results });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  `;

  async function query(route, options = {}) {
    mode = options.response ?? null;
    requests.length = 0;
    const env = {
      ...process.env,
      GHUB_TEST_SUBJECT: subject,
      FIXTURE_TLS_PORT: String(api.address().port),
      FIXTURE_ROUTES: JSON.stringify(Array.isArray(route) ? route : [route]),
      GH_TOKEN: options.token ?? 'fixture-preferred',
      GITHUB_TOKEN: options.secondToken ?? 'fixture-secondary',
      NODE_EXTRA_CA_CERTS: cert,
      SSL_CERT_FILE: cert,
    };
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      env,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    let result = null;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('message', (message) => {
      if (message.event === 'result') result = message;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    clearTimeout(timer);
    assert.equal(exit, 0, `dashboard fixture failed: ${stderr.slice(0, 500)}`);
    assert.ok(result, 'dashboard fixture must return a response');
    return { ...result, requests: [...requests] };
  }

  async function close() {
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }

  return { query, close };
}

const projectRoute = '/api/github/project?repo=example%2Fproject';
const reviewRoute = '/api/github/review?repo=example%2Fproject&number=42';
const milestonesRoute = '/api/github/milestones?repo=example%2Fproject';

test('HTTP transport surfaces coarse rate-limited and auth-failed reasons without leaking secrets', async (t) => {
  const f = await tlsFixture();
  t.after(() => f.close());

  for (const [label, route, stage] of [
    ['project', projectRoute, 'project'],
    ['review', reviewRoute, 'metadata'],
    ['milestones', milestonesRoute, 'milestones'],
  ]) {
    await t.test(`${label}: 429 and subsequent cooldown return 503 with reason rate-limited`, async () => {
      const result = await f.query([route, route], {
        response: {
          stage,
          status: 429,
          headers: { 'retry-after': '120', 'x-ratelimit-remaining': '0' },
          body: 'fixture-private-error fixture-preferred',
        },
      });
      assert.equal(result.results[0].status, 503);
      assert.deepEqual(result.results[0].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.results[1].status, 503);
      assert.deepEqual(result.results[1].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.requests.length, 1, 'second call must be rejected by cooldown');
      assert.doesNotMatch(JSON.stringify(result.results), /fixture-private-error|fixture-preferred|fixture-secondary|retry-after|x-ratelimit/i);
    });

    await t.test(`${label}: rate-limit 403 (x-ratelimit-remaining: 0) returns 503 with reason rate-limited`, async () => {
      const result = await f.query([route, route], {
        response: {
          stage,
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' },
          body: 'fixture-private-error',
        },
      });
      assert.equal(result.results[0].status, 503);
      assert.deepEqual(result.results[0].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.results[1].status, 503);
      assert.deepEqual(result.results[1].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.requests.length, 1);
      assert.doesNotMatch(JSON.stringify(result.results), /fixture-private-error|fixture-preferred|fixture-secondary/);
    });

    await t.test(`${label}: rate-limit 403 (retry-after) returns 503 with reason rate-limited`, async () => {
      const result = await f.query([route, route], {
        response: {
          stage,
          status: 403,
          headers: { 'retry-after': '90' },
          body: 'fixture-private-error',
        },
      });
      assert.equal(result.results[0].status, 503);
      assert.deepEqual(result.results[0].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.results[1].status, 503);
      assert.deepEqual(result.results[1].body, {
        error: 'GitHub data unavailable',
        reason: 'rate-limited',
      });
      assert.equal(result.requests.length, 1);
    });

    await t.test(`${label}: 401 returns 503 with reason auth-failed without retrying unauthenticated`, async () => {
      const result = await f.query(route, {
        response: {
          stage,
          status: 401,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Bad credentials fixture-private-error' }),
        },
      });
      assert.equal(result.status, 503);
      assert.deepEqual(result.body, {
        error: 'GitHub data unavailable',
        reason: 'auth-failed',
      });
      assert.equal(result.requests.length, 1, '401 must not retry unauthenticated');
      assert.equal(result.requests[0].auth, 'preferred');
      assert.doesNotMatch(result.raw, /Bad credentials|fixture-private-error|fixture-preferred|fixture-secondary/);
    });
  }

  for (const stage of ['reviews', 'diff']) {
    for (const [status, expectedReason] of [[429, 'rate-limited'], [401, 'auth-failed']]) {
      await t.test(`partial Review ${stage} ${status} returns 200 with incompleteReasons including ${expectedReason}`, async () => {
        const result = await f.query(reviewRoute, {
          response: {
            stage,
            status,
            headers: status === 429 ? { 'retry-after': '120' } : {},
            body: 'fixture-private-error',
          },
        });
        assert.equal(result.status, 200);
        assert.equal(result.body.complete, false);
        assert.ok(
          result.body.incompleteReasons.includes(expectedReason),
          `expected incompleteReasons ${JSON.stringify(result.body.incompleteReasons)} to include ${expectedReason}`,
        );
        assert.doesNotMatch(result.raw, /fixture-private-error|fixture-preferred|fixture-secondary/);
      });
    }
  }
});

// --- JSDOM UI tests ---------------------------------------------------------

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const REPO = 'example/project';
const OTHER = 'example/other';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const TIME = '2026-12-01T12:00:00.000Z';

const projectPayload = {
  repo: REPO,
  fetchedAt: TIME,
  partial: false,
  issues: [{ number: 12, title: 'Fixture issue', state: 'open' }],
  pullRequests: [{ number: 13, title: 'Fixture PR', state: 'open' }],
};
const reviewPayload = {
  repo: REPO,
  number: 13,
  title: 'Fixture PR',
  titleTruncated: false,
  body: 'Fixture description',
  bodyTruncated: false,
  bodyMissing: false,
  state: 'open',
  head: HEAD,
  base: BASE,
  reviews: [{
    author: 'Reviewer',
    state: 'APPROVED',
    commit: HEAD,
    matchesHead: true,
    body: 'Looks good',
    bodyTruncated: false,
    submittedAt: TIME,
  }],
  reviewsPartial: false,
  diff,
  diffAvailable: true,
  diffTruncated: false,
  headChanged: false,
  baseChanged: false,
  intent: {
    status: 'available',
    sourcePath: 'openspec/changes/example/intent.md',
    head: HEAD,
    text: 'Fixture intent',
    truncated: false,
  },
  complete: true,
  incompleteReasons: [],
  fetchedAt: TIME,
};
const milestonesPayload = {
  repo: REPO,
  fetchedAt: TIME,
  partial: false,
  milestones: [{ number: 1, title: 'Milestone One', state: 'open', open: 1, closed: 2, progress: 2 / 3 }],
};

function reply(value, ok = true, status = ok ? 200 : 503) {
  return { ok, status, json: async () => value };
}

function defaultFetch(url) {
  const parsed = new URL(String(url), 'http://127.0.0.1');
  if (parsed.pathname === '/api/events') return reply({ source: 'available', events: [], next: null });
  if (parsed.pathname === '/api/works') return reply({ source: 'available', works: [], next: null });
  if (parsed.pathname === '/api/queue') return reply({ source: 'available', refresh_seconds: 60, categories: [{ id: 'blocked-work', label: 'Blocked work', status: 'ok', complete: true, truncated: false, items: [] }], deferred: [] });
  if (parsed.pathname === '/api/work-overview') return reply({ source: 'available', observed_at: TIME, truncated: false, works: [] });
  if (parsed.pathname === '/api/sessions') return reply({ error: 'Sessions require an authenticated host' }, false, 503);
  if (parsed.pathname === '/api/github/repos') return reply({ repositories: [REPO, OTHER] });
  if (parsed.pathname === '/api/github/project') return reply(projectPayload);
  if (parsed.pathname === '/api/github/review') return reply(reviewPayload);
  if (parsed.pathname === '/api/github/milestones') return reply(milestonesPayload);
  throw new Error(`unexpected request: ${parsed.pathname}`);
}

function openDom(handler = defaultFetch) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole });
  let now = 1000;
  let nextTimer = 1;
  let visibility = 'visible';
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
  dom.window.clearTimeout = dom.window.clearInterval = (id) => timers.delete(id);
  dom.window.fetch = async (url, options) => handler(url, options);
  dom.window.eval(script);
  const tick = () => {
    for (const [id, timer] of [...timers]) {
      if (!timers.has(id) || timer.due > now) continue;
      if (timer.repeat) timer.due = now + timer.repeat;
      else timers.delete(id);
      timer.callback();
    }
  };
  return {
    dom,
    doc: dom.window.document,
    errors,
    timers,
    advance: (ms) => { now += ms; },
    tick,
  };
}

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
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

test('Project, Review, and Milestones UI distinguish rate-limited and auth-failed errors (uncached and stale)', async (t) => {
  for (const [reason, pattern] of [
    ['rate-limited', /rate limit/i],
    ['auth-failed', /auth/i],
  ]) {
    await t.test(`Project uncached and stale (${reason})`, async () => {
      // Uncached
      const uncached = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/project') {
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        click(uncached.doc, '[data-go="project"]');
        await waitFor(() => /unavailable/i.test(text(uncached.doc, '#githubProjectStatus')), 'uncached Project failure');
        assert.match(text(uncached.doc, '#githubProjectStatus'), pattern);
      } finally {
        uncached.dom.window.close();
      }

      // Stale after cached load
      let calls = 0;
      const stale = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/project') {
          calls++;
          if (calls === 1) return reply(projectPayload);
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        click(stale.doc, '[data-go="project"]');
        await waitFor(() => text(stale.doc, '#githubProjectStatus').includes('Updated'), 'initial Project');
        stale.advance(60_001);
        click(stale.doc, '#githubProjectRefresh');
        await waitFor(() => !/Refreshing/i.test(text(stale.doc, '#githubProjectStatus')) && /stale/i.test(text(stale.doc, '#githubProjectStatus')), 'stale Project failure');
        assert.match(text(stale.doc, '#githubProjectStatus'), pattern);
        assert.match(text(stale.doc, '#githubProjectItems'), /Fixture issue/);
      } finally {
        stale.dom.window.close();
      }
    });

    await t.test(`Review uncached and stale (${reason})`, async () => {
      // Uncached
      const uncached = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/review') {
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        click(uncached.doc, '[data-go="project"]');
        await waitFor(() => uncached.doc.querySelector('[data-review-number="13"]'), 'PR link');
        click(uncached.doc, '[data-review-number="13"]');
        await waitFor(() => /unavailable/i.test(text(uncached.doc, '#githubReviewStatus')), 'uncached Review failure');
        assert.match(text(uncached.doc, '#githubReviewStatus'), pattern);
      } finally {
        uncached.dom.window.close();
      }

      // Stale after cached load
      let calls = 0;
      const stale = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/review') {
          calls++;
          if (calls === 1) return reply(reviewPayload);
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        click(stale.doc, '[data-go="project"]');
        await waitFor(() => stale.doc.querySelector('[data-review-number="13"]'), 'PR link');
        click(stale.doc, '[data-review-number="13"]');
        await waitFor(() => text(stale.doc, '#githubReviewStatus').includes('Updated'), 'initial Review');
        stale.advance(60_001);
        click(stale.doc, '#githubReviewRefresh');
        await waitFor(() => !/Refreshing/i.test(text(stale.doc, '#githubReviewStatus')) && /stale/i.test(text(stale.doc, '#githubReviewStatus')), 'stale Review failure');
        assert.match(text(stale.doc, '#githubReviewStatus'), pattern);
        assert.ok(text(stale.doc, '#githubReviewContent').includes(HEAD));
      } finally {
        stale.dom.window.close();
      }
    });

    await t.test(`Milestones uncached and stale (${reason})`, async () => {
      // Uncached
      const uncached = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/milestones') {
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        await waitFor(() => /unavailable/i.test(text(uncached.doc, '#overview-milestone-status')), 'uncached Milestones failure');
        assert.match(text(uncached.doc, '#overview-milestone-status'), pattern);
      } finally {
        uncached.dom.window.close();
      }

      // Stale after cached load
      let calls = 0;
      const stale = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/milestones') {
          calls++;
          if (calls === 1) return reply(milestonesPayload);
          return reply({ error: 'GitHub data unavailable', reason }, false, 503);
        }
        return defaultFetch(url, options);
      });
      try {
        await waitFor(() => text(stale.doc, '#overview-milestone-status').includes('Updated'), 'initial Milestones');
        stale.advance(60_001);
        click(stale.doc, '#overview-milestone-refresh');
        await waitFor(() => !/Refreshing/i.test(text(stale.doc, '#overview-milestone-status')) && /stale/i.test(text(stale.doc, '#overview-milestone-status')), 'stale Milestones failure');
        assert.match(text(stale.doc, '#overview-milestone-status'), pattern);
        assert.match(text(stale.doc, '#overview-milestones'), /Milestone One/);
      } finally {
        stale.dom.window.close();
      }
    });
  }
});

test('renderReview shows review timestamps, truncation warnings, missing description, and partial review notice', async () => {
  const partialReview = {
    ...reviewPayload,
    titleTruncated: true,
    body: '',
    bodyMissing: true,
    bodyTruncated: false,
    reviewsPartial: true,
    complete: false,
    incompleteReasons: ['reviews-partial', 'pr-title-truncated', 'pr-description-unavailable'],
    reviews: [
      {
        author: 'ReviewerA',
        state: 'APPROVED',
        commit: HEAD,
        matchesHead: true,
        body: 'First review',
        bodyTruncated: false,
        submittedAt: TIME,
      },
      {
        author: 'ReviewerB',
        state: 'COMMENTED',
        commit: HEAD,
        matchesHead: true,
        body: 'Second review',
        bodyTruncated: false,
        submittedAt: '',
      },
    ],
  };

  let reviewResponse = partialReview;
  const { dom, doc, advance } = openDom((url, options) => {
    if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/review') {
      return reply(reviewResponse);
    }
    return defaultFetch(url, options);
  });
  try {
    click(doc, '[data-go="project"]');
    await waitFor(() => doc.querySelector('[data-review-number="13"]'), 'PR link');
    click(doc, '[data-review-number="13"]');
    await waitFor(() => text(doc, '#githubReviewContent').includes('ReviewerA'), 'Review rendered');
    const content = text(doc, '#githubReviewContent');
    assert.match(content, /2026-12-01 12:00:00 UTC/, 'formatted submittedAt timestamp');
    assert.match(content, /time unknown/i, 'missing submittedAt fallback');
    assert.match(content, /Title truncated\./, 'titleTruncated warning');
    assert.match(content, /PR description unavailable\./, 'bodyMissing warning');
    assert.match(content, /Review history is partial\./, 'reviewsPartial warning');

    // Now test bodyTruncated warning
    reviewResponse = {
      ...partialReview,
      body: 'Truncated body text',
      bodyMissing: false,
      bodyTruncated: true,
    };
    advance(60_001);
    click(doc, '#githubReviewRefresh');
    await waitFor(() => text(doc, '#githubReviewContent').includes('Truncated body text'), 'updated Review');
    assert.match(text(doc, '#githubReviewContent'), /PR description truncated\./, 'bodyTruncated warning');
  } finally {
    dom.window.close();
  }
});

test('empty repositories disables Project and Milestone refresh buttons while failed repo load keeps them enabled', async () => {
  const emptyDom = openDom((url, options) => {
    if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/repos') {
      return reply({ repositories: [] });
    }
    return defaultFetch(url, options);
  });
  try {
    await waitFor(() => text(emptyDom.doc, '#overview-milestone-status').includes('No repositories configured'), 'Floor empty repos');
    assert.equal(emptyDom.doc.querySelector('#overview-milestone-refresh').disabled, true, 'Milestone refresh disabled on empty allowlist');
    click(emptyDom.doc, '[data-go="project"]');
    await waitFor(() => text(emptyDom.doc, '#githubProjectStatus').includes('No repositories configured'), 'Project empty repos');
    assert.equal(emptyDom.doc.querySelector('#githubProjectRefresh').disabled, true, 'Project refresh disabled on empty allowlist');
  } finally {
    emptyDom.dom.window.close();
  }

  const failedDom = openDom((url, options) => {
    if (new URL(String(url), 'http://127.0.0.1').pathname === '/api/github/repos') {
      return reply({ error: 'unavailable' }, false, 503);
    }
    return defaultFetch(url, options);
  });
  try {
    await waitFor(() => text(failedDom.doc, '#overview-milestone-status').includes('Repositories are unavailable'), 'Floor failed repos');
    assert.equal(failedDom.doc.querySelector('#overview-milestone-refresh').disabled, false, 'Milestone refresh stays enabled on failed repos');
    click(failedDom.doc, '[data-go="project"]');
    await waitFor(() => text(failedDom.doc, '#githubProjectStatus').includes('Repositories are unavailable'), 'Project failed repos');
    assert.equal(failedDom.doc.querySelector('#githubProjectRefresh').disabled, false, 'Project refresh stays enabled on failed repos');
  } finally {
    failedDom.dom.window.close();
  }
});

test('pagehide clears Project and Review auto-refresh timers', async (t) => {
  for (const target of ['project', 'review']) {
    await t.test(target, async () => {
      let calls = 0;
      const { dom, doc, advance, tick } = openDom((url, options) => {
        if (new URL(String(url), 'http://127.0.0.1').pathname === `/api/github/${target}`) {
          calls++;
        }
        return defaultFetch(url, options);
      });
      try {
        click(doc, '[data-go="project"]');
        await waitFor(() => text(doc, '#githubProjectStatus').includes('Updated'), 'Project loaded');
        if (target === 'review') {
          click(doc, '[data-review-number="13"]');
          await waitFor(() => text(doc, '#githubReviewStatus').includes('Updated'), 'Review loaded');
        }
        assert.equal(calls, 1);
        dom.window.dispatchEvent(new dom.window.Event('pagehide'));
        advance(600_005);
        tick();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(calls, 1, `pagehide must clear the ${target} auto-refresh timer`);
      } finally {
        dom.window.close();
      }
    });
  }
});
