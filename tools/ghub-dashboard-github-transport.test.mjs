// The GitHub transport is exercised via real local TLS and the dashboard HTTP
// routes. All credentials, repository names and response bodies are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const customIntentPath = 'docs/example/goal.md';
const initialHead = 'a'.repeat(40), baseHead = 'b'.repeat(40);
const subject = process.env.GHUB_TEST_SUBJECT || new URL('./ghub-dashboard.mjs', import.meta.url).href;
const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
const metadata = { number: 42, title: 'Fixture PR', body: 'Fixture body', state: 'open',
  head: { sha: initialHead, repo: { full_name: 'allowed/project' } }, base: { sha: baseHead } };

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-transport-'));
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=api.github.com',
    '-addext', 'subjectAltName=DNS:api.github.com'], { stdio: 'ignore' });
  if (generated.error || generated.status !== 0) throw new Error('local TLS certificate generation failed');
  let mode = null, pendingBarrier = null;
  const requests = [], outsideConnections = [], sockets = new Set(), rawSockets = new Set(), timers = new Set();
  let proxyAttempts = 0;
  const api = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const path = req.url;
    const accept = req.headers.accept || '';
    const stage = path.includes('/milestones?') ? 'milestones' : path.includes('/issues?') ? 'project' :
      path.includes('/reviews?') ? 'reviews' : path.includes('/files?') ? 'files' :
      path.includes('/contents/') ? 'intent' : accept.includes('diff') ? 'diff' : 'metadata';
    const count = requests.filter(item => item.stage === stage).length + 1;
    requests.push({ path, stage, count, auth: req.headers.authorization === 'Bearer fixture-preferred' ? 'preferred' :
      req.headers.authorization === 'Bearer fixture-secondary' ? 'secondary' : req.headers.authorization ? 'other' : 'none',
      accept, userAgent: !!req.headers['user-agent'], method: req.method });
    if (mode?.strictHeaders && (!req.headers['user-agent'] ||
        !(stage === 'diff' ? /application\/vnd\.github(?:\.v3)?\.diff/i : /application\/(?:vnd\.github(?:\.v3)?\+json|json)/i).test(accept))) {
      res.writeHead(400); return res.end();
    }
    if (mode?.kind === 'stall' && stage === 'project' && count === 1) {
      if (mode.stage === 'headers') return;
      if (mode.stage === 'body') {
        res.writeHead(200, { 'content-type': 'application/json' }); res.write('[');
        const timer = setInterval(() => { if (!res.destroyed) res.write(' '); }, 200);
        timers.add(timer); res.once('close', () => { clearInterval(timer); timers.delete(timer); });
        return;
      }
    }
    if (mode?.kind === 'barrier' && stage === 'metadata') {
      if (count === 1) { pendingBarrier = res; return; }
      if (count === 2) { res.writeHead(429, { 'retry-after': '120' }); return res.end(); }
    }
    const selected = mode?.kind === 'sequence' && mode.stage === stage ? mode.responses[count - 1] :
      mode?.kind === 'response' && mode.stage === stage &&
      (mode.repeat ? count <= mode.repeat : (mode.occurrence ?? 1) === count) ? mode : null;
    if (selected) {
      res.writeHead(selected.status, selected.headers || {});
      if (selected.abort) { res.write(selected.body ?? '['); setTimeout(() => res.destroy(), 10); return; }
      return res.end(selected.body ?? (stage === 'diff' ? diff : stage === 'reviews' || stage === 'files' ? '[]' : JSON.stringify([{ number: 1, title: 'Fixture issue', state: 'open' }])));
    }
    if (mode && !['response', 'sequence'].includes(mode.kind) && mode.stage === stage && (mode.occurrence ?? 1) === count) {
      const destination = mode.destination === 'self' ? 'https://api.github.com/repos/allowed/project/redirected' :
        mode.destination === 'other-repo' ? 'https://api.github.com/repos/outside/project/redirected' :
        'https://other.example/redirected';
      res.writeHead(mode.status, { location: destination });
      return res.end();
    }
    res.writeHead(200, { 'content-type': stage === 'diff' ? 'text/plain' : 'application/json' });
    if (path.endsWith('/redirected')) return res.end(JSON.stringify([{ number: 99, title: 'Redirected', state: 'open' }]));
    if (stage === 'project') return res.end(JSON.stringify([{ number: 1, title: 'Fixture issue', state: 'open' },
      { number: 42, title: 'Fixture PR', state: 'open', pull_request: {} }]));
    if (stage === 'reviews') return res.end('[]');
    if (stage === 'diff') return res.end(diff);
    if (stage === 'files') return res.end(JSON.stringify([{ filename: mode?.intentPath || 'openspec/changes/example/intent.md', status: 'modified' }]));
    if (stage === 'intent') return res.end(JSON.stringify({ type: 'file', path: mode?.intentPath || 'openspec/changes/example/intent.md',
      encoding: 'base64', content: Buffer.from('Fixture intent').toString('base64') }));
    return res.end(JSON.stringify(metadata));
  });
  const raw = net.createServer(socket => { rawSockets.add(socket); socket.once('close', () => rawSockets.delete(socket)); });
  const proxy = http.createServer((_, res) => { res.writeHead(403); res.end(); });
  proxy.on('connect', (req, socket) => {
    if (req.url !== 'api.github.com:443') { outsideConnections.push(req.url); socket.destroy(); return; }
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    proxyAttempts++;
    if (mode?.kind === 'stall' && proxyAttempts === 1 && mode.stage === 'dns') return;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (mode?.kind === 'stall' && proxyAttempts === 1 && mode.stage === 'tls') return;
    api.emit('connection', socket);
  });
  await Promise.all([new Promise((resolve, reject) => { api.once('error', reject); api.listen(0, '127.0.0.1', resolve); }),
    new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); }),
    new Promise((resolve, reject) => { raw.once('error', reject); raw.listen(0, '127.0.0.1', resolve); })]);
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const childCode = `
    import https from 'node:https';
    import http from 'node:http';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { urlToHttpOptions } from 'node:url';
    const clockSteps = process.env.FIXTURE_CLOCK_STEPS ? JSON.parse(process.env.FIXTURE_CLOCK_STEPS) : null;
    let clockOffset = 0;
    if (clockSteps) {
      const originMs = Date.now(), originPerf = performance.now(), originHr = process.hrtime.bigint();
      Date.now = () => originMs + clockOffset;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => originPerf + clockOffset });
      process.hrtime.bigint = () => originHr + BigInt(clockOffset) * 1000000n;
    }
    if (process.env.FIXTURE_FORBID_SPAWN === '1') {
      for (const name of ['spawn', 'spawnSync', 'exec', 'execFile', 'execSync', 'execFileSync', 'fork']) {
        childProcess[name] = () => { process.send({ event: 'child-attempt' }); throw new Error('fixture forbids subprocesses'); };
      }
    }
    const original = https.request;
    let outboundCount = 0;
    https.request = function(input, ...args) {
      const options = typeof input === 'string' || input instanceof URL ? urlToHttpOptions(new URL(input)) : { ...input };
      if (args[0] && typeof args[0] === 'object') Object.assign(options, args.shift());
      const host = String(options.hostname || options.host || '').replace(/:443$/, '');
      process.send({ event: 'outbound', host });
      if (host !== 'api.github.com') throw new Error('fixture blocked non-API destination');
      outboundCount++;
      if (['dns', 'late-dns'].includes(process.env.FIXTURE_STALL) && outboundCount === 1) {
        const lookup = process.env.FIXTURE_STALL === 'late-dns'
          ? (_host, _options, callback) => setTimeout(() => callback(null, '127.0.0.1', 4), 10150) : () => {};
        return original.call(https, { ...options, hostname: 'api.github.com', port: Number(process.env.FIXTURE_TLS_PORT),
          servername: 'api.github.com', lookup }, ...args);
      }
      const port = process.env.FIXTURE_STALL === 'tls' && outboundCount === 1 ? Number(process.env.FIXTURE_RAW_PORT) : Number(process.env.FIXTURE_TLS_PORT);
      return original.call(https, { ...options, hostname: '127.0.0.1', port, servername: 'api.github.com' }, ...args);
    };
    https.get = function(...args) { const request = https.request(...args); request.end(); return request; };
    syncBuiltinESMExports();
    if (process.env.FIXTURE_PROXY_CONTROL === '1') {
      await new Promise((resolve, reject) => {
        const control = original.call(https, { hostname: 'api.github.com', port: 443, path: '/global-proxy-control',
          lookup: (_host, _opts, cb) => cb(null, '127.0.0.1', 4) }, response => {
          response.resume(); response.once('end', resolve);
        });
        control.on('error', reject); control.end();
      });
    }
    const { createDashboardServer } = await import(process.env.GHUB_TEST_SUBJECT);
    const server = createDashboardServer({ config: { repositories: ['allowed/project', 'allowed/other'], ...(process.env.FIXTURE_INTENT_PATH ? { intentPath: process.env.FIXTURE_INTENT_PATH } : {}) } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      const routes = JSON.parse(process.env.FIXTURE_ROUTES);
      const requestRoute = async (route, index) => {
        if (clockSteps) clockOffset = clockSteps[index];
        const result = await new Promise((resolve, reject) => {
          const request = http.get({ hostname: '127.0.0.1', port: server.address().port, path: route,
            agent: new http.Agent() }, response => {
            let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
            response.once('end', () => { try { resolve({ status: response.statusCode, body: JSON.parse(body) }); } catch (error) { reject(error); } });
          });
          request.on('error', reject);
        });
        if (process.env.FIXTURE_CONCURRENT === '1') process.send({ event: 'request-completed', status: result.status });
        return result;
      };
      const results = [];
      if (process.env.FIXTURE_CONCURRENT === '1') results.push(...await Promise.all(routes.map(requestRoute)));
      else for (let i = 0; i < routes.length; i++) results.push(await requestRoute(routes[i], i));
      process.send({ event: 'result', ...results[0], results });
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  `;
  async function query(route, options = {}) {
    mode = options.redirect ?? options.response ?? (options.barrier ? { kind: 'barrier' } : null) ?? (options.stall ? { kind: 'stall', stage: options.stall } : null);
    if (options.intentPath) mode = { ...mode, intentPath: customIntentPath };
    if (options.strictHeaders) mode = { ...(mode ?? {}), kind: mode?.kind ?? 'strict-headers', strictHeaders: true };
    pendingBarrier = null; proxyAttempts = 0;
    requests.length = 0; outsideConnections.length = 0;
    const env = { ...process.env, GHUB_TEST_SUBJECT: subject, FIXTURE_TLS_PORT: String(api.address().port),
      FIXTURE_RAW_PORT: String(raw.address().port), FIXTURE_ROUTES: JSON.stringify(Array.isArray(route) ? route : [route]), GH_CONFIG_DIR: dir, GH_TOKEN: options.token ?? 'fixture-preferred',
      GITHUB_TOKEN: options.secondToken ?? 'fixture-secondary', GH_HOST: 'github.com',
      GH_NO_UPDATE_NOTIFIER: '1', NODE_EXTRA_CA_CERTS: cert, SSL_CERT_FILE: cert,
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
      http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' };
    if (options.intentPath) env.FIXTURE_INTENT_PATH = options.intentPath;
    if (options.proxyControl) env.FIXTURE_PROXY_CONTROL = '1'; else delete env.FIXTURE_PROXY_CONTROL;
    if (options.stall) env.FIXTURE_STALL = options.stall; else delete env.FIXTURE_STALL;
    if (options.clockSteps) env.FIXTURE_CLOCK_STEPS = JSON.stringify(options.clockSteps); else delete env.FIXTURE_CLOCK_STEPS;
    if (options.barrier) env.FIXTURE_CONCURRENT = '1'; else delete env.FIXTURE_CONCURRENT;
    if (options.missingGh) env.PATH = '/nonexistent';
    if (options.forbidSpawn) env.FIXTURE_FORBID_SPAWN = '1'; else delete env.FIXTURE_FORBID_SPAWN;
    if (options.untrusted) { env.NODE_EXTRA_CA_CERTS = join(dir, 'missing-ca.pem'); env.SSL_CERT_FILE = join(dir, 'missing-ca.pem'); env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; }
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '', result, outbound = [], childAttempts = 0;
    child.stderr.setEncoding('utf8'); child.stderr.on('data', value => { stderr += value; });
    child.on('message', message => { if (message.event === 'result') result = message; if (message.event === 'outbound') outbound.push(message.host); if (message.event === 'child-attempt') childAttempts++;
      if (message.event === 'request-completed' && message.status === 503 && pendingBarrier) {
        const waiting = pendingBarrier; pendingBarrier = null;
        waiting.writeHead(200, { 'content-type': 'application/json' }); waiting.end(JSON.stringify(metadata));
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
    const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    clearTimeout(timer);
    assert.equal(exit, 0, `dashboard fixture failed to complete: ${stderr.slice(0, 500)}`);
    assert.ok(result, 'dashboard fixture must return a response');
    return { ...result, requests: [...requests], outsideConnections: [...outsideConnections], outbound, childAttempts, proxyAttempts };
  }
  async function close() {
    for (const timer of timers) clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    for (const socket of rawSockets) socket.destroy();
    api.closeAllConnections();
    await Promise.all([new Promise(resolve => api.close(resolve)), new Promise(resolve => proxy.close(resolve)), new Promise(resolve => raw.close(resolve))]);
    rmSync(dir, { recursive: true, force: true });
  }
  return { query, close };
}

const project = '/api/github/project?repo=allowed%2Fproject';
const otherProject = '/api/github/project?repo=allowed%2Fother';
const review = '/api/github/review?repo=allowed%2Fproject&number=42';

test('GitHub HTTPS boundary: valid projections, rejected redirects and configured scope', async t => {
  const f = await fixture();
  t.after(() => f.close());
  await t.test('positive Project and Review controls use allowed endpoint paths', async () => {
    const p = await f.query(project), r = await f.query(review);
    assert.equal(p.status, 200); assert.equal(p.body.repo, 'allowed/project');
    assert.equal(r.status, 200); assert.equal(r.body.head, initialHead);
    assert.deepEqual(r.requests.map(x => x.stage), ['metadata', 'reviews', 'diff', 'files', 'intent', 'metadata']);
    assert.ok([...p.requests, ...r.requests].every(x => x.method === 'GET' && x.userAgent));
  });
  for (const code of [301, 302, 303, 307, 308]) for (const destination of ['self', 'other-repo', 'other-host']) {
    await t.test(`Project refuses ${code} redirect to ${destination}`, async () => {
      const result = await f.query(project, { redirect: { stage: 'project', status: code, destination } });
      assert.equal(result.requests.length, 1, 'no second request may follow a redirect');
      assert.deepEqual(result.outsideConnections, [], 'no connection may leave the fixed API origin');
      assert.equal(result.status, 503);
    });
  }
  for (const stage of ['metadata', 'reviews', 'diff', 'files', 'intent', 'metadata-final']) {
    for (const status of [301, 302, 303, 307, 308]) for (const destination of ['self', 'other-repo', 'other-host']) {
      await t.test(`Review refuses ${status} redirect to ${destination} during ${stage}`, async () => {
        const selected = stage === 'metadata-final' ? 'metadata' : stage;
        const occurrence = stage === 'metadata-final' ? 2 : 1;
        const result = await f.query(review, { redirect: { stage: selected, occurrence, status, destination } });
        assert.ok(result.requests.some(x => x.stage === selected && x.count === occurrence), 'fixture must hit the intended stage');
        assert.equal(result.requests.some(x => x.path.endsWith('/redirected')), false, 'no redirect may be followed');
        assert.deepEqual(result.outsideConnections, [], 'no connection may leave the fixed API origin');
        if (result.status === 200) assert.equal(result.body.complete, false);
        else assert.equal(result.status, 503);
      });
    }
  }

  for (const [label, status, headers] of [
    ['206 Partial Content', 206, { 'content-type': 'application/json' }],
    ['200 with Content-Range', 200, { 'content-type': 'application/json', 'content-range': 'items 0-0/2' }],
    ['unsupported gzip', 200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }],
  ]) {
    await t.test(`Project rejects ${label} rather than reporting a complete result`, async () => {
      const result = await f.query(project, { response: { kind: 'response', stage: 'project', status, headers } });
      assert.equal(result.status, 503);
    });
  }
  for (const [label, status, headers] of [
    ['206 Partial Content', 206, { 'content-type': 'text/plain' }],
    ['200 with Content-Range', 200, { 'content-type': 'text/plain', 'content-range': 'bytes 0-3/20' }],
  ]) {
    await t.test(`Review does not treat a ${label} diff as complete`, async () => {
      const result = await f.query(review, { response: { kind: 'response', stage: 'diff', status, headers } });
      assert.equal(result.status, 200); assert.equal(result.body.diffAvailable, false); assert.equal(result.body.complete, false);
    });
  }
  for (const link of ['<https://api.github.com/example?page=2>; rel="next"', '<https://api.github.com/example?page=1>; rel="prev"', 'invalid link']) {
    await t.test(`Project flags any Link header as partial (${link.includes('next') ? 'next' : link.includes('prev') ? 'previous' : 'malformed'})`, async () => {
      const result = await f.query(project, { response: { kind: 'response', stage: 'project', status: 200,
        headers: { 'content-type': 'application/json', link } } });
      assert.equal(result.status, 200); assert.equal(result.body.partial, true);
      assert.equal(result.requests.length, 1);
    });
  }
  await t.test('Review marks a paginated review list partial without following Link', async () => {
    const result = await f.query(review, { response: { kind: 'response', stage: 'reviews', status: 200,
      headers: { 'content-type': 'application/json', link: '<https://api.github.com/example?page=2>; rel="next"' } } });
    assert.equal(result.status, 200); assert.equal(result.body.reviewsPartial, true); assert.equal(result.body.complete, false);
    assert.equal(result.requests.some(x => x.path.startsWith('/example')), false);
  });
  await t.test('Review does not infer a unique intent from a paginated file list', async () => {
    const body = JSON.stringify([{ filename: 'openspec/changes/example/intent.md', status: 'modified' }]);
    const result = await f.query(review, { response: { kind: 'response', stage: 'files', status: 200, body,
      headers: { 'content-type': 'application/json', link: '<https://api.github.com/example?page=2>; rel="next"' } } });
    assert.equal(result.status, 200); assert.equal(result.body.intent.status, 'unavailable');
    assert.equal(result.requests.some(x => x.stage === 'intent'), false);
  });
  await t.test('JSON cap accepts a complete document at the limit and rejects the next byte', async () => {
    const json = JSON.stringify([{ number: 1, title: 'Fixture issue', state: 'open' }]);
    const exact = json + ' '.repeat(1024 * 1024 - Buffer.byteLength(json));
    const atLimit = await f.query(project, { response: { kind: 'response', stage: 'project', status: 200, body: exact } });
    assert.equal(atLimit.status, 200);
    const oversized = await f.query(project, { response: { kind: 'response', stage: 'project', status: 200, body: exact + ' ' } });
    assert.equal(oversized.status, 503);
  });
  await t.test('malformed UTF-8 and interrupted JSON are unavailable', async () => {
    const invalid = await f.query(project, { response: { kind: 'response', stage: 'project', status: 200,
      body: Buffer.from([0x5b, 0xff, 0x5d]) } });
    assert.equal(invalid.status, 503);
    const aborted = await f.query(project, { response: { kind: 'response', stage: 'project', status: 200,
      headers: { 'content-length': '100' }, body: '[', abort: true } });
    assert.equal(aborted.status, 503);
  });
  await t.test('oversized diffs retain a valid UTF-8 prefix and disclose truncation', async () => {
    const cap = 256 * 1024;
    const body = diff + 'x'.repeat(cap - Buffer.byteLength(diff) - 1) + '\u00e9';
    const result = await f.query(review, { response: { kind: 'response', stage: 'diff', status: 200, body } });
    assert.equal(result.status, 200);
    assert.equal(result.body.diffAvailable, true);
    assert.equal(result.body.diffTruncated, true);
    assert.equal(result.body.complete, false);
    assert.ok(Buffer.byteLength(result.body.diff) <= cap);
    assert.doesNotMatch(result.body.diff, /\uFFFD/);
  });
  await t.test('milestone GET uses the fixed allowed endpoint over the HTTPS transport', async () => {
    const body = JSON.stringify([{ number: 1, title: 'Fixture milestone', state: 'open', open_issues: 1, closed_issues: 2 }]);
    const result = await f.query('/api/github/milestones?repo=allowed/project', { response: {
      kind: 'response', stage: 'milestones', status: 200, body,
    } });
    assert.equal(result.status, 200);
    assert.equal(result.body.milestones[0].closed, 2);
    assert.deepEqual(result.requests.map(request => request.path), ['/repos/allowed/project/milestones?state=all&per_page=100']);
    assert.ok(result.requests.every(request => request.method === 'GET' && request.userAgent));
  });
  await t.test('a truncated diff is incomplete and does not consume quota headers as a complete response', async () => {
    const body = diff + 'x'.repeat(256 * 1024);
    const reset = String(Math.ceil(Date.now() / 1000) + 180);
    const result = await f.query(review, { response: { kind: 'response', stage: 'diff', status: 200, body,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } } });
    assert.equal(result.status, 200);
    assert.equal(result.body.diffTruncated, true);
    assert.equal(result.body.complete, false);
    assert.equal(result.requests.some(request => request.stage === 'files'), true);
  });
  for (const status of [403, 429]) {
    await t.test(`${status} imposes a process-wide cooldown before a second request`, async () => {
      const result = await f.query([project, project], { response: { kind: 'response', stage: 'project', status,
        headers: { 'retry-after': '120' }, body: 'fixture-private-error' } });
      assert.equal(result.results[0].status, 503); assert.equal(result.results[1].status, 503);
      assert.equal(result.requests.length, 1, 'the second client must not make another GitHub request');
      assert.doesNotMatch(JSON.stringify(result.results), /fixture-private-error|fixture-preferred|fixture-secondary/);
    });
  }
  for (const status of [403, 404, 500]) {
    await t.test(`permission ${status} without rate-limit indicators does not cool down another client`, async () => {
      const result = await f.query([project, otherProject], { clockSteps: [0, 1],
        response: { kind: 'response', stage: 'project', status, body: 'fixture-private-error' } });
      assert.deepEqual(result.results.map(x => x.status), [503, 200]);
      assert.equal(result.requests.length, 2);
      assert.doesNotMatch(JSON.stringify(result.results), /fixture-private-error/);
    });
  }
  await t.test('403 with remaining zero is rate-limited without a Retry-After header', async () => {
    const result = await f.query([project, project, project], { clockSteps: [0, 1, 61000],
      response: { kind: 'response', stage: 'project', status: 403, headers: { 'x-ratelimit-remaining': '0' } } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  for (const token of ['', 'fixture-preferred']) {
    await t.test(`successful low quota defers later clients (${token ? 'token' : 'public'})`, async () => {
      const reset = String(Math.ceil(Date.now() / 1000) + 180);
      const result = await f.query([project, project, project], { token, secondToken: '', clockSteps: [0, 1, 182000],
        response: { kind: 'response', stage: 'project', status: 200,
          headers: { 'x-ratelimit-remaining': '6', 'x-ratelimit-reset': reset } } });
      assert.deepEqual(result.results.map(x => x.status), [200, 503, 200]);
      assert.equal(result.requests.length, 2);
    });
  }
  for (const remaining of ['7', 'not-a-number', null]) {
    await t.test(`remaining quota ${remaining ?? 'missing'} does not invent a reserve cooldown`, async () => {
      const headers = remaining === null ? {} : { 'x-ratelimit-remaining': remaining };
      const result = await f.query([project, otherProject], { clockSteps: [0, 1],
        response: { kind: 'response', stage: 'project', status: 200, headers } });
      assert.deepEqual(result.results.map(x => x.status), [200, 200]);
      assert.equal(result.requests.length, 2);
    });
  }
  await t.test('low quota with a missing reset uses a finite one-minute fallback', async () => {
    const result = await f.query([project, otherProject, otherProject], { clockSteps: [0, 1, 61000],
      response: { kind: 'response', stage: 'project', status: 200, headers: { 'x-ratelimit-remaining': '0' } } });
    assert.deepEqual(result.results.map(x => x.status), [200, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  await t.test('low quota on first Review GET preserves identity and reports missing parts incomplete', async () => {
    const reset = String(Math.ceil(Date.now() / 1000) + 180);
    const result = await f.query(review, { response: { kind: 'response', stage: 'metadata', status: 200,
      headers: { 'x-ratelimit-remaining': '6', 'x-ratelimit-reset': reset }, body: JSON.stringify(metadata) } });
    assert.equal(result.status, 200); assert.equal(result.body.head, initialHead);
    assert.equal(result.body.complete, false); assert.equal(result.body.reviewsPartial, true);
    assert.equal(result.body.diffAvailable, false); assert.equal(result.body.intent.status, 'unavailable');
    assert.equal(result.body.headChanged, null); assert.equal(result.body.baseChanged, null);
    assert.deepEqual(result.requests.map(x => x.stage), ['metadata']);
  });
  await t.test('a huge rate-limit deadline cannot keep the process locked after the maximum', async () => {
    const result = await f.query([project, project, project], { clockSteps: [0, 1, 86400001],
      response: { kind: 'response', stage: 'project', status: 429, headers: { 'retry-after': '9'.repeat(400) } } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  for (const header of ['retry-after', 'x-ratelimit-reset']) {
    await t.test(`regression: zero-padded elapsed ${header} uses the minimum cooldown`, async () => {
      for (const value of ['0'.repeat(30), '0'.repeat(30) + '1']) {
        const result = await f.query([project, project, project], { clockSteps: [0, 1, 61000],
          response: { kind: 'response', stage: 'project', status: 429, headers: { [header]: value } } });
        assert.deepEqual(result.results.map(x => x.status), [503, 503, 200], header);
        assert.equal(result.requests.length, 2, header);
      }
    });
  }
  await t.test('regression: a zero-padded small Retry-After keeps its actual duration', async () => {
    const result = await f.query([project, project, project], { clockSteps: [0, 61000, 121000],
      response: { kind: 'response', stage: 'project', status: 429,
        headers: { 'retry-after': '0'.repeat(30) + '120' } } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  for (const remaining of ['0', '1', '6', '7']) {
    await t.test(`zero-padded remaining quota ${remaining} keeps its numeric meaning`, async () => {
      const result = await f.query([project, otherProject, otherProject], { clockSteps: [0, 1, 61000],
        response: { kind: 'response', stage: 'project', status: 200,
          headers: { 'x-ratelimit-remaining': '0'.repeat(30) + remaining } } });
      assert.deepEqual(result.results.map(x => x.status), remaining === '7' ? [200, 200, 200] : [200, 503, 200]);
      assert.equal(result.requests.length, remaining === '7' ? 3 : 2);
    });
  }
  await t.test('repeated fallback cooldowns never grow beyond one hour', async () => {
    const offsets = [0, 60001, 180002, 420003, 900004, 1860005, 3780006, 7380007];
    const result = await f.query(offsets.map(() => project), { clockSteps: offsets,
      response: { kind: 'response', stage: 'project', status: 429, headers: {}, repeat: 7 } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 503, 503, 503, 503, 503, 200]);
    assert.equal(result.requests.length, 8);
  });
  await t.test('a complete successful GET resets consecutive rate-limit backoff', async () => {
    const result = await f.query([project, project, project, project], { clockSteps: [0, 60001, 60002, 120003],
      response: { kind: 'sequence', stage: 'project', responses: [
        { status: 429 }, { status: 200 }, { status: 429 }, { status: 200 },
      ] } });
    assert.deepEqual(result.results.map(x => x.status), [503, 200, 503, 200]);
    assert.equal(result.requests.length, 4);
  });
  for (const [label, headers] of [
    ['missing', {}], ['zero', { 'retry-after': '0' }], ['elapsed', { 'x-ratelimit-reset': '1' }],
    ['malformed', { 'retry-after': 'not-a-number' }], ['very large', { 'retry-after': '9999999999' }],
  ]) {
    await t.test(`a ${label} rate-limit deadline never causes an immediate retry`, async () => {
      const result = await f.query([project, project], { clockSteps: [0, 1],
        response: { kind: 'response', stage: 'project', status: 429, headers, body: 'fixture-private-error' } });
      assert.equal(result.results[0].status, 503); assert.equal(result.results[1].status, 503);
      assert.equal(result.requests.length, 1);
    });
  }
  await t.test('a later valid deadline is not shortened to the one-minute minimum', async () => {
    const result = await f.query([project, project, project], { clockSteps: [0, 61000, 121000],
      response: { kind: 'response', stage: 'project', status: 429, headers: { 'retry-after': '120' } } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  await t.test('the later of a valid reset epoch and Retry-After determines cooldown', async () => {
    const reset = String(Math.ceil(Date.now() / 1000) + 180);
    const result = await f.query([project, project, project], { clockSteps: [0, 121000, 182000],
      response: { kind: 'response', stage: 'project', status: 429,
        headers: { 'retry-after': '120', 'x-ratelimit-reset': reset } } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 200]);
    assert.equal(result.requests.length, 2);
  });
  await t.test('repeated rate limits increase the conservative minimum wait', async () => {
    const result = await f.query([project, project, project, project], { clockSteps: [0, 61000, 122000, 183000],
      response: { kind: 'response', stage: 'project', status: 429, headers: {}, repeat: 2 } });
    assert.deepEqual(result.results.map(x => x.status), [503, 503, 503, 200]);
    assert.equal(result.requests.length, 3);
  });
  await t.test('a 429 blocks the next GET in another already-active Review request', async () => {
    const result = await f.query([review, review], { barrier: true });
    assert.deepEqual(result.results.map(x => x.status), [200, 503]);
    const partial = result.results[0].body;
    assert.equal(partial.complete, false);
    assert.equal(partial.reviewsPartial, true);
    assert.equal(partial.diffAvailable, false);
    assert.equal(partial.intent.status, 'unavailable');
    assert.equal(partial.headChanged, null);
    assert.equal(partial.baseChanged, null);
    assert.deepEqual(result.requests.map(x => x.stage), ['metadata', 'metadata']);
  });
  await t.test('an untrusted certificate stays rejected even if the global TLS override is disabled', async () => {
    const result = await f.query(project, { untrusted: true, missingGh: true });
    assert.equal(result.status, 503); assert.equal(result.requests.length, 0);
    assert.deepEqual(result.outbound, ['api.github.com'], 'a real TLS attempt must be made');
  });
  await t.test('unauthorized token never falls back to an unauthenticated retry or exposes its response', async () => {
    const result = await f.query(project, { response: { kind: 'response', stage: 'project', status: 401,
      headers: { 'content-type': 'text/plain' }, body: 'fixture-private-error' } });
    assert.equal(result.status, 503); assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0].auth, 'preferred');
    assert.doesNotMatch(JSON.stringify(result.body), /fixture-private-error|fixture-preferred|fixture-secondary/);
  });
  await t.test('unauthenticated private-data failure is unavailable and never retried', async () => {
    const result = await f.query(project, { token: '', secondToken: '', missingGh: true,
      response: { kind: 'response', stage: 'project', status: 403, body: 'fixture-private-error' } });
    assert.equal(result.status, 503); assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0].auth, 'none');
    assert.doesNotMatch(JSON.stringify(result.body), /fixture-private-error/);
  });
  await t.test('JSON and diff requests have an application User-Agent and the corresponding Accept header', async () => {
    const result = await f.query(review, { missingGh: true, strictHeaders: true });
    assert.equal(result.status, 200);
    assert.equal(result.proxyAttempts, 0, 'the dedicated agent must ignore the configured global proxy');
    for (const item of result.requests) {
      assert.equal(item.method, 'GET'); assert.ok(item.userAgent);
      if (item.stage === 'diff') assert.match(item.accept, /application\/vnd\.github(?:\.v3)?\.diff/i);
      else assert.match(item.accept, /application\/(?:vnd\.github(?:\.v3)?\+json|json)/i);
    }
  });
  await t.test('an environment-enabled global proxy is used by a control but not by the dashboard transport', async () => {
    const result = await f.query(project, { proxyControl: true, missingGh: true });
    assert.equal(result.status, 200);
    assert.equal(result.proxyAttempts, 1, 'only the global-agent control must use the local proxy');
    assert.deepEqual(result.outbound, ['api.github.com']);
    assert.deepEqual(result.outsideConnections, []);
  });
  await t.test('unallowed repositories and invalid PR numbers make no outbound requests', async () => {
    for (const route of ['/api/github/project?repo=outside%2Fproject', '/api/github/review?repo=allowed%2Fproject&number=0']) {
      const result = await f.query(route);
      assert.ok(result.status === 400 || result.status === 403);
      assert.equal(result.requests.length, 0); assert.equal(result.outbound.length, 0);
    }
  });
  await t.test('public data works without credentials or the gh executable', async () => {
    const result = await f.query(project, { token: '', secondToken: '', missingGh: true, forbidSpawn: true });
    assert.equal(result.status, 200);
    assert.equal(result.requests.length, 1); assert.equal(result.requests[0].auth, 'none');
    assert.equal(result.childAttempts, 0, 'transport must not invoke a CLI or credential helper');
  });
  await t.test('GH_TOKEN takes precedence and GITHUB_TOKEN is the fallback', async () => {
    const preferred = await f.query(project, { token: 'fixture-preferred', secondToken: 'fixture-secondary', missingGh: true });
    assert.equal(preferred.status, 200); assert.equal(preferred.requests[0].auth, 'preferred');
    const fallback = await f.query(project, { token: '', secondToken: 'fixture-secondary', missingGh: true });
    assert.equal(fallback.status, 200); assert.equal(fallback.requests[0].auth, 'secondary');
  });
});

// Separate local fixtures run in parallel so the four real ten-second deadline
// tests do not serially consume forty seconds. The fake lookup never calls back,
// the TCP peer never completes TLS, the HTTP peer stalls headers, and the body
// trickles bytes; the second request proves the projection slot is released.
test('absolute request deadline covers DNS, TLS, headers, and streaming', async () => {
  await Promise.all(['dns', 'late-dns', 'tls', 'headers', 'body'].map(async stage => {
    const f = await fixture();
    try {
      const started = Date.now();
      const result = await f.query([project, project], { stall: stage });
      assert.deepEqual(result.results.map(x => x.status), [503, 200], `${stage}: timeout and subsequent recovery`);
      assert.ok(Date.now() - started < 12000, `${stage}: absolute deadline`);
      assert.equal(result.outbound.length, 2, `${stage}: the direct transport must attempt both requests`);
      if (stage === 'headers' || stage === 'body') assert.equal(result.requests.length, 2);
      else assert.equal(result.requests.length, 1);
    } finally { await f.close(); }
  }));
});

test('STANDALONE-240-4 custom intent reaches the fixed-origin HTTPS transport', async () => {
  const f = await fixture();
  try {
    const result = await f.query('/api/github/review?repo=allowed%2Fproject&number=42', { intentPath: 'docs/{change}/goal.md' });
    assert.equal(result.status, 200);
    assert.equal(result.body.intent.status, 'available');
    assert.equal(result.body.intent.sourcePath, customIntentPath);
    assert.ok(result.requests.some(row => row.path === '/repos/allowed/project/contents/' + customIntentPath + '?ref=' + initialHead));
    assert.deepEqual(result.outsideConnections, []);
  } finally { await f.close(); }
});
