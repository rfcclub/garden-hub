import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createDashboardMail, DashboardMailError } from './ghub-dashboard-mail.mjs';
import { createStore } from './ghub-mcp-store.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { teardownChildTree } from './ghub-child-teardown.mjs';

const HTML = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const XSS = '<img id="mail-xss" src=x onerror="window.mailXss=true">';

function makeTempDir(prefix = 'ghub-mail-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeClock(start = '2026-12-10T10:00:00.000Z', stepMs = 1000) {
  let current = Date.parse(start);
  return () => {
    const value = new Date(current);
    current += stepMs;
    return value;
  };
}

// ---------------------------------------------------------------------------
// 1. Backend store persistence, delivery states, and scoping
// ---------------------------------------------------------------------------

test('MAIL-1: send persists in ghub-mcp-store and transitions queued -> acknowledged with provenance', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex', 'claude'],
      now: clock,
    });

    assert.deepEqual(mail.listPeers(), {
      source: 'available',
      actor: 'owner',
      peers: ['codex', 'claude'],
    });

    const receipt = await mail.sendMessage({
      commandId: 'cmd-mail-1',
      to: 'codex',
      body: 'Please check PR #42.',
    });

    assert.equal(receipt.command_id, 'cmd-mail-1');
    assert.equal(receipt.type, 'mail-send');
    assert.equal(receipt.outcome.to, 'codex');
    assert.equal(receipt.outcome.status, 'queued');
    assert.equal(receipt.duplicate, false);

    // Peer sees it in its MCP inbox.
    const peerStore = createStore({ root: dir, actor: 'codex', peers: ['owner', 'codex', 'claude'], now: clock });
    const inbox = peerStore.inbox();
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, receipt.outcome.message_id);
    assert.equal(inbox[0].body, 'Please check PR #42.');

    // Before acknowledgement: state is 'queued' with provenance 'mail-store'.
    const before = mail.getThreadHistory(receipt.outcome.thread_id);
    assert.equal(before.source, 'available');
    assert.deepEqual(before.unavailable_states, ['delivered', 'read', 'answered']);
    assert.equal(before.messages.length, 1);
    assert.equal(before.messages[0].delivery.stage, 'accepted');
    assert.equal(before.messages[0].delivery.state, 'queued');
    assert.equal(before.messages[0].delivery.provenance, 'mail-store');
    assert.equal(before.messages[0].delivery.observed_at, before.messages[0].created_at);

    // Recipient acknowledges the message.
    peerStore.ackMessage({ messageId: receipt.outcome.message_id });

    // After acknowledgement: state transitions to 'acknowledged' with provenance 'acknowledgement-file'.
    const after = mail.getThreadHistory(receipt.outcome.thread_id);
    assert.equal(after.messages[0].delivery.state, 'acknowledged');
    assert.equal(after.messages[0].delivery.provenance, 'acknowledgement-file');
    assert.ok(typeof after.messages[0].delivery.observed_at === 'string' && after.messages[0].delivery.observed_at.length > 0);
    assert.notEqual(after.messages[0].delivery.state, 'delivered');
    assert.notEqual(after.messages[0].delivery.state, 'answered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MAIL-LATEST: a long thread can be read from its newest end', async () => {
  const dir = makeTempDir();
  try {
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: ['codex'], now: makeClock() });
    const first = await mail.sendMessage({ commandId: 'cmd-0', to: 'codex', body: 'message 0' });
    const threadId = first.outcome.thread_id;
    for (let i = 1; i < 25; i++) await mail.sendMessage({ commandId: `cmd-${i}`, to: 'codex', body: `message ${i}`, threadId });

    const oldest = mail.getThreadHistory(threadId);
    assert.equal(oldest.messages[0].body, 'message 0', 'without latest, paging still starts at the oldest');

    const latest = mail.getThreadHistory(threadId, { latest: true });
    assert.deepEqual([latest.messages.length, latest.messages[0].body, latest.messages.at(-1).body], [20, 'message 5', 'message 24']);
    assert.equal(latest.next, null);
    assert.equal(latest.complete, false);
    assert.deepEqual(latest.incomplete_reasons, ['older-omitted']);
    assert.equal(mail.getThreadHistory(threadId, { latest: true, limit: 100 }).complete, true);

    const server = createDashboardServer({ sessionToken: 'owner-token-owner-token-owner-token-0001', mailDir: dir, mailActor: 'owner', mailPeers: ['codex'] });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/mail/threads/${threadId}?latest=1&limit=3`;
      const answer = await (await fetch(url, { headers: { authorization: 'Bearer owner-token-owner-token-owner-token-0001' } })).json();
      assert.deepEqual(answer.messages?.map((message) => message.body), ['message 22', 'message 23', 'message 24']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MAIL-2: delivery states reflect prompt-accepted, failed, and unknown (corrupt ack) honestly', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const linkedReceipts = [];
    const transportHost = {
      listReceipts: () => ({ source: 'available', receipts: linkedReceipts }),
    };
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex'],
      transportHost,
      now: clock,
    });

    const r1 = await mail.sendMessage({ commandId: 'cmd-accepted', to: 'codex', body: 'Accepted test' });
    const r2 = await mail.sendMessage({ commandId: 'cmd-failed', to: 'codex', body: 'Failed test' });
    const r3 = await mail.sendMessage({ commandId: 'cmd-corrupt', to: 'codex', body: 'Corrupt ack test' });

    linkedReceipts.push(
      {
        id: 'tr-1',
        command_id: `mail-${r1.outcome.message_id}`,
        type: 'session-prompt',
        outcome: { message_id: r1.outcome.message_id, stopReason: 'end_turn' },
        recorded_at: '2026-12-10T10:05:00.000Z',
      },
      {
        id: 'tr-2',
        command_id: `mail-${r2.outcome.message_id}`,
        type: 'session-prompt',
        outcome: { message_id: r2.outcome.message_id, stopReason: 'failed' },
        recorded_at: '2026-12-10T10:06:00.000Z',
      },
    );

    mkdirSync(join(dir, 'acknowledgements'), { recursive: true });
    writeFileSync(join(dir, 'acknowledgements', `${r3.outcome.message_id}.codex.json`), '{corrupt-json', 'utf8');

    const h1 = mail.getThreadHistory(r1.outcome.thread_id);
    assert.equal(h1.messages[0].delivery.state, 'prompt-accepted');
    assert.equal(h1.messages[0].delivery.provenance, 'transport-receipt');
    assert.equal(h1.messages[0].delivery.observed_at, '2026-12-10T10:05:00.000Z');

    const h2 = mail.getThreadHistory(r2.outcome.thread_id);
    assert.equal(h2.messages[0].delivery.state, 'failed');
    assert.equal(h2.messages[0].delivery.provenance, 'transport-receipt');
    assert.equal(h2.messages[0].delivery.observed_at, '2026-12-10T10:06:00.000Z');

    const h3 = mail.getThreadHistory(r3.outcome.thread_id);
    assert.equal(h3.messages[0].delivery.state, 'unknown');
    assert.equal(h3.messages[0].delivery.provenance, 'acknowledgement-file');
    assert.equal(h3.messages[0].delivery.observed_at, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MAIL-3: scoping hides peer-to-peer messages from owner threads, history, and replyTo', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const codexStore = createStore({ root: dir, actor: 'codex', peers: ['owner', 'codex', 'claude'], now: clock });
    const privateMsg = codexStore.sendMessage({ to: 'claude', body: 'Private peer chat' });

    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: clock });
    assert.equal(mail.listThreads().threads.length, 0);
    assert.equal(mail.getThreadHistory(privateMsg.threadId).messages.length, 0);

    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-snoop', to: 'codex', body: 'Sneak', replyTo: privateMsg.id }),
      (err) => err instanceof DashboardMailError && err.status === 404 && err.reason === 'message-not-found',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. #23 Idempotency, concurrency, conflict, and secret/body-free receipts
// ---------------------------------------------------------------------------

test('MAIL-4: #23 idempotent replay, concurrent single-effect, 409 conflict, invalid commandId, and body-free ledger/audit', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: clock });
    const secretBody = 'SUPER_SECRET_BODY_VALUE_99999';

    // Concurrent calls with identical commandId and payload -> single effect.
    const [first, second] = await Promise.all([
      mail.sendMessage({ commandId: 'cmd-idem-1', to: 'codex', body: secretBody }),
      mail.sendMessage({ commandId: 'cmd-idem-1', to: 'codex', body: secretBody }),
    ]);
    assert.equal(first.id, second.id);
    assert.equal(first.outcome.message_id, second.outcome.message_id);
    assert.equal(second.duplicate, true);

    // Sequential replay returns same receipt with duplicate: true and does not create another message.
    const third = await mail.sendMessage({ commandId: 'cmd-idem-1', to: 'codex', body: secretBody });
    assert.equal(third.id, first.id);
    assert.equal(third.duplicate, true);
    assert.equal(mail.getThreadHistory(first.outcome.thread_id).messages.length, 1);

    // getReceipt returns stored receipt and null for unknown id.
    const fetched = mail.getReceipt('cmd-idem-1');
    assert.equal(fetched.id, first.id);
    assert.equal(mail.getReceipt('cmd-missing'), null);

    // Reusing commandId with a different payload -> 409 command-id-conflict.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-idem-1', to: 'codex', body: 'Different payload' }),
      (err) => err instanceof DashboardMailError && err.status === 409 && err.reason === 'command-id-conflict',
    );

    // Invalid commandId -> 400 invalid-command-id.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'bad id with spaces', to: 'codex', body: 'Hello' }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'invalid-command-id',
    );

    // Verify receipt, ledger file (0o600), and audit log contain NO message body.
    assert.equal(JSON.stringify(fetched).includes(secretBody), false);
    const ledgerPath = join(dir, 'owner-mail-receipts.json');
    assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
    assert.equal(readFileSync(ledgerPath, 'utf8').includes(secretBody), false);

    const auditPath = join(dir, 'audit.jsonl');
    if (existsSync(auditPath)) {
      assert.equal(readFileSync(auditPath, 'utf8').includes(secretBody), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Bounded inputs and mismatch validation
// ---------------------------------------------------------------------------

test('MAIL-5: enforces 20,000-char body cap, empty-body, self-addressed, invalid-recipient, and reply mismatches', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: clock });

    // 20,001 chars rejected; 20,000 chars accepted.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-too-long', to: 'codex', body: 'a'.repeat(20_001) }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'body-too-long',
    );
    const maxOk = await mail.sendMessage({ commandId: 'cmd-exact-max', to: 'codex', body: 'a'.repeat(20_000) });
    assert.equal(maxOk.outcome.status, 'queued');

    // Empty body rejected.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-empty', to: 'codex', body: '   \n\t  ' }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'empty-body',
    );

    // Self-addressed rejected.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-self', to: 'owner', body: 'Talking to myself' }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'self-addressed',
    );

    // Unknown recipient rejected.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-unknown', to: 'stranger', body: 'Who?' }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'invalid-recipient',
    );

    // Reply mismatches rejected.
    await assert.rejects(
      () => mail.sendMessage({
        commandId: 'cmd-mismatch-to',
        to: 'claude',
        body: 'Wrong peer',
        replyTo: maxOk.outcome.message_id,
      }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'recipient-mismatch',
    );
    await assert.rejects(
      () => mail.sendMessage({
        commandId: 'cmd-mismatch-thread',
        to: 'codex',
        body: 'Wrong thread',
        threadId: 'other-thread-id',
        replyTo: maxOk.outcome.message_id,
      }),
      (err) => err instanceof DashboardMailError && err.status === 400 && err.reason === 'thread-mismatch',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Thread & history pagination and corrupt-record incompleteness disclosure
// ---------------------------------------------------------------------------

test('MAIL-6: paginates threads and history cleanly and discloses corrupt records', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: clock });

    const t1 = await mail.sendMessage({ commandId: 'cmd-t1', to: 'codex', body: 'Thread 1 msg 1' });
    await mail.sendMessage({ commandId: 'cmd-t1-m2', to: 'codex', body: 'Thread 1 msg 2', threadId: t1.outcome.thread_id });
    await mail.sendMessage({ commandId: 'cmd-t1-m3', to: 'codex', body: 'Thread 1 msg 3', threadId: t1.outcome.thread_id });
    await mail.sendMessage({ commandId: 'cmd-t2', to: 'claude', body: 'Thread 2 msg 1' });
    await mail.sendMessage({ commandId: 'cmd-t3', to: 'codex', body: 'Thread 3 msg 1' });

    // Paginate threads with limit: 2.
    const tp1 = mail.listThreads({ limit: 2 });
    assert.equal(tp1.threads.length, 2);
    assert.equal(tp1.complete, false);
    assert.deepEqual(tp1.incomplete_reasons, ['paginated']);
    assert.ok(tp1.next);

    const tp2 = mail.listThreads({ limit: 2, cursor: tp1.next });
    assert.equal(tp2.threads.length, 1);
    assert.equal(tp2.complete, true);
    assert.deepEqual(tp2.incomplete_reasons, []);
    assert.equal(tp2.next, null);

    // Paginate history of thread 1 with limit: 2.
    const hp1 = mail.getThreadHistory(t1.outcome.thread_id, { limit: 2 });
    assert.equal(hp1.messages.length, 2);
    assert.equal(hp1.complete, false);
    assert.deepEqual(hp1.incomplete_reasons, ['paginated']);
    assert.ok(hp1.next);

    const hp2 = mail.getThreadHistory(t1.outcome.thread_id, { limit: 2, cursor: hp1.next });
    assert.equal(hp2.messages.length, 1);
    assert.equal(hp2.complete, true);
    assert.equal(hp2.next, null);
    assert.deepEqual(
      [...hp1.messages, ...hp2.messages].map((m) => m.body),
      ['Thread 1 msg 1', 'Thread 1 msg 2', 'Thread 1 msg 3'],
    );

    // Corrupt message file in <mailDir>/messages/ -> disclosed as dropped + corrupt-records.
    writeFileSync(join(dir, 'messages', 'corrupt-record.json'), '{not-valid-json', 'utf8');
    const withCorrupt = mail.listThreads({ limit: 10 });
    assert.equal(withCorrupt.dropped, 1);
    assert.equal(withCorrupt.complete, false);
    assert.ok(withCorrupt.incomplete_reasons.includes('corrupt-records'));

    const histCorrupt = mail.getThreadHistory(t1.outcome.thread_id, { limit: 10 });
    assert.equal(histCorrupt.dropped, 1);
    assert.equal(histCorrupt.complete, false);
    assert.ok(histCorrupt.incomplete_reasons.includes('corrupt-records'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. HTTP routes, #74 Auth, exact-Origin enforcement, and 32KB body limit
// ---------------------------------------------------------------------------

test('MAIL-7: HTTP routes enforce #74 auth, exact Origin, 32KB cap, logout replay rejection, and unconfigured 503', async () => {
  const dir = makeTempDir();
  const eventsDir = makeTempDir('ghub-mail-events-');
  const token = 'test-mail-session-token-secret-xyz';
  const server = createDashboardServer({
    eventsDir,
    sessionToken: token,
    mailDir: dir,
    mailActor: 'owner',
    mailPeers: ['codex', 'claude'],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated requests rejected with 401 missing-session.
    const unauthPeers = await fetch(`${baseUrl}/api/mail/peers`);
    assert.equal(unauthPeers.status, 401);
    assert.equal((await unauthPeers.json()).reason, 'missing-session');

    // 2. Wrong bearer token rejected with 401 invalid-credentials.
    const wrongBearer = await fetch(`${baseUrl}/api/mail/peers`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongBearer.status, 401);
    assert.equal((await wrongBearer.json()).reason, 'invalid-credentials');

    // 3. Exchange token for session cookie via POST /api/session.
    const loginRes = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('ghub_session='));
    const cookie = setCookie.split(';')[0];

    // 4. POST /api/mail/messages without Origin -> 403 invalid-origin.
    const noOrigin = await fetch(`${baseUrl}/api/mail/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ commandId: 'cmd-no-origin', to: 'codex', body: 'Hi' }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal((await noOrigin.json()).reason, 'invalid-origin');

    // 5. POST /api/mail/messages with wrong Origin (localhost vs 127.0.0.1) -> 403 invalid-origin.
    const wrongOrigin = await fetch(`${baseUrl}/api/mail/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: `http://localhost:${port}` },
      body: JSON.stringify({ commandId: 'cmd-wrong-origin', to: 'codex', body: 'Hi' }),
    });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await wrongOrigin.json()).reason, 'invalid-origin');

    // 6. POST /api/mail/messages with >32KB raw payload -> 413.
    const hugeRes = await fetch(`${baseUrl}/api/mail/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
      body: JSON.stringify({ commandId: 'cmd-huge', to: 'codex', body: 'x'.repeat(35_000) }),
    });
    assert.equal(hugeRes.status, 413);

    // 7. Valid POST /api/mail/messages succeeds and GET /api/mail/commands/:id returns receipt without secrets/body.
    const sendRes = await fetch(`${baseUrl}/api/mail/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
      body: JSON.stringify({ commandId: 'cmd-http-1', to: 'codex', body: 'HTTP_SECRET_BODY_42' }),
    });
    assert.equal(sendRes.status, 200);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.source, 'available');
    assert.equal(sendJson.receipt.command_id, 'cmd-http-1');

    const cmdRes = await fetch(`${baseUrl}/api/mail/commands/cmd-http-1`, { headers: { cookie } });
    assert.equal(cmdRes.status, 200);
    const cmdText = await cmdRes.text();
    assert.equal(cmdText.includes('HTTP_SECRET_BODY_42'), false);
    assert.equal(cmdText.includes(token), false);

    const missingCmdRes = await fetch(`${baseUrl}/api/mail/commands/cmd-does-not-exist`, { headers: { cookie } });
    assert.equal(missingCmdRes.status, 404);
    assert.equal((await missingCmdRes.json()).reason, 'receipt-not-found');

    // 8. Logout revokes session; replaying cookie on /api/mail/peers returns 410 replayed-session.
    const logoutRes = await fetch(`${baseUrl}/api/session/logout`, {
      method: 'POST',
      headers: { cookie, origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);

    const replayedRes = await fetch(`${baseUrl}/api/mail/peers`, { headers: { cookie } });
    assert.equal(replayedRes.status, 410);
    assert.equal((await replayedRes.json()).reason, 'replayed-session');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    rmSync(eventsDir, { recursive: true, force: true });
  }

  // 9. Unconfigured mailDir -> 503 mail-unavailable; unconfigured sessionToken -> 503 auth-not-configured.
  const noMailEvents = makeTempDir('ghub-nomail-');
  const noMail = createDashboardServer({ eventsDir: noMailEvents, sessionToken: token, mailDir: null });
  await new Promise((resolve) => noMail.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${noMail.address().port}/api/mail/peers`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).reason, 'mail-unavailable');
  } finally {
    noMail.closeAllConnections();
    await new Promise((resolve) => noMail.close(resolve));
    rmSync(noMailEvents, { recursive: true, force: true });
  }

  const noAuthEvents = makeTempDir('ghub-noauth-');
  const noAuthMail = makeTempDir('ghub-noauth-mail-');
  const noAuth = createDashboardServer({ eventsDir: noAuthEvents, sessionToken: null, mailDir: noAuthMail });
  await new Promise((resolve) => noAuth.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${noAuth.address().port}/api/mail/peers`);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).reason, 'auth-not-configured');
  } finally {
    noAuth.closeAllConnections();
    await new Promise((resolve) => noAuth.close(resolve));
    rmSync(noAuthEvents, { recursive: true, force: true });
    rmSync(noAuthMail, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. JSDOM UI tests: XSS, honest states, pagination, errors, dropped POST recovery
// ---------------------------------------------------------------------------

function replyJson(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => value,
  };
}

function defaultFloorHandler(url) {
  const pathname = new URL(String(url)).pathname;
  if (pathname === '/api/work-overview') return replyJson({ source: 'available', observed_at: '2026-12-10T10:00:00.000Z', truncated: false, works: [] });
  if (pathname === '/api/github/repos') return replyJson({ repositories: [] });
  if (pathname === '/api/events') return replyJson({ source: 'available', events: [], next: null });
  if (pathname === '/api/works') return replyJson({ source: 'available', works: [], next: null });
  if (pathname === '/api/queue') return replyJson({ source: 'available', categories: [{ label: 'Owner', status: 'ok', complete: true, items: [] }], refresh_seconds: 60 });
  if (pathname === '/api/sessions') return replyJson({ source: 'available', sessions: [], complete: true, incomplete_reasons: [], dropped: { total: 0, by_state: {}, ids: [], ids_truncated: false }, unsupported: [] });
  return null;
}

function openMailDom(mailHandler) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  const dom = new JSDOM(HTML, {
    url: 'http://127.0.0.1:47820/',
    runScripts: 'outside-only',
    virtualConsole,
  });
  dom.window.fetch = async (url, options = {}) => {
    const floor = defaultFloorHandler(url);
    if (floor) return floor;
    return mailHandler(new URL(String(url)), options);
  };
  dom.window.eval(SCRIPT);
  return { dom, doc: dom.window.document, errors };
}

