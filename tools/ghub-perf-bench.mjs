// ghub-perf-bench - one command that measures the dashboard (issue #285).
//
//   node tools/ghub-perf-bench.mjs [--out report.json] [--runs 40] [--no-browser]
//   node tools/ghub-perf-bench.mjs --compare base.json head.json
//   node tools/ghub-perf-bench.mjs --check report.json
//
// Measures the polled endpoints (mail threads, agent status, approvals) as p50,
// p95 and response size, and the redraw time of the floor view and of a chat
// dialog in headless Chrome, each on a small and a large generated data set.
// All data is generated here: nothing is read from the user's own stores.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { createDashboardMail } from './ghub-dashboard-mail.mjs';
import { teardownChildTree } from './ghub-child-teardown.mjs';
import { judgeMetric } from './ghub-perf-rules.ts';

export const DATASETS = Object.freeze({
  small: Object.freeze({ threads: 10, agents: 5 }),
  large: Object.freeze({ threads: 1000, agents: 30 }),
});
export const ENDPOINTS = Object.freeze({
  mail_threads: '/api/mail/threads',
  status: '/api/agents',
  approvals: '/api/github/project?repo=bench-org/bench-repo',
});
export const BUDGET_FILE = fileURLToPath(new URL('./ghub-perf-budgets.json', import.meta.url));
const TOKEN = 'bench-session-token';
const REPO = 'bench-org/bench-repo';
const FIXED_TIME = '2026-12-01T12:00:00.000Z';

// --- pure helpers -----------------------------------------------------------

/** Nearest-rank percentile of a list of numbers; `p` in 0..100. */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const round = (value) => Math.round(value * 100) / 100;

export function summarize(samples, bytes) {
  return { p50_ms: round(percentile(samples, 50)), p95_ms: round(percentile(samples, 95)), bytes, runs: samples.length };
}

/** Every metric of a report as a flat `dataset.name.field` map. */
export function flatten(report) {
  const flat = {};
  for (const [set, groups] of Object.entries(report?.datasets ?? {})) {
    for (const [group, metrics] of Object.entries(groups)) {
      for (const [name, entry] of Object.entries(metrics)) {
        for (const [field, value] of Object.entries(entry)) {
          if (field !== 'runs' && typeof value === 'number') flat[`${set}.${name}.${field}`] = value;
        }
      }
    }
  }
  return flat;
}

/**
 * Metrics over their budget, metrics with no budget (`unbudgeted`) and budgeted
 * metrics the report does not hold (`missing`). Each verdict comes from
 * `judgeMetric`, whose laws gdp-wired proves. Over or missing fails the check.
 */
export function checkBudgets(report, budgets) {
  const flat = flatten(report);
  const limits = budgets?.budgets ?? {};
  const over = [];
  const unbudgeted = [];
  const missing = [];
  for (const key of new Set([...Object.keys(flat), ...Object.keys(limits)])) {
    const present = key in flat;
    const budgeted = typeof limits[key] === 'number';
    const verdict = judgeMetric(present ? 1 : 0, budgeted ? 1 : 0, present ? flat[key] : 0, budgeted ? limits[key] : 0);
    if (verdict === 1) over.push({ metric: key, value: flat[key], budget: limits[key] });
    else if (verdict === 2) unbudgeted.push(key);
    else if (verdict === 3) missing.push(key);
  }
  return { ok: over.length === 0 && missing.length === 0, over, unbudgeted, missing };
}

/** Side by side values of two reports with the change of each metric. */
export function compareReports(base, head) {
  const left = flatten(base);
  const right = flatten(head);
  const rows = [];
  for (const key of Object.keys({ ...left, ...right }).sort()) {
    const from = left[key] ?? null;
    const to = right[key] ?? null;
    rows.push({ metric: key, base: from, head: to, change_pct: from && to !== null ? round(((to - from) / from) * 100) : null });
  }
  return rows;
}

export function formatComparison(rows) {
  const cell = (value) => (value === null ? '-' : String(value));
  const lines = ['metric'.padEnd(46) + 'base'.padStart(12) + 'head'.padStart(12) + 'change'.padStart(10)];
  for (const row of rows) {
    const change = row.change_pct === null ? '-' : `${row.change_pct > 0 ? '+' : ''}${row.change_pct}%`;
    lines.push(row.metric.padEnd(46) + cell(row.base).padStart(12) + cell(row.head).padStart(12) + change.padStart(10));
  }
  return lines.join('\n');
}

