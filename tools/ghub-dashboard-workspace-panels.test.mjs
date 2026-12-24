// Saved workspace layouts: preview, save and safely reload agent-proposed layouts (#182).
// Run: node --test tools/ghub-dashboard-workspace-panels.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createDashboardServer, normalizeConfig } from './ghub-dashboard.mjs';
import { layoutReplaces, layoutShows } from './ghub-layout-rules.ts';
import { validateLayoutProposal } from './ghub-workspace-layouts.mjs';

const REPO = 'example/project';
const WORKSPACE = '/fixture/workspace-a';
const OTHER = '/fixture/workspace-b';
const TOKEN = 'test-token';
const CLIENT = readFileSync(new URL('../dashboard/workspace-layout.js', import.meta.url), 'utf8');
const APP = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../dashboard/styles.css', import.meta.url), 'utf8');

function proposal(overrides = {}) {
  return {
    schema: 1,
    workspace: WORKSPACE,
    version: '1.0.0',
    dataSources: ['works', 'agents'],
    actionIds: ['open-view'],
    components: [
      { id: 'blocked', type: 'panel', title: 'Blocked work', view: 'track', source: 'works' },
      { id: 'agents', type: 'panel', title: 'Agent status', view: 'crew', source: 'agents' },
    ],
    ...overrides,
  };
}

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-layouts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'layouts.json');
}

