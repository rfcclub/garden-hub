// Real headless Chrome CDP end-to-end check for Floor -> Project -> Review.
// Skips explicitly if no Chrome/Chromium executable is installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { teardownChildTree } from './ghub-child-teardown.mjs';

const ATTACK = '<img id="ui-attack" src=x onerror="window.uiAttack=true">';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const TIME = '2026-12-01T12:00:00.000Z';
const DIFF = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function launchChrome(chromePath, profileDir) {
  const proc = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });

  let stderr = '';
  const debugPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools: ${stderr.slice(0, 400)}`)), 15_000);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)); });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });

  // Discover the page target WebSocket URL.
  let wsUrl = null;
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (res.ok) {
      const targets = await res.json();
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(wsUrl, 'Failed to locate Chrome page DevTools target');
  return { proc, wsUrl };
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connection timed out')), 10_000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
      return;
    }
    const handlers = listeners.get(msg.method);
    if (handlers) {
      for (const handler of handlers) handler(msg.params);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(method, handler) {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(handler);
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page evaluation failed: ${result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }

  async function waitForExpr(expression, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await evaluate(expression);
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  return { ws, send, on, evaluate, waitForExpr };
}

test('headless Chrome CDP end-to-end: Floor -> Project -> repo switch -> Review -> XSS inert -> rate-limit stale -> layout', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome/Chromium binary not found (set CHROME_PATH to run real browser check)');
    return;
  }

  let failRateLimited = false;
  const githubRunner = async (args) => {
    const path = args[1] || '';
    const isDiff = args.includes('Accept: application/vnd.github.v3.diff');
    const jsonReply = (value) => ({ text: JSON.stringify(value), truncated: false, linkPresent: false });

    if (path.includes('/milestones?')) {
      return jsonReply([{ number: 1, title: 'Fixture milestone', state: 'open', open_issues: 1, closed_issues: 2 }]);
    }
    if (path === 'repos/example/project/issues?state=open&per_page=100') {
      return jsonReply([
        { number: 12, title: ATTACK, state: 'open' },
        { number: 13, title: `PR ${ATTACK}`, state: 'open', pull_request: {} },
      ]);
    }
    if (path === 'repos/example/other/issues?state=open&per_page=100') {
      return jsonReply([{ number: 99, title: 'Other repo issue', state: 'open' }]);
    }
    if (path === 'repos/example/project/pulls/13') {
      if (failRateLimited) {
        const err = new Error('unavailable');
        err.reason = 'rate-limited';
        throw err;
      }
      if (isDiff) return { text: DIFF, truncated: false, linkPresent: false };
      return jsonReply({
        number: 13,
        title: `PR ${ATTACK}`,
        body: 'Fixture description',
        state: 'open',
        head: { sha: HEAD, repo: { full_name: 'example/project' } },
        base: { sha: BASE },
      });
    }
    if (path === 'repos/example/project/pulls/13/reviews?per_page=100') {
      return jsonReply([{
        user: { login: 'Reviewer' },
        state: 'APPROVED',
        commit_id: HEAD,
        body: ATTACK,
        submitted_at: TIME,
      }]);
    }
    if (path === 'repos/example/project/pulls/13/files?per_page=100') {
      return jsonReply([{ filename: 'openspec/changes/example/intent.md', status: 'modified' }]);
    }
    if (path.startsWith('repos/example/project/contents/openspec/changes/example/intent.md')) {
      return jsonReply({
        type: 'file',
        path: 'openspec/changes/example/intent.md',
        encoding: 'base64',
        content: Buffer.from(`Fixture intent ${ATTACK}`).toString('base64'),
      });
    }
    throw new Error(`unexpected github path: ${path}`);
  };

  const server = createDashboardServer({
    config: { repositories: ['example/project', 'example/other'] },
    githubRunner,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const profileDir = mkdtempSync(join(tmpdir(), 'ghub-chrome-'));
  let proc = null;
  let ws = null;
  let leftoverProfileDir = null;

  try {
    const launched = await launchChrome(chromePath, profileDir);
    proc = launched.proc;
    const cdp = await connectCdp(launched.wsUrl);
    ws = cdp.ws;

    const consoleErrors = [];
    const exceptions = [];
    const apiRequests = [];

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args?.map((arg) => arg.value ?? arg.description).join(' ') || 'console error');
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      exceptions.push(params.exceptionDetails?.text || 'uncaught exception');
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      const reqUrl = params.request?.url || '';
      if (reqUrl.startsWith(`${baseUrl}/api/`)) {
        apiRequests.push({ url: reqUrl, method: params.request.method });
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    // Allow advancing performance.now() past the 60s manual refresh throttle.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origNow = performance.now.bind(performance);
        window.__clockOffset = 0;
        Object.defineProperty(performance, 'now', {
          configurable: true,
          value: () => origNow() + window.__clockOffset,
        });
      })();`,
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await cdp.waitForExpr(
      `document.querySelector('[data-go="floor"]')?.getAttribute('aria-current') === 'page'`,
      'Floor initialized by app.js',
    );

    // Open Project view
    await cdp.evaluate(`document.querySelector('[data-go="project"]').click()`);
    await cdp.waitForExpr(
      `document.querySelector('#githubProjectItems')?.textContent.includes('#12')`,
      'Project items loaded',
    );

    const repoOptions = await cdp.evaluate(
      `Array.from(document.querySelectorAll('#githubRepo option')).map(o => o.value)`,
    );
    assert.deepEqual(repoOptions, ['example/project', 'example/other']);

    const projectCheck = await cdp.evaluate(`({
      itemsText: document.querySelector('#githubProjectItems')?.textContent || '',
      attackEl: document.querySelector('#ui-attack') !== null,
      uiAttack: window.uiAttack,
    })`);
    assert.ok(projectCheck.itemsText.includes(ATTACK), 'hostile string rendered as text');
    assert.equal(projectCheck.attackEl, false, 'hostile element must not be injected');
    assert.equal(projectCheck.uiAttack, undefined, 'hostile script must not execute');

    // Switch repo to example/other
    await cdp.evaluate(`(() => {
      const sel = document.querySelector('#githubRepo');
      sel.value = 'example/other';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitForExpr(
      `document.querySelector('#githubProjectItems')?.textContent.includes('Other repo issue')`,
      'other repo items loaded',
    );

    // Switch back to example/project and open PR #13 Review
    await cdp.evaluate(`(() => {
      const sel = document.querySelector('#githubRepo');
      sel.value = 'example/project';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitForExpr(
      `Boolean(document.querySelector('[data-review-number="13"]'))`,
      'PR #13 link restored',
    );
    await cdp.evaluate(`document.querySelector('[data-review-number="13"]').click()`);
    await cdp.waitForExpr(
      `document.querySelector('#githubReviewContent')?.textContent.includes('${HEAD}')`,
      'Review view rendered',
    );

    const reviewCheck = await cdp.evaluate(`({
      notice: document.querySelector('#githubReviewNotice')?.textContent || '',
      content: document.querySelector('#githubReviewContent')?.textContent || '',
      attackEl: document.querySelector('#ui-attack') !== null,
      uiAttack: window.uiAttack,
    })`);
    assert.match(reviewCheck.notice, /not a review or approval/i, 'no-approval notice present');
    assert.ok(reviewCheck.content.includes(HEAD), 'head SHA present');
    assert.ok(reviewCheck.content.includes(BASE), 'base SHA present');
    assert.ok(reviewCheck.content.includes('openspec/changes/example/intent.md'), 'intent provenance present');
    assert.ok(reviewCheck.content.includes('Fixture intent'), 'intent text present');
    assert.ok(reviewCheck.content.includes('APPROVED'), 'review state present');
    assert.match(reviewCheck.content, /2026-12-01 12:00:00 UTC/, 'formatted review timestamp present');
    assert.ok(reviewCheck.content.includes('+new'), 'diff content present');
    assert.equal(reviewCheck.attackEl, false, 'hostile element must not be injected in Review');
    assert.equal(reviewCheck.uiAttack, undefined, 'hostile script must not execute in Review');

    // Trigger a rate-limited failure on manual refresh
    failRateLimited = true;
    await cdp.evaluate(`window.__clockOffset += 65000; document.querySelector('#githubReviewRefresh').click();`);
    await cdp.waitForExpr(
      `(() => { const s = document.querySelector('#githubReviewStatus')?.textContent || ''; return !/Refreshing/i.test(s) && /stale/i.test(s); })()`,
      'stale Review status after rate-limited refresh',
    );
    const staleStatus = await cdp.evaluate(`document.querySelector('#githubReviewStatus')?.textContent || ''`);
    assert.match(staleStatus, /rate limit/i, `expected rate-limit stale message, got: ${staleStatus}`);
    const stillHasHead = await cdp.evaluate(`document.querySelector('#githubReviewContent')?.textContent.includes('${HEAD}')`);
    assert.equal(stillHasHead, true, 'cached Review content remains visible when stale');

    // Check desktop (1280x800) layout has no horizontal overflow
    const desktopOverflow = await cdp.evaluate(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(
      desktopOverflow.scrollWidth <= desktopOverflow.innerWidth,
      `desktop horizontal overflow: scrollWidth=${desktopOverflow.scrollWidth} > innerWidth=${desktopOverflow.innerWidth}`,
    );

    // Check mobile (390x844) layout has no horizontal overflow
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const mobileOverflow = await cdp.evaluate(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(
      mobileOverflow.scrollWidth <= mobileOverflow.innerWidth,
      `mobile horizontal overflow: scrollWidth=${mobileOverflow.scrollWidth} > innerWidth=${mobileOverflow.innerWidth}`,
    );

    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(exceptions, [], `unexpected page exceptions: ${exceptions.join('; ')}`);
    assert.ok(apiRequests.length >= 4, 'expected multiple /api/* requests');
    assert.ok(
      apiRequests.every((req) => req.method === 'GET'),
      `all /api/* requests must be GET: ${JSON.stringify(apiRequests)}`,
    );
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    // Kill Chrome's whole process group, not just the parent: helpers that
    // outlive the parent keep writing into the profile dir (#91).
    const teardown = await teardownChildTree({ proc, dir: profileDir });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    // Throwing from `finally` replaces whatever the body was already throwing,
    // so a leaked profile dir must never mask the real failure. Record it and
    // surface it only when the body itself succeeded.
    if (!teardown.removed) leftoverProfileDir = profileDir;
  }
  assert.equal(leftoverProfileDir, null, `could not remove the Chrome profile dir ${leftoverProfileDir}`);
});
