// Lane and Forge status for paired devices (#372).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';

import { createDashboardServer } from './ghub-dashboard.mjs';
import { forgeBaseUrl, readForgeStatus } from './ghub-forge.mjs';
import { createPairingStore } from './ghub-pairing.mjs';
import { classifyPath } from './ghub-client.mjs';
import { proxyAllows } from './ghub-client-rules.ts';

const OWNER = 'owner-token-owner-token-owner-token-0001';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-device-status-'));
  const origin = await listen(t, createDashboardServer({ sessionToken: OWNER, pairingDir: dir, ...options }));
  const store = createPairingStore({ dir });
  const { code } = await store.issueCode();
  const device = await store.redeem({ code, label: 'Pixel' });
  const call = (path, { method = 'GET', token, headers = {} } = {}) => fetch(origin + path, {
    method, redirect: 'manual', headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
  });
  return { origin, store, device, call };
}

test('DEVICE-STATUS-1 only a paired device token reads lanes and Forge, and only with GET', async (t) => {
  const h = await setup(t, { forgeUrl: null });
  for (const path of ['/api/device/lanes', '/api/device/forge']) {
    assert.equal((await h.call(path)).status, 401, path);
    assert.equal((await h.call(path, { token: OWNER })).status, 401, path);
    assert.equal((await h.call(path, { token: h.device.token, method: 'POST' })).status, 405, path);
    assert.equal((await h.call(path, { token: h.device.token, headers: { origin: 'https://evil.example' } })).status, 403, path);
    assert.equal((await h.call(path, { token: h.device.token })).status, 200, path);
  }
  const lanes = await (await h.call('/api/device/lanes', { token: h.device.token })).json();
  assert.equal(lanes.source, 'unavailable', 'no lane database is not an empty lane');
  const forge = await (await h.call('/api/device/forge', { token: h.device.token })).json();
  assert.equal(forge.source, 'not-configured');
  await h.store.revoke(h.device.device.id);
  assert.equal((await h.call('/api/device/lanes', { token: h.device.token })).status, 401);
});

test('DEVICE-STATUS-2 the Forge view passes a fixed set of fields from a loopback server only', async (t) => {
  const seen = [];
  const forge = createServer((req, res) => {
    seen.push({ path: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v1/health') return res.end('{}');
    res.end(JSON.stringify({ goals: [
      { id: 'g1', title: 'Older', status: 'COMPLETED', items: 3, accepted: 3, updatedAt: '2026-01-01T00:00:00Z', transport: 'secret' },
      { id: 'g2', title: 'Newer', status: 'RUNNING', paused: true, pauseReason: 'waiting', items: -1, updatedAt: '2026-02-01T00:00:00Z' },
    ] }));
  });
  const base = await listen(t, forge);
  const h = await setup(t, { forgeUrl: base });
  const body = await (await h.call('/api/device/forge', { token: h.device.token })).json();
  assert.equal(body.source, 'available');
  assert.equal(body.healthy, true);
  assert.deepEqual(body.goals.map((goal) => goal.id), ['g2', 'g1']);
  assert.equal(body.goals[0].reason, 'waiting');
  assert.equal(body.goals[0].items, null);
  assert.equal('transport' in body.goals[1], false);
  assert.deepEqual(seen.map((entry) => entry.authorization), [undefined, undefined], 'no credential is sent to Forge');

  for (const value of ['http://forge.example:1176', 'http://10.0.0.5', 'file:///etc/passwd', 'http://u:p@127.0.0.1']) {
    assert.equal(forgeBaseUrl(value), null, value);
    assert.equal((await readForgeStatus(value, () => assert.fail('no request'))).source, 'unavailable');
  }
  assert.equal((await readForgeStatus(base, async () => { throw Error('down'); })).source, 'unavailable');
});

test('DEVICE-STATUS-3 a shell forwards exactly the two status reads, with a token', () => {
  assert.equal(classifyPath('GET', '/api/device/lanes'), 8);
  assert.equal(classifyPath('GET', '/api/device/forge'), 8);
  assert.equal(classifyPath('POST', '/api/device/lanes'), 3);
  assert.equal(classifyPath('GET', '/api/device/lanes/x'), 3);
  assert.equal(proxyAllows(0, 8, 1, 0), 1);
  assert.equal(proxyAllows(0, 8, 0, 1), 0);
  assert.equal(proxyAllows(1, 8, 1, 1), 0);
});

test('DEVICE-STATUS-UI the Needs you and Work screens tell unavailable from empty and draw text only', async () => {
  const html = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
  const errors = [];
  const virtualConsole = new VirtualConsole().on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:1/', runScripts: 'outside-only', virtualConsole });
  const doc = dom.window.document;
  const hostile = '<img id="lane-xss" src=x>';
  const old = new Date(Date.now() - 45 * 60 * 1000).toISOString();
  const reply = (value, status = 200) => ({ ok: status < 300, status, json: async () => value, headers: { get: () => 'application/json' } });
  dom.window.fetch = async (url) => {
    const path = String(url).split('?')[0];
    if (path === '/api/client/status') return reply({ paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (path === '/api/hub/api/device/lanes') {
      return reply({ source: 'available', observed_at: new Date().toISOString(), truncated: false, orders: [
        { order_id: 'o1', kind: 'implement', repository: 'o/repo', issue: 7, assignee: hostile, state: 'claimed', claimed_at: old, updated_at: old },
        { order_id: 'o2', kind: 'review', repository: 'o/repo', pull_request: 9, assignee: 'r1', state: 'done', updated_at: old },
      ], worker_roster: { agents: ['idle-one'] }, reviewer_roster: null });
    }
    if (path === '/api/hub/api/device/forge') return reply({ source: 'not-configured', goals: [] });
    return reply({}, 404);
  };
  dom.window.eval(script);
  const until = async (check, label) => {
    for (let i = 0; i < 200; i += 1) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(label);
  };
  try {
    await until(() => doc.querySelectorAll('#attention-list .card').length === 1, 'long-held order shown');
    assert.match(doc.getElementById('attention-list').textContent, /held 45 min/);
    assert.equal(doc.getElementById('lane-xss'), null);
    assert.equal(doc.getElementById('approvals-unavailable').hidden, false);

    doc.querySelector('#tabs [data-tab="work"]').click();
    await until(() => /Held now/.test(doc.getElementById('work-list').textContent), 'work lane');
    assert.match(doc.getElementById('work-list').textContent, /repo #7/);
    assert.match(doc.getElementById('work-list').textContent, /idle-one/);
    assert.doesNotMatch(doc.getElementById('work-list').textContent, /PR 9/);

    doc.querySelector('#work-segments [data-lane="review"]').click();
    assert.match(doc.getElementById('work-list').textContent, /PR 9/);
    assert.match(doc.getElementById('work-list').textContent, /No roster is configured/);

    doc.querySelector('#work-segments [data-lane="forge"]').click();
    await until(() => /not configured/.test(doc.getElementById('work-status').textContent), 'forge state');
    assert.equal(doc.getElementById('work-list').textContent, '');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});