async function serve(t, { file, workspace = WORKSPACE, sources, token = TOKEN, layoutsConfig } = {}) {
  const workspaceLayouts = layoutsConfig !== undefined ? layoutsConfig : { file, ...(sources ? { sources } : {}) };
  const server = createDashboardServer({
    config: { repositories: [REPO], approvalLabels: null, ...(workspaceLayouts ? { workspaceLayouts } : {}) },
    ...(token ? { sessionToken: token } : {}),
    changesWorkspace: workspace,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise(resolve => { closed = true; server.closeAllConnections(); server.close(resolve); }));
  t.after(close);
  const call = async (path, body, headers = {}) => {
    const response = await fetch(origin + path, body === undefined
      ? { headers: { origin, authorization: `Bearer ${TOKEN}`, ...headers } }
      : { method: 'POST', headers: { origin, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const preview = layout => call('/api/workspace-layouts/preview', { layout });
  const approve = async layout => {
    const seen = await preview(layout);
    return call('/api/workspace-layouts/approve', { layout, digest: seen.body?.digest });
  };
  const active = () => call('/api/workspace-layouts/active');
  return { origin, call, preview, approve, active, close };
}

test('WP-RULES the server runs the proven decision rules on every flag combination', () => {
  for (let bits = 0; bits < 8; bits++) {
    const [a, b, c] = [0, 1, 2].map(i => (bits >> i) & 1);
    assert.equal(layoutShows(a, b, c), a && b && c ? 1 : 0);
    assert.equal(layoutReplaces(a, b, c), a && b && c ? 1 : 0);
  }
});

test('WP-1 preview names the workspace, version, data sources and action IDs, and saves nothing', async t => {
  const file = tempStore(t);
  const hub = await serve(t, { file });
  const { status, body } = await hub.preview(proposal());
  assert.equal(status, 200);
  assert.equal(body.status, 'valid');
  assert.equal(body.layout.workspace, WORKSPACE);
  assert.equal(body.layout.version, '1.0.0');
  assert.deepEqual(body.layout.dataSources, ['works', 'agents']);
  assert.deepEqual(body.layout.actionIds, ['open-view']);
  assert.match(body.digest, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(file), false);
  assert.deepEqual((await hub.active()).body, { status: 'none' });
});

test('WP-2 only the owner approves, from the dashboard origin, and only what was previewed', async t => {
  const hub = await serve(t, { file: tempStore(t) });
  const seen = (await hub.preview(proposal())).body;
  const body = { layout: proposal(), digest: seen.digest };
  assert.equal((await hub.call('/api/workspace-layouts/approve', body, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await hub.call('/api/workspace-layouts/approve', body, { origin: 'https://evil.example' })).status, 403);
  const changed = await hub.call('/api/workspace-layouts/approve', { layout: proposal({ version: '1.0.1' }), digest: seen.digest });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.reason, 'not-previewed');
  assert.deepEqual((await hub.active()).body, { status: 'none' });
  const approved = await hub.call('/api/workspace-layouts/approve', body);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.revision, 1);
});

test('WP-3 a read-only deployment still reads, and refuses every layout write', async t => {
  const file = tempStore(t);
  const hub = await serve(t, { file, token: null });
  assert.deepEqual((await hub.active()).body, { status: 'none' });
  const refused = await hub.call('/api/workspace-layouts/approve', { layout: proposal(), digest: 'x' });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.reason, 'auth-not-configured');
  assert.equal(existsSync(file), false);
});

test('WP-4 restart restores the approved revision, and the file holds a reference only', async t => {
  const file = tempStore(t);
  const first = await serve(t, { file });
  assert.equal((await first.approve(proposal())).status, 200);
  await first.close();
  const second = await serve(t, { file });
  const { body } = await second.active();
  assert.equal(body.status, 'active');
  assert.equal(body.revision, 1);
  assert.deepEqual(body.layout.components.map(panel => panel.view), ['track', 'crew']);
  const text = readFileSync(file, 'utf8');
  assert.equal(text.includes(TOKEN), false);
  const saved = JSON.parse(text).workspaces[WORKSPACE].current;
  assert.deepEqual(Object.keys(saved).sort(), ['approvedAt', 'layout', 'revision']);
  assert.deepEqual(Object.keys(saved.layout).sort(), ['actionIds', 'components', 'dataSources', 'schema', 'version', 'workspace']);
});

test('WP-5 a layout restores only in its own workspace', async t => {
  const file = tempStore(t);
  const a = await serve(t, { file });
  await a.approve(proposal());
  const b = await serve(t, { file, workspace: OTHER });
  assert.deepEqual((await b.active()).body, { status: 'none' });
  const foreign = await b.preview(proposal());
  assert.equal(foreign.status, 400);
  assert.equal((await b.call('/api/workspace-layouts/active?workspace=' + encodeURIComponent(WORKSPACE))).body.status, 'none');
  assert.equal((await a.active()).body.status, 'active');
});

test('WP-6 a rejected update keeps the last approved revision; a valid one needs fresh approval', async t => {
  const hub = await serve(t, { file: tempStore(t) });
  await hub.approve(proposal());
  for (const bad of [
    proposal({ version: '' }),
    proposal({ dataSources: ['works', 'shell'] }),
    proposal({ components: [{ id: 'x', type: 'html', title: 'x', view: 'track', source: 'works' }] }),
    proposal({ components: [{ id: 'x', type: 'panel', title: 'x', view: 'track', source: 'works', url: 'https://example.com' }] }),
    proposal({ components: [{ id: 'x', type: 'panel', title: 'x', view: 'track', source: 'events' }] }),
    proposal({ script: 'alert(1)' }),
    proposal({ components: Array.from({ length: 13 }, (_, i) => ({ id: 'p' + i, type: 'panel', title: 't', view: 'track', source: 'works' })) }),
  ]) {
    const answer = await hub.approve(bad);
    assert.equal(answer.status, 400, JSON.stringify(bad));
  }
  assert.equal((await hub.active()).body.revision, 1);
  assert.equal((await hub.approve(proposal({ version: '2.0.0' }))).body.revision, 2);
  assert.equal((await hub.active()).body.layout.version, '2.0.0');
});

test('WP-7 a saved revision that no longer validates falls back to the last approved one', async t => {
  const file = tempStore(t);
  const hub = await serve(t, { file });
  await hub.approve(proposal());
  await hub.approve(proposal({ version: '2.0.0' }));
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.workspaces[WORKSPACE].current.layout.components[0].view = 'javascript:alert(1)';
  writeFileSync(file, JSON.stringify(data));
  const { body } = await hub.active();
  assert.equal(body.status, 'active');
  assert.equal(body.fallback, true);
  assert.equal(body.revision, 1);
});

test('WP-8 a revoked grant disables the saved layout', async t => {
  const file = tempStore(t);
  const first = await serve(t, { file });
  await first.approve(proposal());
  await first.close();
  const revoked = await serve(t, { file, sources: ['works', 'events'] });
  assert.deepEqual((await revoked.active()).body, { status: 'disabled', reason: 'revoked' });
  const preview = (await revoked.preview(proposal())).body;
  assert.deepEqual(preview.grantsMissing, ['agents']);
  assert.equal((await revoked.call('/api/workspace-layouts/approve', { layout: proposal(), digest: preview.digest })).status, 400);
});

test('WP-9 a disconnected or corrupt store is reported and never overwritten', async t => {
  const file = tempStore(t);
  writeFileSync(file, '{not json');
  const hub = await serve(t, { file });
  assert.deepEqual((await hub.active()).body, { status: 'unavailable', reason: 'store-unreadable' });
  const seen = (await hub.preview(proposal())).body;
  assert.equal((await hub.call('/api/workspace-layouts/approve', { layout: proposal(), digest: seen.digest })).status, 503);
  assert.equal(readFileSync(file, 'utf8'), '{not json');
});

test('WP-10 a store file inside the agent workspace is refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-layout-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await serve(t, { file: join(dir, 'layouts.json'), workspace: dir });
  assert.deepEqual((await hub.active()).body, { status: 'unavailable', reason: 'store-in-workspace' });
});

test('WP-11 disable removes the saved layout for this workspace only', async t => {
  const file = tempStore(t);
  const a = await serve(t, { file });
  const b = await serve(t, { file, workspace: OTHER });
  await a.approve(proposal());
  await b.approve(proposal({ workspace: OTHER }));
  assert.deepEqual((await a.call('/api/workspace-layouts/disable', {})).body, { status: 'none' });
  assert.deepEqual((await a.active()).body, { status: 'none' });
  assert.equal((await b.active()).body.status, 'active');
});

test('WP-12 the feature is off by default and existing views still answer', async t => {
  assert.equal(normalizeConfig({}).workspaceLayouts, null);
  assert.throws(() => normalizeConfig({ workspaceLayouts: { file: 'relative.json' } }));
  assert.throws(() => normalizeConfig({ workspaceLayouts: { file: '/x.json', sources: ['shell'] } }));
  const hub = await serve(t, { layoutsConfig: null });
  assert.equal((await hub.active()).status, 404);
  const events = await hub.call('/api/events');
  assert.equal(events.status, 200);
  assert.ok(Array.isArray(events.body.events));
  const scope = await hub.call('/api/github/repos');
  assert.equal(scope.body.integrations.workspaceLayouts, undefined);
});

test('WP-13 validation refuses manifests that carry anything but native panels', () => {
  assert.equal(validateLayoutProposal(proposal()).ok, true);
  assert.equal(validateLayoutProposal(proposal({ schema: 2 })).ok, false);
  assert.equal(validateLayoutProposal(proposal({ actionIds: ['run-shell'] })).ok, false);
  assert.equal(validateLayoutProposal(proposal({ actionIds: [] })).ok, false);
  assert.equal(validateLayoutProposal(proposal({ components: [{ id: 'a', type: 'panel', title: 'a', view: '../etc', source: 'works' }] })).ok, false);
});

// --- Client --------------------------------------------------------------

function clientDom(handler) {
  const dom = new JSDOM(`<!doctype html><body><p id="s"></p><p id="e" hidden></p><div id="p"></div><textarea id="t"></textarea><div id="v"></div></body>`,
    { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
  const calls = [];
  dom.window.fetch = (url, options = {}) => {
    const call = { path: new URL(String(url)).pathname, method: options.method || 'GET', body: options.body, signal: options.signal };
    calls.push(call);
    return handler(call);
  };
  dom.window.eval(CLIENT);
  const doc = dom.window.document;
  const visits = [];
  const layout = dom.window.GhubWorkspaceLayout.create({
    status: doc.getElementById('s'), error: doc.getElementById('e'), panels: doc.getElementById('p'),
    proposal: doc.getElementById('t'), preview: doc.getElementById('v'),
  }, { navigate: view => visits.push(view) });
  return { dom, doc, calls, layout, visits };
}

const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const activeAnswer = (version, revision) => ({ status: 'active', revision, digest: 'd', layout: validateLayoutProposal(proposal({ version })).layout });

test('WP-UI-1 repeated reload keeps one read; a late answer from the old revision is ignored', async () => {
  const gates = [];
  const { doc, calls, layout } = clientDom(() => new Promise(resolve => gates.push(resolve)));
  const first = layout.load();
  const second = layout.load();
  const third = layout.load();
  assert.equal(calls.filter(call => !call.signal.aborted).length, 1, 'only the newest read stays open');
  gates[2](reply(activeAnswer('3.0.0', 3)));
  await third;
  gates[0](reply(activeAnswer('1.0.0', 1)));
  gates[1](reply(activeAnswer('2.0.0', 2)));
  await Promise.all([first, second]);
  assert.match(doc.getElementById('s').textContent, /3\.0\.0, revision 3/);
  assert.equal(doc.querySelectorAll('#p section').length, 2);
});

test('WP-UI-2 disposing on a view switch drops the read, the panels and the pending approval', async () => {
  let gate;
  const { doc, calls, layout } = clientDom(call => call.path.endsWith('/preview')
    ? Promise.resolve(reply({ status: 'valid', layout: proposal(), digest: 'd', grantsMissing: [] }))
    : new Promise(resolve => { gate = resolve; }));
  doc.getElementById('t').value = JSON.stringify(proposal());
  await layout.preview();
  assert.ok(doc.querySelector('#v button'));
  const loading = layout.load();
  layout.dispose();
  assert.equal(calls.at(-1).signal.aborted, true);
  gate(reply(activeAnswer('1.0.0', 1)));
  await loading;
  assert.equal(doc.querySelectorAll('#p section').length, 0);
  assert.equal(doc.querySelector('#v button'), null);
  assert.equal(await layout.approve(), null, 'a disposed preview cannot be approved');
});

test('WP-UI-3 reload never replays an action; panels navigate locally', async () => {
  const { doc, calls, layout, visits } = clientDom(() => Promise.resolve(reply(activeAnswer('1.0.0', 1))));
  for (let i = 0; i < 3; i++) await layout.load();
  assert.ok(calls.every(call => call.method === 'GET' && call.path === '/api/workspace-layouts/active'));
  doc.querySelector('#p section button').click();
  assert.deepEqual(visits, ['track']);
  assert.equal(doc.querySelector('#p a, #p script, #p iframe, #p img'), null);
});

test('WP-UI-4 revoked, stale session and disconnected source show an accessible error', async () => {
  const answers = [
    () => Promise.resolve(reply({ status: 'disabled', reason: 'revoked' })),
    () => Promise.reject(new TypeError('network down')),
  ];
  let i = 0;
  const { doc, layout } = clientDom(() => answers[i++]());
  await layout.load();
  assert.equal(doc.getElementById('e').hidden, false);
  assert.match(doc.getElementById('e').textContent, /no longer granted/);
  await layout.load();
  assert.match(doc.getElementById('e').textContent, /could not be read/);
  assert.match(doc.getElementById('s').textContent, /Built-in views only/);

  const stale = clientDom(call => Promise.resolve(call.path.endsWith('/preview')
    ? reply({ status: 'valid', layout: proposal(), digest: 'd', grantsMissing: [] })
    : reply({ error: 'Unauthorized' }, 401)));
  stale.doc.getElementById('t').value = JSON.stringify(proposal());
  await stale.layout.preview();
  await stale.layout.approve();
  assert.match(stale.doc.getElementById('e').textContent, /Sign-in expired\. The layout was not saved/);
  assert.equal(stale.calls.filter(call => call.path.endsWith('/approve')).length, 1);
});

function pageDom(t, handler, width) {
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:47820/', runScripts: 'outside-only', virtualConsole, pretendToBeVisual: true });
  Object.defineProperty(dom.window, 'innerWidth', { value: width, configurable: true });
  dom.window.fetch = async url => handler(new URL(String(url)).pathname) ?? reply({ source: 'unavailable' }, 503);
  dom.window.eval(CLIENT);
  dom.window.eval(APP);
  t.after(() => dom.window.close());
  return { dom, doc: dom.window.document, errors };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('WP-UI-5 mobile width: the layout view opens from the mobile nav and renders panels', async t => {
  const { doc, errors } = pageDom(t, path => (path === '/api/workspace-layouts/active' ? reply(activeAnswer('1.0.0', 1)) : null), 390);
  await settle();
  const button = doc.querySelector('.mobile-nav [data-go="layout"]');
  assert.equal(button.hidden, false);
  button.click();
  await settle();
  assert.equal(doc.querySelector('[data-view="layout"]').hidden, false);
  assert.equal(doc.querySelectorAll('#workspace-layout-panels section').length, 2);
  doc.querySelector('#workspace-layout-panels section button').click();
  assert.equal(doc.querySelector('[data-view="track"]').hidden, false);
  assert.equal(doc.querySelectorAll('#workspace-layout-panels section').length, 0, 'leaving the view disposes the panels');
  assert.match(CSS, /\.workspace-layout-panels \{[^}]*minmax\(220px, 1fr\)/);
  assert.deepEqual(errors, []);
});

test('WP-UI-6 with the feature off the layout nav stays hidden and built-in views work', async t => {
  const { doc, errors } = pageDom(t, path => (path === '/api/workspace-layouts/active' ? reply({ error: 'Not found' }, 404) : null), 1280);
  await settle();
  assert.ok([...doc.querySelectorAll('[data-layout-nav]')].every(node => node.hidden));
  doc.querySelector('.mobile-nav [data-go="status"]').click();
  assert.equal(doc.querySelector('[data-view="status"]').hidden, false);
  assert.deepEqual(errors, []);
});