// --- generated data ---------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
export const agentIds = (count) => Array.from({ length: count }, (_, i) => `agent-${pad(i + 1)}`);

export function generateAgentRecords(count) {
  return agentIds(count).map((id, i) => ({
    id, name: id, harness: ['codex', 'claude', 'omp'][i % 3], state: ['working', 'idle', 'waiting'][i % 3],
    online: true, last_seen: FIXED_TIME, working_directory: `/work/${id}`,
  }));
}

export function generateIssueRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1, title: `Generated issue ${i + 1}`, state: 'open', updated_at: FIXED_TIME, created_at: FIXED_TIME,
    labels: [{ name: i % 2 === 0 ? 'orca:intent' : 'bug' }],
  }));
}

/** Writes `threads` one-message threads, spread over the agents, into `mailDir`. */
export async function seedMail(mailDir, { threads, agents }) {
  const peers = agentIds(agents);
  const mail = createDashboardMail({ mailDir, actor: 'owner', peers });
  for (let i = 0; i < threads; i += 1) {
    await mail.sendMessage({ commandId: `bench-${i}`, to: peers[i % peers.length], body: `Generated message ${i + 1}` });
  }
}

async function startServer(sizes, mailDir, eventsDir) {
  const records = generateAgentRecords(sizes.agents);
  const rows = generateIssueRows(sizes.threads);
  const server = createDashboardServer({
    config: { repositories: [REPO] },
    eventsDir,
    sessionToken: TOKEN,
    mailDir,
    mailActor: 'owner',
    mailPeers: agentIds(sizes.agents),
    agentSources: [{ id: 'agent-runtime', async read() { return { observedAt: FIXED_TIME, records }; } }],
    githubRunner: async () => ({ text: JSON.stringify(rows), truncated: false, linkPresent: false }),
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl }, body: JSON.stringify({ token: TOKEN }),
  });
  if (login.status !== 200) throw new Error(`bench login failed (${login.status})`);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return { server, baseUrl, cookie };
}

// --- endpoint measurement ---------------------------------------------------

export async function measureEndpoint(baseUrl, cookie, path, runs) {
  const samples = [];
  let bytes = 0;
  for (let i = 0; i < runs + 5; i += 1) {
    const started = performance.now();
    const response = await fetch(baseUrl + path, { headers: { cookie, accept: 'application/json' } });
    const text = await response.text();
    const elapsed = performance.now() - started;
    if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
    bytes = Buffer.byteLength(text, 'utf8');
    if (i >= 5) samples.push(elapsed);
  }
  return summarize(samples, bytes);
}

// --- browser measurement ----------------------------------------------------

export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function launchChrome(chromePath, profileDir) {
  const proc = spawn(chromePath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome: ${stderr.slice(0, 300)}`)), 15_000);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code})`)); });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  for (let i = 0; i < 40; i += 1) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const page = response.ok ? (await response.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null;
    if (page) return { proc, wsUrl: page.webSocketDebuggerUrl };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('No Chrome page target');
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let next = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    const entry = msg.id === undefined ? null : pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
    else entry.resolve(msg.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(`Page evaluation failed: ${result.exceptionDetails.text}`);
    return result.result?.value;
  };
  return { ws, send, evaluate };
}

// Records when the floor first shows every agent card, as a time from the start
// of the page load, after the next paint.
const FLOOR_PROBE = (count) => `(() => {
  window.__floorMs = null;
  const check = () => {
    if (window.__floorMs !== null) return;
    if (document.querySelectorAll('#colony-local .colony-agent').length >= ${count}) {
      requestAnimationFrame(() => requestAnimationFrame(() => { if (window.__floorMs === null) window.__floorMs = performance.now(); }));
    }
  };
  new MutationObserver(check).observe(document, { childList: true, subtree: true });
})();`;

// From the click on a card to the first painted message of the chat dialog.
const CHAT_PROBE = `new Promise((resolve, reject) => {
  const card = document.querySelector('#colony-local .colony-agent');
  const list = document.querySelector('#agent-chat-messages');
  if (!card || !list) return reject(new Error('no card'));
  const started = performance.now();
  const timer = setTimeout(() => resolve(null), 20000);
  const done = () => {
    if (!list.dataset.drawn || !list.querySelector('.agent-chat-message')) return;
    observer.disconnect();
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(performance.now() - started); }));
  };
  const observer = new MutationObserver(done);
  observer.observe(list, { childList: true, attributes: true });
  card.click();
})`;

