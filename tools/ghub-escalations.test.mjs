import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import {
  classifyEscalationOutcome,
  createEscalationFileSource,
  createEscalationHttpSource,
  readEscalations,
} from './ghub-escalations.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';

test('missing panel evidence is unavailable, never an empty queue', async () => {
  const result = await readEscalations();
  assert.equal(result.available, false);
  assert.equal(result.complete, false);
  assert.deepEqual(result.items, []);
  assert.equal(result.resolved, null);
  assert.equal(result.ownerPending, null);
});

test('ESCALATIONS-2: explicit outcomes classify resolved vs owner-pending without guessing unknown and preserve full context', async () => {
  assert.equal(classifyEscalationOutcome('open'), 'unknown');
  assert.equal(classifyEscalationOutcome('pending'), 'unknown');
  assert.equal(classifyEscalationOutcome(null), 'unknown');

  const fixedNow = () => new Date('2026-12-22T01:00:00.000Z');
  const result = await readEscalations({
    now: fixedNow,
    sources: [{
      id: 'panel-a',
      read: async () => [
        {
          id: 'esc-1',
          source_item: { repository: 'rfcclub/anima', issue: 941, title: 'Background command stall' },
          outcome: 'resolved',
          outcome_summary: 'Merged PR #1256 fix.',
          panel: { members: ['aria', 'coda'], quorum: '2/2', verdict: 'proceed' },
          context: { question: 'Run long commands async?' },
          updated_at: '2026-12-22T00:30:00.000Z',
        },
        {
          id: 'esc-2',
          source_item: { repository: 'rfcclub/garden-hub', issue: 171 },
          outcome: 'owner-pending',
          panel: { members: ['aria', 'rina'], verdict: 'needs-owner' },
          context: { question: 'Approve scope split?', details: 'Keep Escalations read-only' },
          updated_at: '2026-12-22T00:45:00.000Z',
        },
        {
          id: 'esc-3',
          title: 'Ambiguous status only',
          status: 'open',
          updated_at: '2026-12-22T00:15:00.000Z',
        },
      ],
    }],
  });

  assert.equal(result.available, true);
  assert.equal(result.complete, true);
  assert.equal(result.resolved, 1);
  assert.equal(result.ownerPending, 1);
  assert.equal(result.unclassified, 1);
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].id, 'esc-2');
  assert.equal(result.items[0].outcome, 'owner-pending');
  assert.deepEqual(result.items[0].panel, { members: ['aria', 'rina'], verdict: 'needs-owner' });
  assert.deepEqual(result.items[1].context, { question: 'Run long commands async?' });
  assert.equal(result.items[2].outcome, 'unknown');
});

test('ESCALATIONS-3: partial source failure keeps valid rows with totals unknown (null)', async () => {
  const result = await readEscalations({
    sources: [
      {
        id: 'good-panel',
        read: async () => [{ id: 'esc-10', outcome: 'resolved', title: 'Kept row' }],
      },
      {
        id: 'down-panel',
        read: async () => { throw new Error('ECONNREFUSED'); },
      },
    ],
  });

  assert.equal(result.available, true);
  assert.equal(result.complete, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'esc-10');
  assert.equal(result.resolved, null);
  assert.equal(result.ownerPending, null);
  assert.equal(result.unclassified, null);
  assert.deepEqual(result.unavailable, [{ source: 'down-panel', reason: 'ECONNREFUSED' }]);
});

test('ESCALATIONS-4: all sources failing yields unavailable and never empty queue', async () => {
  const result = await readEscalations({
    sources: [{ id: 'broken', read: async () => ({ available: false, reason: 'offline' }) }],
  });
  assert.equal(result.available, false);
  assert.equal(result.complete, false);
  assert.deepEqual(result.items, []);
  assert.equal(result.resolved, null);
  assert.equal(result.ownerPending, null);
  assert.deepEqual(result.unavailable, [{ source: 'broken', reason: 'offline' }]);
});

