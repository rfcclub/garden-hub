// Approving waiting issues from a paired client (#265).
// Run: node --test tools/ghub-device-approve.test.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';

import { createDashboardServer, normalizeConfig } from './ghub-dashboard.mjs';
import { createPairingStore } from './ghub-pairing.mjs';
import { approvalAdmitted, deviceMayApprove } from './ghub-device-approve-rules.ts';
import { approvalTransportAllowed, proxyAllows } from './ghub-client-rules.ts';
import { classifyPath, createClientBridge, isGithubIssueUrl, isLoopbackHost } from './ghub-client.mjs';
import { createDesktopHost } from './ghub-desktop.mjs';

const repo = 'example/project';
const labels = { requested: 'orca:intent', approved: 'orca:approved', also: [], skip: ['orca:backlog'] };
const stamp = '2026-01-02T03:04:05Z';

function fakeGithub() {
  const writes = [];
  let gate = null;
  const request = async ({ method, path, body }) => {
    if (method === 'GET') {
      if (gate) await gate;
      return { status: 200, text: JSON.stringify({ number: 7, state: 'open', updated_at: stamp, labels: [{ name: 'orca:intent' }] }) };
    }
    writes.push({ path, body });
    return { status: 200, text: JSON.stringify(body.labels.map(name => ({ name }))) };
  };
  const run = async () => ({
    text: JSON.stringify([
      { number: 7, title: '<img src=x onerror=1> waiting', state: 'open', updated_at: stamp, created_at: stamp, labels: [{ name: 'orca:intent' }] },
      { number: 8, title: 'not asking', state: 'open', updated_at: stamp, created_at: stamp, labels: [{ name: 'bug' }] },
    ]),
  });
  return { request, run, writes, hold(promise) { gate = promise; } };
}