export async function measureBrowser(chromePath, baseUrl, cookie, sizes, runs) {
  const profileDir = mkdtempSync(join(tmpdir(), 'ghub-bench-chrome-'));
  let proc = null;
  let cdp = null;
  try {
    const launched = await launchChrome(chromePath, profileDir);
    proc = launched.proc;
    cdp = await connect(launched.wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const [name, value] = cookie.split('=');
    await cdp.send('Network.setCookie', { name, value, url: baseUrl });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FLOOR_PROBE(sizes.agents) });
    const floor = [];
    const chat = [];
    for (let i = 0; i < runs + 1; i += 1) {
      await cdp.send('Page.navigate', { url: `${baseUrl}/` });
      const deadline = Date.now() + 30_000;
      let drawn = null;
      while (Date.now() < deadline && drawn === null) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        drawn = await cdp.evaluate('window.__floorMs ?? null').catch(() => null);
      }
      if (drawn === null) throw new Error('The floor view did not draw every agent');
      const opened = await cdp.evaluate(CHAT_PROBE);
      if (opened === null) throw new Error('The chat dialog did not draw a message');
      // The first load warms the browser cache and is not counted.
      if (i > 0) { floor.push(drawn); chat.push(opened); }
    }
    return { floor_redraw: summarize(floor, null), chat_redraw: summarize(chat, null) };
  } finally {
    try { cdp?.ws.close(); } catch { /* already closed */ }
    await teardownChildTree({ proc, dir: profileDir }).catch(() => {});
  }
}

// --- the run ----------------------------------------------------------------

export async function runBench({ runs = 40, browserRuns = 5, browser = true, log = () => {} } = {}) {
  const chromePath = browser ? findChrome() : null;
  const report = {
    version: 1,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    generated: DATASETS,
    datasets: {},
    browser: browser ? (chromePath ? 'chrome' : 'not-found') : 'skipped',
  };
  for (const [label, sizes] of Object.entries(DATASETS)) {
    const mailDir = mkdtempSync(join(tmpdir(), 'ghub-bench-mail-'));
    const eventsDir = mkdtempSync(join(tmpdir(), 'ghub-bench-events-'));
    let running = null;
    try {
      log(`${label}: generating ${sizes.threads} threads and ${sizes.agents} agents`);
      await seedMail(mailDir, sizes);
      running = await startServer(sizes, mailDir, eventsDir);
      const endpoints = {};
      for (const [name, path] of Object.entries(ENDPOINTS)) {
        log(`${label}: ${name}`);
        endpoints[name] = await measureEndpoint(running.baseUrl, running.cookie, path, runs);
      }
      report.datasets[label] = { sizes: { ...sizes }, endpoints };
      report.datasets[label].sizes = undefined;
      report.datasets[label] = { endpoints };
      if (chromePath) {
        log(`${label}: redraw in headless Chrome`);
        report.datasets[label].redraw = await measureBrowser(chromePath, running.baseUrl, running.cookie, sizes, browserRuns);
      }
    } finally {
      if (running) await new Promise((resolve) => { running.server.closeAllConnections?.(); running.server.close(resolve); });
      rmSync(mailDir, { recursive: true, force: true });
      rmSync(eventsDir, { recursive: true, force: true });
    }
  }
  return report;
}

// --- command line -----------------------------------------------------------

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function main(argv) {
  const flag = (name) => argv.indexOf(name);
  const value = (name, fallback) => (flag(name) >= 0 ? argv[flag(name) + 1] : fallback);
  if (flag('--compare') >= 0) {
    const [base, head] = argv.slice(flag('--compare') + 1);
    if (!base || !head) throw new Error('usage: --compare base.json head.json');
    console.log(formatComparison(compareReports(readJson(base), readJson(head))));
    return 0;
  }
  if (flag('--check') >= 0) {
    const result = checkBudgets(readJson(argv[flag('--check') + 1]), readJson(value('--budgets', BUDGET_FILE)));
    for (const item of result.over) console.error(`over budget: ${item.metric} = ${item.value} (budget ${item.budget})`);
    for (const key of result.unbudgeted) console.error(`no budget: ${key}`);
    for (const key of result.missing) console.error(`missing from report: ${key}`);
    return result.ok ? 0 : 1;
  }
  const report = await runBench({
    runs: Number(value('--runs', 40)),
    browser: flag('--no-browser') < 0,
    log: (line) => console.error(line),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (flag('--out') >= 0) writeFileSync(value('--out'), text);
  else process.stdout.write(text);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error.message); process.exit(2); });
}