async function waitFor(check, label) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('MAIL-UI-1: XSS inertness, honest delivery states, unavailable-state disclosure, and pagination incompleteness', async () => {
  const threadsPage1 = {
    source: 'available',
    actor: 'owner',
    threads: [
      {
        thread_id: `thr-${XSS}`,
        peer: `codex-${XSS}`,
        message_count: 2,
        latest_at: '2026-12-10T10:01:00.000Z',
        latest_message: {
          id: 'm1',
          thread_id: `thr-${XSS}`,
          from: 'owner',
          to: `codex-${XSS}`,
          body: `Hello ${XSS}`,
          created_at: '2026-12-10T10:01:00.000Z',
          delivery: { state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:01:00.000Z' },
        },
      },
    ],
    next: 'cursor-threads-2',
    complete: false,
    incomplete_reasons: ['paginated', 'corrupt-records'],
    dropped: 1,
    unavailable_states: ['delivered', 'answered'],
  };
  const threadsPage2 = {
    source: 'available',
    actor: 'owner',
    threads: [
      {
        thread_id: 'thr-2',
        peer: 'claude',
        message_count: 1,
        latest_at: '2026-12-10T09:00:00.000Z',
        latest_message: {
          id: 'm9',
          thread_id: 'thr-2',
          from: 'owner',
          to: 'claude',
          body: 'Older thread',
          created_at: '2026-12-10T09:00:00.000Z',
          delivery: { state: 'acknowledged', provenance: 'acknowledgement-file', observed_at: '2026-12-10T09:05:00.000Z' },
        },
      },
    ],
    next: null,
    complete: false,
    incomplete_reasons: ['corrupt-records'],
    dropped: 0,
    unavailable_states: ['delivered', 'answered'],
  };
  const historyPage1 = {
    source: 'available',
    actor: 'owner',
    thread_id: `thr-${XSS}`,
    messages: [
      {
        id: 'm1',
        thread_id: `thr-${XSS}`,
        from: 'owner',
        to: `codex-${XSS}`,
        body: `Body ${XSS}`,
        created_at: '2026-12-10T10:00:00.000Z',
        delivery: { state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:00:00.000Z' },
      },
      {
        id: 'm2',
        thread_id: `thr-${XSS}`,
        from: 'owner',
        to: `codex-${XSS}`,
        body: 'Prompt accepted message',
        created_at: '2026-12-10T10:01:00.000Z',
        delivery: { state: 'prompt-accepted', provenance: 'transport-receipt', observed_at: '2026-12-10T10:01:30.000Z' },
      },
    ],
    next: 'cursor-msg-2',
    complete: false,
    incomplete_reasons: ['paginated'],
    dropped: 0,
    unavailable_states: ['delivered', 'answered'],
  };
  const historyPage2 = {
    source: 'available',
    actor: 'owner',
    thread_id: `thr-${XSS}`,
    messages: [
      {
        id: 'm3',
        thread_id: `thr-${XSS}`,
        from: 'owner',
        to: `codex-${XSS}`,
        body: 'Failed message',
        created_at: '2026-12-10T10:02:00.000Z',
        delivery: { state: 'failed', provenance: 'transport-receipt', observed_at: '2026-12-10T10:02:30.000Z' },
      },
    ],
    next: null,
    complete: true,
    incomplete_reasons: [],
    dropped: 0,
    unavailable_states: ['delivered', 'answered'],
  };

  const { dom, doc, errors } = openMailDom((url) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: [`codex-${XSS}`, 'claude'] });
    if (url.pathname === '/api/mail/threads') {
      return replyJson(url.searchParams.get('cursor') === 'cursor-threads-2' ? threadsPage2 : threadsPage1);
    }
    if (url.pathname.startsWith('/api/mail/threads/')) {
      return replyJson(url.searchParams.get('cursor') === 'cursor-msg-2' ? historyPage2 : historyPage1);
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => doc.querySelectorAll('.mail-thread-item').length === 1, 'threads page 1');

    // Unavailable states explicitly disclosed.
    const notice = doc.getElementById('mail-unavailable-notice').textContent;
    assert.match(notice, /delivered/i);
    assert.match(notice, /answered/i);
    assert.match(notice, /unavailable/i);

    // Thread list pagination & corrupt disclosure.
    assert.match(doc.getElementById('mail-threads-status').textContent, /Incomplete/i);
    assert.match(doc.getElementById('mail-threads-status').textContent, /paginated/i);
    assert.match(doc.getElementById('mail-threads-status').textContent, /corrupt-records/i);
    assert.equal(doc.getElementById('mail-threads-more').hidden, false);

    // Click More threads -> appends second page.
    doc.getElementById('mail-threads-more').click();
    await waitFor(() => doc.querySelectorAll('.mail-thread-item').length === 2, 'threads page 2');
    assert.equal(doc.getElementById('mail-threads-more').hidden, true);

    // Open XSS thread -> verify inert rendering, honest delivery notes, and history pagination.
    doc.querySelector('.mail-thread-item').click();
    await waitFor(() => doc.querySelectorAll('.mail-message').length === 2, 'history page 1');

    assert.equal(doc.querySelector('#mail-xss'), null);
    assert.equal(dom.window.mailXss, undefined);
    const messagesText = doc.getElementById('mail-thread-messages').textContent;
    assert.ok(messagesText.includes(XSS));
    assert.match(messagesText, /queued/i);
    assert.match(messagesText, /mail-store/i);
    assert.match(messagesText, /accepted is not delivered, read or answered/i);
    assert.match(messagesText, /prompt-accepted/i);
    assert.match(messagesText, /transport-receipt/i);
    assert.match(messagesText, /Prompt accepted by transport; still not delivered, read or answered/i);

    assert.match(doc.getElementById('mail-thread-status').textContent, /Incomplete/i);
    assert.match(doc.getElementById('mail-thread-status').textContent, /paginated/i);
    assert.equal(doc.getElementById('mail-thread-more').hidden, false);

    doc.getElementById('mail-thread-more').click();
    await waitFor(() => doc.querySelectorAll('.mail-message').length === 3, 'history page 2');
    assert.match(doc.getElementById('mail-thread-messages').textContent, /failed/i);
    assert.equal(doc.getElementById('mail-thread-more').hidden, true);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('MAIL-UI-2: specific validation errors (>20,000 chars without maxlength truncation, empty, self-addressed, auth)', async () => {
  const { dom, doc, errors } = openMailDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex', 'owner'] });
    if (url.pathname === '/api/mail/threads') return replyJson({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'answered'] });
    if (url.pathname === '/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      if (payload.to === 'owner') return replyJson({ error: 'Cannot send a message to yourself', reason: 'self-addressed' }, 400);
      return replyJson({ error: 'Session expired', reason: 'session-expired' }, 401);
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => !doc.getElementById('mail-recipient').disabled, 'peers loaded');

    const bodyEl = doc.getElementById('mail-compose-body');
    const formEl = doc.getElementById('mail-compose-form');
    const statusEl = doc.getElementById('mail-compose-status');

    // No maxlength attribute so 20,001 chars reaches validation.
    assert.equal(bodyEl.hasAttribute('maxlength'), false);

    // 1. Empty body.
    bodyEl.value = '   ';
    formEl.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /empty-body/i.test(statusEl.textContent), 'empty-body error');

    // 2. 20,001 chars -> specific body-too-long error & live counter .is-over.
    bodyEl.value = 'x'.repeat(20_001);
    bodyEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.ok(doc.getElementById('mail-compose-count').classList.contains('is-over'));
    assert.match(doc.getElementById('mail-compose-count').textContent, /20,001 \/ 20,000/);
    formEl.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /body-too-long/i.test(statusEl.textContent), 'body-too-long error');
    assert.equal(bodyEl.value.length, 20_001);

    // 3. Self-addressed error from server.
    doc.getElementById('mail-recipient').value = 'owner';
    bodyEl.value = 'Self message';
    bodyEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    formEl.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /self-addressed/i.test(statusEl.textContent), 'self-addressed error');

    // 4. Auth expiry error surfaces #auth-banner.
    doc.getElementById('mail-recipient').value = 'codex';
    doc.getElementById('mail-recipient').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    formEl.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => doc.getElementById('auth-banner').hidden === false, 'auth banner shown');
    assert.equal(doc.getElementById('auth-banner').dataset.reason, 'session-expired');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('MAIL-UI-3: response lost BEFORE write reconciles via GET /api/mail/commands/:id -> 404 without blind POST retry', async () => {
  let postCount = 0;
  let capturedCommandId = null;
  let probedCommandId = null;

  const { dom, doc, errors } = openMailDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex'] });
    if (url.pathname === '/api/mail/threads') return replyJson({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'answered'] });
    if (url.pathname === '/api/mail/messages' && options.method === 'POST') {
      postCount += 1;
      capturedCommandId = JSON.parse(options.body).commandId;
      throw new Error('network connection dropped before write');
    }
    if (url.pathname.startsWith('/api/mail/commands/')) {
      probedCommandId = decodeURIComponent(url.pathname.slice('/api/mail/commands/'.length));
      return replyJson({ error: 'Not found', reason: 'receipt-not-found' }, 404);
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => !doc.getElementById('mail-recipient').disabled, 'peers loaded');

    const bodyEl = doc.getElementById('mail-compose-body');
    bodyEl.value = 'Draft lost before write';
    doc.getElementById('mail-compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => /Not recorded by server/i.test(doc.getElementById('mail-compose-status').textContent), 'not recorded status');
    assert.equal(postCount, 1, 'must never blindly retry POST');
    assert.ok(capturedCommandId);
    assert.equal(probedCommandId, capturedCommandId);
    assert.equal(bodyEl.value, 'Draft lost before write', 'draft must be preserved');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('MAIL-UI-4: response lost AFTER write reconciles via GET /api/mail/commands/:id -> 200 without blind POST retry', async () => {
  let postCount = 0;
  let capturedCommandId = null;
  let probedCommandId = null;

  const { dom, doc, errors } = openMailDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex'] });
    if (url.pathname === '/api/mail/threads') {
      return replyJson({
        source: 'available',
        actor: 'owner',
        threads: capturedCommandId ? [{
          thread_id: 'thr-recovered',
          peer: 'codex',
          message_count: 1,
          latest_at: '2026-12-10T10:10:00.000Z',
          latest_message: {
            id: 'msg-rec-1',
            thread_id: 'thr-recovered',
            from: 'owner',
            to: 'codex',
            body: 'Draft persisted before drop',
            created_at: '2026-12-10T10:10:00.000Z',
            delivery: { state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:10:00.000Z' },
          },
        }] : [],
        next: null,
        complete: true,
        incomplete_reasons: [],
        dropped: 0,
        unavailable_states: ['delivered', 'answered'],
      });
    }
    if (url.pathname === '/api/mail/threads/thr-recovered') {
      return replyJson({
        source: 'available',
        actor: 'owner',
        thread_id: 'thr-recovered',
        messages: [{
          id: 'msg-rec-1',
          thread_id: 'thr-recovered',
          from: 'owner',
          to: 'codex',
          body: 'Draft persisted before drop',
          created_at: '2026-12-10T10:10:00.000Z',
          delivery: { state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:10:00.000Z' },
        }],
        next: null,
        complete: true,
        incomplete_reasons: [],
        dropped: 0,
        unavailable_states: ['delivered', 'answered'],
      });
    }
    if (url.pathname === '/api/mail/messages' && options.method === 'POST') {
      postCount += 1;
      capturedCommandId = JSON.parse(options.body).commandId;
      throw new Error('network connection dropped after write');
    }
    if (url.pathname.startsWith('/api/mail/commands/')) {
      probedCommandId = decodeURIComponent(url.pathname.slice('/api/mail/commands/'.length));
      return replyJson({
        source: 'available',
        receipt: {
          id: 'rcpt-recovered-1',
          command_id: probedCommandId,
          type: 'mail-send',
          outcome: { message_id: 'msg-rec-1', thread_id: 'thr-recovered', to: 'codex', status: 'queued' },
          recorded_at: '2026-12-10T10:10:00.000Z',
          duplicate: false,
        },
      });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => !doc.getElementById('mail-recipient').disabled, 'peers loaded');

    const bodyEl = doc.getElementById('mail-compose-body');
    bodyEl.value = 'Draft persisted before drop';
    doc.getElementById('mail-compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => /Confirmed queued after reconnect \(receipt rcpt-recovered-1\)/i.test(doc.getElementById('mail-compose-status').textContent), 'confirmed queued status');
    await waitFor(() => doc.getElementById('mail-thread-messages').textContent.includes('Draft persisted before drop'), 'recovered message rendered');

    assert.equal(postCount, 1, 'must never blindly retry POST');
    assert.equal(probedCommandId, capturedCommandId);
    assert.equal(bodyEl.value, '', 'draft cleared once confirmed');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('MAIL-UI-5 (#270): reply retry after a lost response keeps its frozen target and is stored once', async () => {
  const stored = [];
  const posts = [];
  let serverUp = true;
  const msg = (id, from, to, body) => ({
    id, thread_id: 'thr-1', from, to, body,
    created_at: '2026-12-10T10:10:00.000Z',
    delivery: { state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:10:00.000Z' },
  });
  stored.push(msg('msg-1', 'codex', 'owner', 'Hello'));
  const page = { source: 'available', actor: 'owner', next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'answered'] };

  const { dom, doc, errors } = openMailDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex'] });
    if (url.pathname === '/api/mail/threads') {
      return replyJson({ ...page, threads: [{ thread_id: 'thr-1', peer: 'codex', message_count: stored.length, latest_at: '2026-12-10T10:10:00.000Z', latest_message: stored[stored.length - 1] }] });
    }
    if (url.pathname === '/api/mail/threads/thr-1') return replyJson({ ...page, thread_id: 'thr-1', messages: stored.slice() });
    if (url.pathname === '/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      posts.push(payload);
      const same = stored.find((m) => m.command_id === payload.commandId);
      if (!same) {
        const m = msg(`msg-${stored.length + 1}`, 'owner', 'codex', payload.body);
        m.command_id = payload.commandId;
        m.reply_to = payload.replyTo;
        stored.push(m);
        m.target = payload.replyTo;
      } else if (same.reply_to !== payload.replyTo) {
        return replyJson({ error: 'command-id-conflict' }, 409);
      }
      if (!serverUp || posts.length === 1) throw new Error('response lost');
      const m = stored.find((x) => x.command_id === payload.commandId);
      return replyJson({ source: 'available', receipt: { id: 'rcpt-1', command_id: payload.commandId, type: 'mail-send', outcome: { message_id: m.id, thread_id: 'thr-1', to: 'codex', status: 'queued' }, recorded_at: '2026-12-10T10:10:00.000Z', duplicate: posts.length > 1 } });
    }
    if (url.pathname.startsWith('/api/mail/commands/')) throw new Error('server unreachable');
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => doc.querySelectorAll('.mail-thread-item').length === 1, 'threads');
    doc.querySelector('.mail-thread-item').click();
    await waitFor(() => doc.getElementById('mail-thread-messages').textContent.includes('Hello'), 'history');

    const bodyEl = doc.getElementById('mail-reply-body');
    bodyEl.value = 'My reply';
    const submit = () => doc.getElementById('mail-reply-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    submit();
    await waitFor(() => /remains uncertain/i.test(doc.getElementById('mail-reply-status').textContent), 'uncertain');
    await waitFor(() => !doc.getElementById('mail-reply-submit').disabled, 'send finished');

    // Refresh shows the committed message as the new thread tail.
    doc.getElementById('mail-refresh').click();
    await waitFor(() => doc.getElementById('mail-thread-messages').textContent.includes('My reply'), 'refreshed');

    serverUp = true;
    submit();
    await waitFor(() => posts.length === 2, 'retry posted');
    await waitFor(() => /Already queued/.test(doc.getElementById('mail-reply-status').textContent), 'retry accepted');

    assert.equal(posts[1].commandId, posts[0].commandId);
    assert.equal(posts[1].replyTo, posts[0].replyTo, 'retry repeats the original reply target');
    assert.equal(stored.filter((m) => m.body === 'My reply').length, 1, 'stored exactly once');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

// ---------------------------------------------------------------------------
// 7. Real headless Chrome CDP phone-viewport walkthrough (390x844)
// ---------------------------------------------------------------------------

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

test('MAIL-CDP-1: headless Chrome phone viewport (390x844) sign-in -> Mail -> send XSS -> ack -> reply -> zero overflow', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome/Chromium binary not found (set CHROME_PATH to run real browser check)');
    return;
  }

  const mailDir = makeTempDir('ghub-mail-cdp-');
  const eventsDir = makeTempDir('ghub-mail-cdp-events-');
  const profileDir = makeTempDir('ghub-mail-cdp-profile-');
  const token = 'cdp-mail-owner-token-987654';
  const server = createDashboardServer({
    eventsDir,
    sessionToken: token,
    mailDir,
    mailActor: 'owner',
    mailPeers: ['codex', 'claude'],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let chrome = null;
  let cdp = null;
  try {
    chrome = await launchChrome(chromePath, profileDir);
    cdp = await connectCdp(chrome.wsUrl);

    const pageErrors = [];
    cdp.on('Runtime.exceptionThrown', (params) => {
      pageErrors.push(params.exceptionDetails?.text || 'uncaught exception');
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });

    // Sign in via /auth form so browser holds the HttpOnly session cookie.
    await cdp.send('Page.navigate', { url: `${baseUrl}/auth` });
    // The page script is `defer`: wait for `complete` so the submit handler is
    // bound before the form is submitted.
    await cdp.waitForExpr(`Boolean(document.querySelector('input[type="password"], #auth-token')) && document.readyState === 'complete'`, 'auth form');
    await cdp.evaluate(`(() => {
      const input = document.querySelector('#auth-token') || document.querySelector('input[type="password"]');
      input.value = ${JSON.stringify(token)};
      const form = input.closest('form');
      form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);

    // Wait for dashboard redirect. The nav markup is static (`dashboard/index.html`
    // ships the whole `.mobile-nav`), so its presence does not prove `app.js` has
    // run. The click handler is bound in that deferred script (`app.js:618`), and a
    // click on an unbound button is lost rather than queued. Wait for `aria-current`
    // on the Floor button, which only `app.js` sets via `showView('floor')`.
    await cdp.waitForExpr(
      `Boolean(document.querySelector('.mobile-nav [data-go="mail"]')) && document.querySelector('[data-go="floor"]')?.getAttribute('aria-current') === 'page'`,
      'dashboard mobile nav bound by app.js',
    );

    // Open Mail view via mobile nav.
    await cdp.evaluate(`document.querySelector('.mobile-nav [data-go="mail"]').click()`);
    await cdp.waitForExpr(
      `document.querySelector('[data-view="mail"]')?.hidden === false && document.getElementById('mail-recipient')?.disabled === false`,
      'mail view and peers loaded',
    );

    // Verify zero horizontal overflow on 390px phone viewport.
    const overflowBefore = await cdp.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`);
    assert.equal(overflowBefore, true, 'Mail view must have zero horizontal overflow on 390px phone viewport');

    // Compose & send message containing an XSS payload.
    const cdpBody = `Phone check ${XSS}`;
    await cdp.evaluate(`(() => {
      document.getElementById('mail-recipient').value = 'codex';
      const ta = document.getElementById('mail-compose-body');
      ta.value = ${JSON.stringify(cdpBody)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('mail-compose-submit').click();
    })()`);

    await cdp.waitForExpr(
      `document.getElementById('mail-thread-messages')?.textContent.includes('Phone check')`,
      'sent message rendered in thread history',
    );

    const xssCheck = await cdp.evaluate(`({
      injectedNode: Boolean(document.querySelector('#mail-xss')),
      windowFlag: window.mailXss,
      badge: document.querySelector('.mail-delivery-badge')?.textContent,
      badgeState: document.querySelector('.mail-delivery-badge')?.dataset.state,
      historyText: document.getElementById('mail-thread-messages')?.textContent,
    })`);
    assert.equal(xssCheck.injectedNode, false);
    assert.equal(xssCheck.windowFlag, undefined);
    // The stage badge says accepted and never claims delivered (#236).
    assert.equal(xssCheck.badge, 'accepted');
    assert.equal(xssCheck.badgeState, 'queued');
    assert.match(xssCheck.historyText, /mail-store/);
    assert.match(xssCheck.historyText, /accepted is not delivered, read or answered/i);

    // Acknowledge from peer store, then click Refresh and verify state transitions to acknowledged.
    const codexStore = createStore({ root: mailDir, actor: 'codex', peers: ['owner', 'codex', 'claude'] });
    const inbox = codexStore.inbox();
    assert.equal(inbox.length, 1);
    codexStore.ackMessage({ messageId: inbox[0].id });

    await cdp.evaluate(`document.getElementById('mail-refresh').click()`);
    await cdp.waitForExpr(
      `document.querySelector('.mail-delivery-badge')?.dataset.state === 'acknowledged'`,
      'acknowledged delivery badge after refresh',
    );
    const ackText = await cdp.evaluate(`document.getElementById('mail-thread-messages')?.textContent`);
    assert.match(ackText, /acknowledgement-file/);
    const ackBadge = await cdp.evaluate(`document.querySelector('.mail-delivery-badge')?.textContent`);
    assert.equal(ackBadge, 'accepted', 'acknowledged is still accepted, never delivered or read');

    // Send a reply in the thread.
    await cdp.evaluate(`(() => {
      const ta = document.getElementById('mail-reply-body');
      ta.value = 'Follow-up reply from phone';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('mail-reply-submit').click();
    })()`);

    await cdp.waitForExpr(
      `document.querySelectorAll('.mail-message').length === 2`,
      'reply rendered in thread history',
    );

    const overflowAfter = await cdp.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`);
    assert.equal(overflowAfter, true, 'Mail view with messages must have zero horizontal overflow on 390px phone viewport');
    assert.deepEqual(pageErrors, [], `Expected zero page errors, got: ${pageErrors.join('; ')}`);
  } finally {
    if (cdp) {
      try { cdp.ws.close(); } catch { /* ignore */ }
    }
    if (chrome?.proc) {
      await teardownChildTree({ proc: chrome.proc, dir: profileDir });
    } else {
      rmSync(profileDir, { recursive: true, force: true });
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(mailDir, { recursive: true, force: true });
    rmSync(eventsDir, { recursive: true, force: true });
  }
});