async function setup(t, { master = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-device-approve-'));
  const fake = fakeGithub();
  const server = createDashboardServer({
    config: { repositories: [repo], approvalLabels: labels, approveFromDashboard: master },
    sessionToken: 'owner-token-owner-token-owner-token-0001', approveRequest: fake.request, githubRunner: fake.run,
    pairingDir: dir,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const store = createPairingStore({ dir });
  const pair = async (label = 'Pixel') => {
    const { code } = await store.issueCode();
    return store.redeem({ code, label });
  };
  const call = (path, { method = 'GET', token, body, headers = {} } = {}) => fetch(origin + path, {
    method, redirect: 'manual',
    headers: { origin, ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const grant = (device, enabled = true) => call(`/api/pairing/devices/${device.id}/approval`, {
    method: 'POST', token: 'owner-token-owner-token-owner-token-0001', body: { enabled },
  });
  const approve = (token, extra = {}) => call('/api/device/approve', { method: 'POST', token, body: { repo, number: 7, updatedAt: stamp, ...extra } });
  return { dir, fake, origin, store, pair, call, grant, approve };
}

test('DEVICE-APPROVE-1 the proven rules are the code that runs, on every combination', () => {
  for (let bits = 0; bits < 16; bits++) {
    const [master, token, granted, revoked] = [0, 1, 2, 3].map(i => (bits >> i) & 1);
    const result = deviceMayApprove(master, token, granted, revoked);
    assert.equal(result, master && token && granted && !revoked ? 1 : 0, String(bits));
  }
  for (const allowed of [0, 1]) for (const inFlight of [0, 1]) {
    assert.equal(approvalAdmitted(allowed, inFlight), allowed && !inFlight ? 1 : 0);
  }
  for (const https of [0, 1]) for (const loopback of [0, 1]) {
    assert.equal(approvalTransportAllowed(https, loopback), https || loopback ? 1 : 0);
  }
  for (const method of [0, 1]) for (const hasToken of [0, 1]) for (const secure of [0, 1]) {
    assert.equal(proxyAllows(method, 4, hasToken, secure), method === 0 && hasToken && secure ? 1 : 0);
    assert.equal(proxyAllows(method, 5, hasToken, secure), method === 1 && hasToken && secure ? 1 : 0);
    assert.equal(proxyAllows(method, 3, hasToken, secure), 0);
  }
});

test('DEVICE-APPROVE-2 a device without the grant is refused, then approves once granted, and every approval is recorded without the token', async t => {
  const h = await setup(t);
  const device = await h.pair('Pixel 9');
  assert.equal(device.device.can_approve, false, 'off by default');
  assert.equal((await h.call('/api/device/approvals', { token: device.token })).status, 403);
  assert.equal((await h.approve(device.token)).status, 403);
  assert.deepEqual(h.fake.writes, []);

  assert.equal((await h.grant(device.device)).status, 200);
  const list = await (await h.call('/api/device/approvals', { token: device.token })).json();
  assert.deepEqual(list.issues.map(i => [i.repo, i.number, i.url]), [[repo, 7, 'https://github.com/example/project/issues/7']]);
  const answer = await h.approve(device.token);
  assert.equal(answer.status, 200);
  assert.equal(h.fake.writes.length, 1);

  const log = readFileSync(join(h.dir, 'device-approvals.jsonl'), 'utf8');
  assert.match(log, new RegExp(device.device.id));
  assert.match(log, /Pixel 9/);
  assert.ok(!log.includes(device.token), 'the token is never recorded');
  assert.ok(!readdirSync(h.dir).some(name => name.includes(device.token)));
});

test('DEVICE-APPROVE-3 only the device token works: not the owner token, a missing credential or a foreign origin', async t => {
  const h = await setup(t);
  const device = await h.pair();
  await h.grant(device.device);
  const owner = 'owner-token-owner-token-owner-token-0001';
  assert.equal((await h.call('/api/device/approvals', { token: owner })).status, 401);
  assert.equal((await h.approve(owner)).status, 401);
  assert.equal((await h.call('/api/device/approvals')).status, 401);
  assert.equal((await h.approve(undefined)).status, 401);
  assert.equal((await h.call('/api/device/approvals', { token: device.token, headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await h.approve(device.token, { number: 7 })).status, 200);
  assert.equal(h.fake.writes.length, 1);
});

test('DEVICE-APPROVE-4 approveFromDashboard is the master switch: off, the routes do not exist', async t => {
  const h = await setup(t, { master: false });
  const device = await h.pair();
  await h.grant(device.device);
  assert.equal((await h.call('/api/device/approvals', { token: device.token })).status, 404);
  assert.equal((await h.approve(device.token)).status, 404);
  assert.deepEqual(h.fake.writes, []);
});

test('DEVICE-APPROVE-5 revoking a device stops it at once, and withdrawing the grant does too', async t => {
  const h = await setup(t);
  const device = await h.pair();
  await h.grant(device.device);
  assert.equal((await h.approve(device.token)).status, 200);
  await h.grant(device.device, false);
  assert.equal((await h.approve(device.token)).status, 403);
  await h.grant(device.device, true);
  await h.store.revoke(device.device.id);
  assert.equal((await h.approve(device.token)).status, 401);
  assert.equal((await h.call('/api/device/approvals', { token: device.token })).status, 401);
  assert.equal((await h.grant(device.device)).status, 409, 'a revoked device cannot be granted');
  assert.equal(h.fake.writes.length, 1);
});

test('DEVICE-APPROVE-6 a double tap approves once and the same checks as the dashboard apply', async t => {
  const h = await setup(t);
  const device = await h.pair();
  await h.grant(device.device);
  let release;
  h.fake.hold(new Promise(resolve => { release = resolve; }));
  const first = h.approve(device.token);
  await new Promise(resolve => setTimeout(resolve, 50));
  const second = await h.approve(device.token);
  assert.equal(second.status, 409);
  assert.equal((await second.json()).reason, 'in-progress');
  release();
  assert.equal((await first).status, 200);
  assert.equal(h.fake.writes.length, 1);
  h.fake.hold(null);
  const changed = await h.approve(device.token, { updatedAt: '2026-02-02T00:00:00Z' });
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).reason, 'changed');
  assert.equal((await h.approve(device.token, { repo: 'other/repo' })).status, 403);
  assert.equal(h.fake.writes.length, 1);
});

test('DEVICE-APPROVE-7 the bridge forwards approvals over https or loopback only, and never follows a redirect', async () => {
  const store = { load: () => 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', save() {}, clear() {} };
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { status: 200, json: async () => ({ issues: [] }) }; };
  assert.equal(classifyPath('GET', '/api/device/approvals'), 4);
  assert.equal(classifyPath('POST', '/api/device/approve'), 5);
  assert.equal(classifyPath('POST', '/api/device/approvals'), 3);
  const shared = createClientBridge({ hubUrl: 'http://192.168.1.20:47820', store, fetchImpl });
  await assert.rejects(shared.request({ method: 'GET', path: '/api/device/approvals' }), { reason: 'client-refused' });
  await assert.rejects(shared.request({ method: 'POST', path: '/api/device/approve', body: {} }), { reason: 'client-refused' });
  assert.equal(seen.length, 0, 'nothing leaves on a shared network');
  await shared.request({ method: 'GET', path: '/api/mail/threads' });
  assert.equal(seen.length, 1, 'chat is still allowed there');

  const local = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store, fetchImpl });
  assert.equal((await local.request({ method: 'GET', path: '/api/device/approvals' })).status, 200);
  assert.equal(seen.at(-1).init.redirect, 'manual');
  const secure = createClientBridge({ hubUrl: 'https://hub.example.com', store, fetchImpl });
  assert.equal((await secure.request({ method: 'POST', path: '/api/device/approve', body: { repo, number: 7, updatedAt: stamp } })).status, 200);

  const redirecting = createClientBridge({ hubUrl: 'http://127.0.0.1:47820', store,
    fetchImpl: async () => ({ status: 302, json: async () => null }) });
  await assert.rejects(redirecting.request({ method: 'GET', path: '/api/device/approvals' }), { reason: 'redirect-refused' });
  assert.equal(isLoopbackHost('127.0.0.1') && isLoopbackHost('localhost') && isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.1.1') || isLoopbackHost('hub'), false);
});

test('DEVICE-APPROVE-8 links are GitHub issue links only, and the desktop shell opens them externally', async t => {
  assert.equal(isGithubIssueUrl('https://github.com/example/project/issues/7'), true);
  for (const bad of ['http://github.com/example/project/issues/7', 'https://evil.example/example/project/issues/7',
    'https://github.com/example/project/pull/7', 'javascript:alert(1)', 'https://github.com/example/project/issues/7?x=1',
    'https://github.com.evil.example/a/b/issues/1', null]) assert.equal(isGithubIssueUrl(bad), false, String(bad));
  const opened = [];
  const host = createDesktopHost({ port: 0, store: { load: () => null, save() {}, clear() {} }, openExternal: async url => { opened.push(url); return true; } });
  const address = await host.listen();
  t.after(() => host.close());
  const origin = `http://127.0.0.1:${address.port}`;
  const post = body => fetch(origin + '/api/client/open', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ url: 'https://github.com/example/project/issues/7' })).status, 200);
  assert.equal((await post({ url: 'https://evil.example/' })).status, 400);
  assert.deepEqual(opened, ['https://github.com/example/project/issues/7']);
});

test('DEVICE-APPROVE-UI-1 the page shows titles as text, approves one request per issue, and stops the batch when the device is refused', async () => {
  const html = readFileSync(new URL('../clients/shared/index.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../clients/shared/client.js', import.meta.url), 'utf8');
  const issues = [1, 2, 3].map(n => ({ repo, number: n, title: n === 1 ? '<img id="xss" src=x>' : 'Issue ' + n, updatedAt: stamp, url: `https://github.com/${repo}/issues/${n}` }));
  const posted = [];
  let revokeAfter = 1;
  const fetchStub = async (path, init = {}) => {
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (path === '/api/client/status') return reply(200, { paired: true, hub_url: 'http://127.0.0.1:47820' });
    if (path === '/api/hub/api/device/approvals') return reply(200, { issues });
    if (path === '/api/hub/api/device/approve') {
      posted.push(JSON.parse(init.body).number);
      if (posted.filter(n => typeof n === 'number').length > revokeAfter) return reply(401, { reason: 'pairing-required' });
      return reply(200, { status: 'approved' });
    }
    if (path === '/api/client/open') { posted.push('open:' + JSON.parse(init.body).url); return reply(200, {}); }
    return reply(200, { source: 'available', threads: [], recipients: [] });
  };
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:47830/', runScripts: 'outside-only', virtualConsole: (() => { const v = new (VirtualConsole)(); v.on('jsdomError', e => console.log('JSDOM', e.message)); return v; })() });  dom.window.fetch = fetchStub;
  dom.window.eval(script);
  const doc = dom.window.document;
  const waitFor = async fn => { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail('timeout'); };
  try {
    await waitFor(() => doc.querySelectorAll('#approvals-list li').length === 3);
    assert.equal(doc.getElementById('xss'), null, 'a title is text, never HTML');
    assert.match(doc.querySelector('#approvals-list li').textContent, /<img id="xss"/);
    doc.querySelector('#approvals-list a').click();
    await waitFor(() => posted.includes('open:https://github.com/example/project/issues/1'));
    doc.getElementById('approve-all').click();
    await waitFor(() => posted.filter(n => typeof n === 'number').length === 2);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(posted.filter(n => typeof n === 'number'), [1, 2], 'one request per issue, and the batch stops on the refused device');
  } finally {
    dom.window.close();
  }
});

test('DEVICE-APPROVE-277 expired device cannot be granted approval, and deviceAddress config controls pairing QR without origin fallback', async t => {
  // Expired device is rejected server-side with 409 device-expired.
  const dir = mkdtempSync(join(tmpdir(), 'ghub-277-expired-'));
  let now = Date.parse('2026-06-01T00:00:00Z');
  const store = createPairingStore({ dir, now: () => new Date(now), tokenTtlSeconds: 60 });
  const { code } = await store.issueCode();
  const redeemed = await store.redeem({ code, label: 'ExpiringPhone' });
  assert.equal(redeemed.ok, true);
  now += 61_000;
  const expiredRes = await store.setApproval(redeemed.device.id, true);
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, 409);
  assert.equal(expiredRes.reason, 'device-expired');

  // deviceAddress config validation: https or http loopback only; fail otherwise.
  assert.equal(normalizeConfig({ deviceAddress: 'https://devices.example.com/' }).deviceAddress, 'https://devices.example.com');
  assert.equal(normalizeConfig({ deviceAddress: 'http://127.0.0.1:47820/' }).deviceAddress, 'http://127.0.0.1:47820');
  assert.equal(normalizeConfig({ deviceAddress: 'http://[::1]:47820/' }).deviceAddress, 'http://[::1]:47820');
  for (const bad of ['http://devices.example.com', 'http://192.168.1.10:47820', 'http://100.64.0.1:47820', ['https://u:p', 'devices.example.com'].join(String.fromCharCode(64)), 'https://devices.example.com/?x=1', 'ftp://devices.example.com', 'not-a-url', 123]) {
    assert.throws(() => normalizeConfig({ deviceAddress: bad }), String(bad));
  }

  // POST /api/pairing/code uses configured deviceAddress (not request Origin).
  const dir2 = mkdtempSync(join(tmpdir(), 'ghub-277-qr-'));
  const owner = 'owner-token-owner-token-owner-token-0001';
  const server = createDashboardServer({
    config: { repositories: [repo], approvalLabels: labels, deviceAddress: 'https://devices.example.com' },
    sessionToken: owner,
    pairingDir: dir2,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const qrRes = await fetch(origin + '/api/pairing/code', {
    method: 'POST',
    headers: { origin, authorization: 'Bearer ' + owner, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(qrRes.status, 200);
  const qrBody = await qrRes.json();
  assert.equal(qrBody.hub_address, 'https://devices.example.com');
  assert.equal(qrBody.qr, `ghub:pair:${qrBody.code}@https://devices.example.com`);
  assert.ok(qrBody.qr_svg.startsWith('<svg'));

  // Configured deviceAddress that overflows QR falls back to bare code, never to request Origin.
  const longAddress = `https://${'a'.repeat(110)}.example.com`;
  const dir3 = mkdtempSync(join(tmpdir(), 'ghub-277-qr-overflow-'));
  const overflowServer = createDashboardServer({
    config: { repositories: [repo], approvalLabels: labels, deviceAddress: longAddress },
    sessionToken: owner,
    pairingDir: dir3,
  });
  overflowServer.listen(0, '127.0.0.1');
  await once(overflowServer, 'listening');
  t.after(() => new Promise(resolve => overflowServer.close(resolve)));
  const overflowOrigin = 'http://127.0.0.1:' + overflowServer.address().port;
  const overflowRes = await fetch(overflowOrigin + '/api/pairing/code', {
    method: 'POST',
    headers: { origin: overflowOrigin, authorization: 'Bearer ' + owner, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(overflowRes.status, 200);
  const overflowBody = await overflowRes.json();
  assert.equal(overflowBody.hub_address, null);
  assert.equal(overflowBody.qr, `ghub:pair:${overflowBody.code}`);
  assert.ok(!overflowBody.qr.includes('127.0.0.1'), 'must never fall back to dashboard origin');
});