test('ESCALATIONS-5: file and HTTP GET read-only adapters parse valid records and reject/mark partial malformed data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-esc-'));
  try {
    const jsonlPath = join(dir, 'escalations.jsonl');
    writeFileSync(
      jsonlPath,
      `${JSON.stringify({ id: 'e1', outcome: 'resolved', summary: 'Done' })}\nnot-json\n`,
      'utf8',
    );
    const fileResult = await readEscalations({
      sources: [createEscalationFileSource({ id: 'snap', path: jsonlPath })],
    });
    assert.equal(fileResult.available, true);
    assert.equal(fileResult.complete, false);
    assert.equal(fileResult.items.length, 1);
    assert.equal(fileResult.resolved, null);
    assert.ok(fileResult.incomplete_reasons.includes('invalid-json-line'));

    const methods = [];
    const upstream = createServer((req, res) => {
      methods.push(req.method);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{ id: 'e2', outcome: 'owner-pending', question: 'Ship?' }],
      }));
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = upstream.address();
      const httpResult = await readEscalations({
        sources: [createEscalationHttpSource({ id: 'http-esc', url: `http://127.0.0.1:${port}/escalations` })],
      });
      assert.deepEqual(methods, ['GET']);
      assert.equal(httpResult.available, true);
      assert.equal(httpResult.complete, true);
      assert.equal(httpResult.resolved, 0);
      assert.equal(httpResult.ownerPending, 1);
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESCALATIONS-6: /api/escalations enforces auth and origin and serves read-only projection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-esc-srv-'));
  const unauthServer = createDashboardServer({ config: { repositories: [] } });
  await new Promise((resolve) => unauthServer.listen(0, '127.0.0.1', resolve));
  try {
    const res503 = await fetch(`http://127.0.0.1:${unauthServer.address().port}/api/escalations`);
    assert.equal(res503.status, 503);
  } finally {
    await new Promise((resolve) => unauthServer.close(resolve));
  }

  const sock = join(dir, 'dash.sock');
  const server = createDashboardServer({
    config: { repositories: [] },
    sessionToken: 'esc-secret',
    escalationSources: [{
      id: 'panel-test',
      read: async () => [{ id: 'esc-99', outcome: 'owner-pending', panel: { members: ['aria'] }, context: { question: 'Hold?' } }],
    }],
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    const { request } = await import('node:http');
    const call = (headers = {}) => new Promise((resolve, reject) => {
      const req = request({ socketPath: sock, path: '/api/escalations', headers: { host: 'localhost', ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });

    assert.equal((await call()).status, 401);
    assert.equal((await call({ authorization: 'Bearer esc-secret', origin: 'https://evil.example' })).status, 403);
    const ok = await call({ authorization: 'Bearer esc-secret' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.available, true);
    assert.equal(ok.body.complete, true);
    assert.equal(ok.body.ownerPending, 1);
    assert.equal(ok.body.items[0].id, 'esc-99');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESCALATIONS-7: dashboard escalations view renders unavailable, incomplete unknown totals, and inert context without XSS', async () => {
  const html = await readFile(new URL('../dashboard/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../dashboard/app.js', import.meta.url), 'utf8');
  const attack = '<img id="esc-xss" src=x onerror="window.escXss=true">';

  let escPayload = {
    available: true,
    complete: false,
    incomplete_reasons: ['source-unavailable:backup'],
    unavailable: [{ source: 'backup', reason: 'timeout' }],
    sources: ['primary'],
    items: [{
      id: 'esc-ui-1',
      source: 'primary',
      source_item: { repository: 'rfcclub/garden-hub', issue: 171, title: attack, url: 'https://github.com/rfcclub/garden-hub/issues/171' },
      outcome: 'owner-pending',
      outcome_summary: 'Waiting for owner',
      panel: { members: ['aria', 'coda'], verdict: 'escalate' },
      context: { question: 'Approve slice?' },
      updated_at: '2026-12-22T01:00:00.000Z',
    }],
    resolved: null,
    ownerPending: null,
    unclassified: null,
    observed_at: '2026-12-22T01:01:00.000Z',
  };

  const console = new VirtualConsole();
  const errors = [];
  console.on('jsdomError', (e) => errors.push(e));
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4567/', runScripts: 'outside-only', virtualConsole: console });
  dom.window.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/escalations') return { ok: true, status: 200, json: async () => escPayload };
    if (pathname === '/api/events') return { ok: true, status: 200, json: async () => ({ source: 'available', events: [], next: null }) };
    if (pathname === '/api/works') return { ok: true, status: 200, json: async () => ({ source: 'available', works: [], next: null }) };
    if (pathname === '/api/queue') return { ok: true, status: 200, json: async () => ({ source: 'available', categories: [], refresh_seconds: 60 }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  dom.window.eval(script);

  try {
    const doc = dom.window.document;
    const floorBtn = doc.querySelector('.escalations-floor-panel [data-go="escalations"]');
    assert.ok(floorBtn, 'expected Floor link button to escalations view');
    floorBtn.click();

    for (let i = 0; i < 60; i += 1) {
      if (doc.getElementById('escalations-list')?.textContent.includes('esc-ui-1')) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(doc.querySelector('[data-view="escalations"]').hidden, false);
    assert.match(doc.getElementById('escalations-status').textContent, /totals are unknown/i);
    assert.equal(doc.getElementById('escalations-resolved-count').textContent, 'Unknown');
    assert.equal(doc.getElementById('escalations-pending-count').textContent, 'Unknown');
    assert.match(doc.getElementById('escalations-list').textContent, /Approve slice\?/);
    assert.match(doc.getElementById('escalations-list').textContent, /aria, coda/);
    assert.ok(doc.getElementById('escalations-list').textContent.includes(attack));
    assert.equal(doc.querySelector('#esc-xss'), null);
    assert.equal(dom.window.escXss, undefined);

    escPayload = {
      available: false,
      complete: false,
      incomplete_reasons: ['no-source-configured'],
      unavailable: [],
      sources: [],
      items: [],
      resolved: null,
      ownerPending: null,
      unclassified: null,
      observed_at: '2026-12-22T01:02:00.000Z',
    };
    doc.getElementById('escalations-refresh').click();
    for (let i = 0; i < 60; i += 1) {
      if (/unavailable/i.test(doc.getElementById('escalations-status')?.textContent || '')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.match(doc.getElementById('escalations-status').textContent, /unavailable.*not an empty list/i);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});
