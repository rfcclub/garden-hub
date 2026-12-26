// Colony Mesh transport for colony chat (#236): the hub's own registered Mesh
// identity, messages travelling through the existing Mesh, and authenticated
// inbound conversation/reply evidence. Run: node --test tools/ghub-mesh.test.mjs
//
// The delivery-stage decision lives in tools/ghub-mesh-rules.ts and is proven
// with gdp-wired; these tests drive the real functions the transport and the
// mail service import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardMail } from './ghub-dashboard-mail.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import {
  MESH_STAGE_NAMES, createMeshTransport, meshStageName, parseInboxFrame, resolveMeshTarget, stageFromEvents,
} from './ghub-mesh-transport.mjs';
import { meshStage } from './ghub-mesh-rules.ts';

function makeTempDir(prefix = 'ghub-mesh-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// A fake Colony Mesh + identity-runtime: the same routes and shapes the real
// gateway and identity-runtime answer with. Every request is recorded so a
// test can assert what the hub actually sent and under whose identity.
function fakeMesh({ meshId = 'garden-hub-garden-hub-1a2b3c4d@nams-mac', inbox = [], conversations = {}, recipient = 'codex-codex-9f8e7d6c@nams-mac' } = {}) {
  const calls = [];
  const sent = [];
  const reports = [];
  const state = { inbox: [...inbox], conversations: { ...conversations } };

  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method: options.method ?? 'GET', path: parsed.pathname, body, headers: options.headers ?? {} });

    if (parsed.pathname === '/identity-runtime/garden-hub/join') {
      return jsonResponse({
        leaseId: 'lease-1',
        sessionToken: 'session-token-secret',
        expiresAt: Date.now() + 30 * 60 * 1000,
        meshEnrollment: {
          status: 'enrolled',
          meshId,
          heartbeatCredential: 'inbox-capability-secret',
          leaseExpiresAt: Date.now() + 30 * 60 * 1000,
        },
      });
    }
    if (parsed.pathname === '/identity-runtime/continuity/mesh/list') {
      return jsonResponse({
        [recipient]: { status: 'online' },
        'claude-claude-11223344@nams-mac': { status: 'offline' },
      });
    }
    if (parsed.pathname === '/identity-runtime/continuity/mesh/send') {
      sent.push(body);
      const target = body.target;
      const id = `conv-${sent.length}`;
      return jsonResponse({
        results: { [target]: { status: 'accepted', conversationId: id } },
      });
    }
    if (parsed.pathname.endsWith('/heartbeat')) {
      return jsonResponse({ ok: true });
    }
    if (parsed.pathname === '/a2a') {
      if (body && body.method === 'tasks/get') {
        reports.push(body);
        const conversation = state.conversations[body.params.conversationId];
        return jsonResponse({
          jsonrpc: '2.0', id: body.id,
          result: { id: body.params.conversationId, events: conversation ?? [] },
        });
      }
      return jsonResponse({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32601, message: 'unknown' } });
    }
    if (parsed.pathname === '/a2a/inbox/events') {
      const after = Number(parsed.searchParams.get('after') ?? '0');
      const frames = state.inbox
        .filter((item) => item.cursor > after)
        .map((item) => `id: ${item.cursor}\nevent: inbound\ndata: ${JSON.stringify(item)}\n\n`);
      return sseResponse(frames);
    }
    return jsonResponse({ error: 'not found' }, 404);
  };

  return { fetchImpl, calls, sent, reports, state, meshId };
}

// ---------------------------------------------------------------------------
// 1. Proven delivery-stage rule, driven through the real functions
// ---------------------------------------------------------------------------

test('MESH-1: the proven meshStage rule decides the stage; accepted is not delivered', () => {
  // Every combination: a stage above accepted needs its recorded evidence.
  for (const accepted of [0, 1]) {
    for (const delivered of [0, 1]) {
      for (const visible of [0, 1]) {
        for (const replied of [0, 1]) {
          for (const failed of [0, 1]) {
            const level = meshStage(accepted, delivered, visible, replied, failed);
            assert.ok(level >= 0 && level <= 4, 'level is in range');
            const name = meshStageName(accepted, delivered, visible, replied, failed);
            assert.equal(name, MESH_STAGE_NAMES[level]);
            if (level === 1) assert.ok(delivered >= 1 || visible >= 1 || replied >= 1, 'delivered needs evidence');
            if (level === 2) assert.ok(visible >= 1, 'read needs visible');
            if (level === 3) assert.ok(replied >= 1, 'answered needs a reply');
            if (level === 4) assert.ok(failed >= 1, 'unavailable needs a failure');
            if (accepted >= 1 && !delivered && !visible && !replied && !failed) {
              assert.equal(level, 0, 'accepted with no report is not delivered');
            }
          }
        }
      }
    }
  }

  // stageFromEvents: only the recorded event types raise the stage.
  assert.equal(stageFromEvents([]).stage, 'accepted');
  assert.equal(stageFromEvents([{ type: 'accepted' }]).stage, 'accepted');
  assert.equal(stageFromEvents([{ type: 'delivered' }]).stage, 'delivered');
  assert.equal(stageFromEvents([{ type: 'delivered' }, { type: 'visible' }]).stage, 'read');
  assert.equal(stageFromEvents([{ type: 'visible' }, { type: 'replied', content: 'done', createdAt: '2026-12-10T10:05:00.000Z' }]).stage, 'answered');
  assert.equal(stageFromEvents([{ type: 'delivery_failed' }]).stage, 'unavailable');
  assert.equal(stageFromEvents([{ type: 'failed' }]).stage, 'unavailable');

  // A recorded reply carries its text and time, read from the conversation.
  const answered = stageFromEvents([
    { type: 'accepted' }, { type: 'delivered' }, { type: 'visible' },
    { type: 'replied', content: 'on it', createdAt: '2026-12-10T10:05:00.000Z' },
  ]);
  assert.equal(answered.stage, 'answered');
  assert.deepEqual(answered.reply, { content: 'on it', at: '2026-12-10T10:05:00.000Z' });
  assert.equal(answered.observed_at, '2026-12-10T10:05:00.000Z');
});

// ---------------------------------------------------------------------------
// 2. The hub's own registered Mesh identity
// ---------------------------------------------------------------------------

test('MESH-2: the hub joins Mesh under its own identity and sends as itself, never as an agent', async () => {
  const mesh = fakeMesh();
  const transport = createMeshTransport({
    agent: 'garden-hub',
    harness: 'garden-hub',
    cwd: '/hub',
    machine: 'nams-mac.local',
    fetchImpl: mesh.fetchImpl,
    now: () => Date.parse('2026-12-10T10:00:00.000Z'),
  });

  const sent = await transport.send({
    to: 'codex-codex-9f8e7d6c@nams-mac',
    content: 'stand-up in five',
    messageId: 'msg-1',
  });
  assert.equal(sent.status, 'accepted');
  assert.equal(sent.conversationId, 'conv-1');
  assert.equal(sent.meshId, 'codex-codex-9f8e7d6c@nams-mac');

  // The join was the hub's own identity with its own installation metadata.
  const join = mesh.calls.find((call) => call.path.endsWith('/join'));
  assert.ok(join, 'the hub joined Mesh');
  assert.equal(join.path, '/identity-runtime/garden-hub/join');
  assert.equal(join.body.clientId, 'garden-hub');
  assert.equal(join.body.mesh.harness, 'garden-hub');
  assert.equal(join.body.mesh.machine, 'nams-mac');
  assert.equal(join.body.mesh.cwd, '/hub');

  // The send went through the hub's continuity grant with the hub's own mesh
  // ID as `from`: a recipient sees the true sender.
  assert.equal(mesh.sent.length, 1);
  assert.equal(mesh.sent[0].from, mesh.meshId);
  assert.equal(mesh.sent[0].target, 'codex-codex-9f8e7d6c@nams-mac');
  assert.equal(mesh.sent[0].content, 'stand-up in five');
  assert.equal(mesh.sent[0].messageId, 'msg-1');
  const sendCall = mesh.calls.find((call) => call.path.endsWith('/mesh/send'));
  assert.equal(sendCall.body.leaseId, 'lease-1');
  assert.equal(sendCall.body.sessionToken, 'session-token-secret');

  // A bare agent name resolves to its online mesh ID; an offline one does not.
  const directory = await transport.list();
  assert.equal(resolveMeshTarget('codex', directory), 'codex-codex-9f8e7d6c@nams-mac');
  assert.equal(resolveMeshTarget('claude', directory), null, 'offline agent is not addressed');
  assert.equal(resolveMeshTarget('nobody', directory), null);

  // An unknown recipient is reported unavailable, never accepted.
  const missing = await transport.send({ to: 'nobody', content: 'hello', messageId: 'msg-2' });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.conversationId, null);
});

test('MESH-3: the Mesh inbox trusts only the verified sender line, and delivery evidence is read back', async () => {
  // Mesh writes the `[mesh from <mesh ID>]` first line itself. A frame whose
  // first line is not that line has no trusted sender.
  const verified = parseInboxFrame(
    'id: 4\nevent: inbound\ndata: {"cursor":4,"conversationId":"c-1","sender":"mesh-service@local","content":"[mesh from codex-codex-9f8e7d6c@nams-mac]\\nhello","createdAt":"2026-12-10T10:01:00.000Z"}\n\n',
  );
  assert.equal(verified.cursor, 4);
  assert.equal(verified.from, 'codex-codex-9f8e7d6c@nams-mac');
  assert.equal(verified.body, 'hello');

  const reply = parseInboxFrame(
    'id: 5\nevent: inbound\ndata: {"cursor":5,"conversationId":"c-2","content":"[mesh reply from claude-claude-11223344@nams-mac re conversation_id=conv-1]\\nall done"}\n\n',
  );
  assert.equal(reply.from, 'claude-claude-11223344@nams-mac');
  assert.equal(reply.replyTo, 'conv-1');
  assert.equal(reply.body, 'all done');

  // A spoofed sender line or a malformed frame is refused.
  assert.equal(parseInboxFrame('data: {"cursor":6,"conversationId":"c-3","content":"hello from me"}'), null);
  assert.equal(parseInboxFrame('data: not-json'), null);
  assert.equal(parseInboxFrame('event: error\ndata: {"message":"no"}'), null);

  const mesh = fakeMesh({
    inbox: [
      { cursor: 4, conversationId: 'c-1', sender: 'mesh-service@local', content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nhello', createdAt: '2026-12-10T10:01:00.000Z' },
    ],
    conversations: {
      'conv-1': [
        { sequence: 1, type: 'accepted', content: 'stand-up', createdAt: '2026-12-10T10:00:00.000Z' },
        { sequence: 2, type: 'delivered', content: null, createdAt: '2026-12-10T10:00:30.000Z' },
      ],
    },
  });
  const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });

  const items = await transport.inbox({ after: 0, waitMs: 50 });
  assert.equal(items.length, 1);
  assert.equal(items[0].from, 'codex-codex-9f8e7d6c@nams-mac');
  assert.equal(items[0].body, 'hello');

  // Delivery evidence is read from the recorded conversation, with the hub's
  // own inbox capability as the bearer.
  const stage = await transport.stageFor('conv-1');
  assert.equal(stage.stage, 'delivered');
  assert.equal(stage.provenance, 'mesh-conversation');
  const tasksGet = mesh.reports.find((rpc) => rpc.method === 'tasks/get');
  assert.equal(tasksGet.params.conversationId, 'conv-1');
  const a2aCall = mesh.calls.find((call) => call.path === '/a2a');
  assert.equal(a2aCall.headers.authorization, 'Bearer inbox-capability-secret');
});

// ---------------------------------------------------------------------------
// 3. Mail service over the Mesh: evidence-backed stages, text never leaks
// ---------------------------------------------------------------------------

test('MESH-4: a message travels through Mesh and its stage comes from recorded events, not from acceptance', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh();
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex-codex-9f8e7d6c@nams-mac'],
      meshTransport: transport,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });

    const sent = await mail.sendMessage({
      commandId: 'cmd-mesh-1',
      to: 'codex-codex-9f8e7d6c@nams-mac',
      body: 'secret plan for the colony',
    });
    assert.equal(sent.outcome.stage, 'accepted');
    assert.equal(sent.outcome.mesh_status, 'accepted');
    assert.equal(sent.outcome.conversation_id, 'conv-1');

    // Accepted is not delivered: nothing reported yet.
    let history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages[0].delivery.stage, 'accepted');
    assert.equal(history.messages[0].delivery.provenance, 'mesh-conversation');
    assert.deepEqual(history.unavailable_states, [], 'Mesh supplies delivered/read/answered evidence');

    // The recipient reports delivered, then visible, then a reply.
    mesh.state.conversations['conv-1'] = [
      { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
      { sequence: 2, type: 'delivered', createdAt: '2026-12-10T10:00:30.000Z' },
    ];
    let synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.tracked, 1);
    history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages[0].delivery.stage, 'delivered');

    mesh.state.conversations['conv-1'].push(
      { sequence: 3, type: 'visible', createdAt: '2026-12-10T10:01:00.000Z' },
      { sequence: 4, type: 'replied', content: 'on it now', createdAt: '2026-12-10T10:02:00.000Z' },
    );
    await mail.syncMesh({ waitMs: 20 });
    history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages[0].delivery.stage, 'answered');
    assert.equal(history.messages.length, 2, 'the reply is stored in the same thread');
    assert.equal(history.messages[1].body, 'on it now');
    assert.equal(history.messages[1].reply_to, sent.outcome.message_id);

    // Message text never enters the Mesh state file, the ledger or the receipt.
    const meshState = readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8');
    assert.equal(meshState.includes('secret plan'), false);
    assert.equal(meshState.includes('on it now'), false);
    assert.equal(meshState.includes('inbox-capability-secret'), false);
    assert.equal(meshState.includes('session-token-secret'), false);
    const ledger = readFileSync(join(dir, 'owner-mail-receipts.json'), 'utf8');
    assert.equal(ledger.includes('secret plan'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-268: a registered card address is a valid recipient, any other mesh address is not', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh();
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [], meshTransport: transport,
      recipientAddresses: ['codex-codex-9f8e7d6c@nams-mac'],
    });
    const sent = await mail.sendMessage({ commandId: 'cmd-card-1', to: 'codex-codex-9f8e7d6c@nams-mac', body: 'report' });
    assert.equal(sent.outcome.mesh_status, 'accepted');
    await assert.rejects(
      async () => mail.sendMessage({ commandId: 'cmd-card-2', to: 'other-codex-00000000@nams-mac', body: 'report' }),
      /Invalid recipient/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-5: an inbound Mesh item is recorded as delivered evidence and can be answered', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh({
      inbox: [
        {
          cursor: 7, conversationId: 'conv-in', sender: 'mesh-service@local',
          content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nneed the release notes',
          createdAt: '2026-12-10T10:03:00.000Z',
        },
      ],
    });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [], meshTransport: transport,
      now: () => new Date('2026-12-10T10:04:00.000Z'),
    });

    const synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.inbound, 1);
    assert.equal(synced.cursor, 7);

    // The inbound message is in the thread list, with authenticated arrival
    // evidence but still only accepted (nobody reported seeing it).
    const threads = mail.listThreads({});
    assert.equal(threads.threads.length, 1);
    const inbound = threads.threads[0].latest_message;
    assert.equal(inbound.from, 'codex-codex-9f8e7d6c@nams-mac');
    assert.equal(inbound.body, 'need the release notes');
    assert.equal(inbound.delivery.stage, 'accepted');
    assert.equal(inbound.delivery.provenance, 'mesh-inbox');

    // A second sync does not duplicate the item: the cursor advanced.
    const again = await mail.syncMesh({ waitMs: 20 });
    assert.equal(again.inbound, 0);
    assert.equal(mail.listThreads({}).threads[0].message_count, 1);

    // The sender is now addressable, so the owner can reply over the Mesh.
    const recipients = mail.listRecipients();
    assert.ok(recipients.recipients.some((entry) => entry.id === 'codex-codex-9f8e7d6c@nams-mac'));
    const reply = await mail.sendMessage({
      commandId: 'cmd-mesh-reply',
      replyTo: inbound.id,
      body: 'here they are',
    });
    assert.equal(reply.outcome.to, 'codex-codex-9f8e7d6c@nams-mac');
    assert.equal(reply.outcome.mesh_status, 'accepted');
    assert.equal(mesh.sent.length, 1);
    assert.equal(mesh.sent[0].from, mesh.meshId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-6: an unreachable Mesh never loses the local message; its stage stays accepted', async () => {
  const dir = makeTempDir();
  try {
    const failing = {
      agent: 'garden-hub',
      async send() { throw new Error('connection refused'); },
      async inbox() { throw new Error('connection refused'); },
      async stageFor() { throw new Error('connection refused'); },
    };
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex-codex-9f8e7d6c@nams-mac'], meshTransport: failing,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });
    const sent = await mail.sendMessage({
      commandId: 'cmd-mesh-down',
      to: 'codex-codex-9f8e7d6c@nams-mac',
      body: 'are you there',
    });
    assert.equal(sent.outcome.stage, 'accepted');
    assert.equal(sent.outcome.mesh_status, 'unavailable');
    const history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages[0].delivery.stage, 'accepted');
    assert.equal(history.messages[0].delivery.provenance, 'mail-store');

    await assert.rejects(
      () => mail.syncMesh({ waitMs: 20 }),
      (error) => error.status === 503,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-8: two messages in one Mesh conversation are both kept, not collapsed into one id', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh({
      inbox: [
        {
          cursor: 11, conversationId: 'conv-multi', sender: 'mesh-service@local',
          content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nfirst question',
          createdAt: '2026-12-10T10:03:00.000Z',
        },
        {
          cursor: 12, conversationId: 'conv-multi', sender: 'mesh-service@local',
          content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nsecond question',
          createdAt: '2026-12-10T10:04:00.000Z',
        },
      ],
    });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [], meshTransport: transport,
      now: () => new Date('2026-12-10T10:05:00.000Z'),
    });

    const synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.inbound, 2, 'both items in one conversation are recorded');
    assert.equal(synced.cursor, 12);

    const bodies = mail.listThreads({}).threads
      .flatMap((thread) => mail.getThreadHistory(thread.thread_id).messages)
      .map((message) => message.body)
      .sort();
    assert.deepEqual(bodies, ['first question', 'second question']);

    // A third item in the same conversation, seen later, is also kept.
    mesh.state.inbox.push({
      cursor: 13, conversationId: 'conv-multi', sender: 'mesh-service@local',
      content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nthird question',
      createdAt: '2026-12-10T10:06:00.000Z',
    });
    const third = await mail.syncMesh({ waitMs: 20 });
    assert.equal(third.inbound, 1);
    assert.equal(third.cursor, 13);
    const all = mail.listThreads({}).threads
      .flatMap((thread) => mail.getThreadHistory(thread.thread_id).messages)
      .map((message) => message.body);
    assert.ok(all.includes('third question'));

    // Re-syncing the same cursor adds nothing: a duplicate is still a duplicate.
    const again = await mail.syncMesh({ waitMs: 20 });
    assert.equal(again.inbound, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-9: two replies recorded in one Mesh conversation are both kept', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh();
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex-codex-9f8e7d6c@nams-mac'], meshTransport: transport,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });
    const sent = await mail.sendMessage({
      commandId: 'cmd-mesh-two-replies',
      to: 'codex-codex-9f8e7d6c@nams-mac',
      body: 'please send both halves',
    });
    const conversationId = sent.outcome.conversation_id;
    mesh.state.conversations[conversationId] = [
      { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
      { sequence: 2, type: 'replied', content: 'first half', createdAt: '2026-12-10T10:02:00.000Z' },
    ];
    await mail.syncMesh({ waitMs: 20 });
    let history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages.length, 2);
    assert.ok(history.messages.some((message) => message.body === 'first half'));

    // A later reply in the same conversation arrives as its own message.
    mesh.state.conversations[conversationId].push(
      { sequence: 3, type: 'replied', content: 'second half', createdAt: '2026-12-10T10:05:00.000Z' },
    );
    await mail.syncMesh({ waitMs: 20 });
    history = mail.getThreadHistory(sent.outcome.thread_id);
    const bodies = history.messages.map((message) => message.body);
    assert.ok(bodies.includes('first half'), 'the earlier reply is kept');
    assert.ok(bodies.includes('second half'), 'the later reply is recorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-266: a reply seen in both conversation events and the inbox is shown once', async () => {
  for (const inboxFirst of [false, true]) {
    const dir = makeTempDir();
    try {
      const mesh = fakeMesh();
      const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
      const mail = createDashboardMail({
        mailDir: dir, actor: 'owner', peers: ['codex-codex-9f8e7d6c@nams-mac'], meshTransport: transport,
        now: () => new Date('2026-12-10T10:00:00.000Z'),
      });
      const sent = await mail.sendMessage({ commandId: `cmd-266-${inboxFirst}`, to: 'codex-codex-9f8e7d6c@nams-mac', body: 'question' });
      const conversationId = sent.outcome.conversation_id;
      const events = [
        { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
        { sequence: 2, type: 'replied', content: 'the answer', createdAt: '2026-12-10T10:02:00.000Z' },
      ];
      const copy = {
        cursor: 3, conversationId: 'conv-other',
        content: `[mesh reply from codex-codex-9f8e7d6c@nams-mac re conversation_id=${conversationId}]\nthe answer`,
        createdAt: '2026-12-10T10:02:00.000Z',
      };
      if (inboxFirst) mesh.state.inbox.push(copy); else mesh.state.conversations[conversationId] = events;
      await mail.syncMesh({ waitMs: 20 });
      if (inboxFirst) mesh.state.conversations[conversationId] = events; else mesh.state.inbox.push(copy);
      await mail.syncMesh({ waitMs: 20 });
      const answers = mail.getThreadHistory(sent.outcome.thread_id).messages.filter((m) => m.body === 'the answer');
      assert.equal(answers.length, 1);
      assert.equal(answers[0].reply_to, sent.outcome.message_id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('MESH-266: a skipped duplicate never drops a later reply, and equal text for another message is kept', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh();
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex-codex-9f8e7d6c@nams-mac'], meshTransport: transport,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });
    const peer = 'codex-codex-9f8e7d6c@nams-mac';
    const first = await mail.sendMessage({ commandId: 'cmd-266-a', to: peer, body: 'question one' });
    const second = await mail.sendMessage({ commandId: 'cmd-266-b', to: peer, body: 'question two' });
    const c1 = first.outcome.conversation_id;
    const c2 = second.outcome.conversation_id;
    mesh.state.conversations[c1] = [
      { sequence: 1, type: 'replied', content: 'the answer', createdAt: '2026-12-10T10:02:00.000Z' },
    ];
    await mail.syncMesh({ waitMs: 20 });
    const copy = (cursor, conv, text) => ({
      cursor, conversationId: 'conv-other',
      content: `[mesh reply from ${peer} re conversation_id=${conv}]\n${text}`,
      createdAt: '2026-12-10T10:03:00.000Z',
    });
    // The duplicate comes first, then a different reply and an equal text for another message.
    mesh.state.inbox.push(copy(3, c1, 'the answer'), copy(4, c1, 'a later answer'), copy(5, c2, 'the answer'));
    const synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.cursor, 5);
    const one = mail.getThreadHistory(first.outcome.thread_id).messages.map((m) => m.body);
    assert.equal(one.filter((b) => b === 'the answer').length, 1);
    assert.ok(one.includes('a later answer'), 'the reply after the skipped duplicate is recorded');
    const two = mail.getThreadHistory(second.outcome.thread_id).messages.map((m) => m.body);
    assert.ok(two.includes('the answer'), 'equal text answering another message is kept');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-10: the inbox cursor skips an unrecordable frame but never past an item that failed to record', async () => {
  const dir = makeTempDir();
  try {
    const mesh = fakeMesh({
      inbox: [
        {
          cursor: 21, conversationId: 'conv-cursor', sender: 'mesh-service@local',
          content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\n',
          createdAt: '2026-12-10T10:03:00.000Z',
        },
        {
          cursor: 22, conversationId: 'conv-cursor', sender: 'mesh-service@local',
          content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nkept later',
          createdAt: '2026-12-10T10:04:00.000Z',
        },
      ],
    });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [], meshTransport: transport,
      now: () => new Date('2026-12-10T10:05:00.000Z'),
    });

    // The mail store cannot be written: the item's text must not be lost, so
    // the cursor stays before it and the next sync retries it.
    const blocked = join(dir, 'messages');
    writeFileSync(blocked, 'not a directory');
    const failed = await mail.syncMesh({ waitMs: 20 });
    assert.equal(failed.inbound, 0);
    assert.equal(failed.cursor, 21, 'the empty frame is behind the cursor; the unrecorded item is not');

    rmSync(blocked, { force: true });
    const synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.cursor, 22, 'both frames are now behind the cursor');
    assert.equal(synced.inbound, 1, 'the empty frame is skipped; the real item is recorded');
    const bodies = mail.listThreads({}).threads
      .flatMap((thread) => mail.getThreadHistory(thread.thread_id).messages)
      .map((message) => message.body);
    assert.deepEqual(bodies, ['kept later']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. HTTP routes: the Mesh identity and sync behind the chat access rule
// ---------------------------------------------------------------------------

function sendUnix(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: '127.0.0.1:47820', ...headers } },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function startUnix(options) {
  const server = createDashboardServer(options);
  const socketPath = join(makeTempDir('ghub-mesh-sock-'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('MESH-7: the Mesh routes report the hub identity and sync behind the chat access rule', async () => {
  const dir = makeTempDir();
  const token = 'test-mesh-owner-token-secret-xyz';
  const mesh = fakeMesh({
    inbox: [
      {
        cursor: 2, conversationId: 'conv-http', sender: 'mesh-service@local',
        content: '[mesh from codex-codex-9f8e7d6c@nams-mac]\nhello over http',
        createdAt: '2026-12-10T10:01:00.000Z',
      },
    ],
  });
  const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl, now: () => Date.parse('2026-12-10T10:00:00.000Z') });
  const running = await startUnix({
    eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner',
    mailPeers: ['codex-codex-9f8e7d6c@nams-mac'],
    meshTransport: transport,
    allowedHosts: ['hub.lan:47820'], allowedOrigins: ['https://hub.lan:47820'],
    now: () => new Date('2026-12-10T10:00:00.000Z'),
  });
  try {
    const { socketPath } = running;
    const host = { host: 'hub.lan:47820' };
    const auth = { ...host, authorization: `Bearer ${token}` };

    // On the private-network web view the identity read needs no token (the
    // owner's decision), and it never returns a credential.
    const info = await sendUnix(socketPath, '/api/mail/mesh', { headers: host });
    assert.equal(info.status, 200);
    const body = JSON.parse(info.body);
    assert.equal(body.configured, true);
    assert.equal(body.agent, 'garden-hub');
    assert.equal(info.body.includes('secret'), false, 'no credential is returned');

    // An anonymous sync is refused: the no-token web view still needs the exact
    // Origin, and a native client needs a paired device token.
    const noOrigin = await sendUnix(socketPath, '/api/mail/mesh/sync', { method: 'POST', headers: host });
    assert.equal(noOrigin.status, 403);
    assert.equal(JSON.parse(noOrigin.body).reason, 'invalid-origin');

    const synced = await sendUnix(socketPath, '/api/mail/mesh/sync', {
      method: 'POST', headers: { ...auth, origin: 'https://hub.lan:47820' },
    });
    assert.equal(synced.status, 200);
    assert.equal(JSON.parse(synced.body).inbound, 1);

    // The message is visible in threads with the authenticated inbound stage.
    const threads = JSON.parse((await sendUnix(socketPath, '/api/mail/threads', { headers: auth })).body);
    assert.equal(threads.threads.length, 1);
    assert.equal(threads.threads[0].latest_message.delivery.provenance, 'mesh-inbox');

    // Wrong method is refused.
    const getSync = await sendUnix(socketPath, '/api/mail/mesh/sync', { headers: auth });
    assert.equal(getSync.status, 405);
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-251: a send during a suspended sync keeps its conversation link', async () => {
  const dir = makeTempDir();
  try {
    const recipient = 'worker-codex-1234abcd@example-host';
    const mesh = fakeMesh({ recipient });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    let enterInbox;
    let releaseInbox;
    const entered = new Promise((resolve) => { enterInbox = resolve; });
    const release = new Promise((resolve) => { releaseInbox = resolve; });
    const originalInbox = transport.inbox.bind(transport);
    transport.inbox = async (options) => {
      enterInbox();
      await release;
      return originalInbox(options);
    };
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner',
      peers: [recipient], meshTransport: transport,
    });
    const syncing = mail.syncMesh({ waitMs: 20 });
    await entered;
    let sent;
    try {
      sent = await mail.sendMessage({
        commandId: 'cmd-concurrent-send', to: recipient, body: 'fixture',
      });
    } finally {
      releaseInbox();
      await syncing;
    }
    const state = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(state.messages[sent.outcome.message_id]?.conversation_id, sent.outcome.conversation_id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-251: overlapping syncs and a send during stage lookup preserve state', async () => {
  const dir = makeTempDir();
  try {
    const recipient = 'worker-codex-1234abcd@example-host';
    const mesh = fakeMesh({ recipient });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner',
      peers: [recipient], meshTransport: transport });
    const send = (commandId) => mail.sendMessage({ commandId,
      to: recipient, body: 'fixture' });
    const first = await send('cmd-first');
    let enterStage;
    let releaseStage;
    const entered = new Promise((resolve) => { enterStage = resolve; });
    const release = new Promise((resolve) => { releaseStage = resolve; });
    const originalStage = transport.stageFor;
    transport.stageFor = async (...args) => {
      enterStage();
      await release;
      return originalStage(...args);
    };
    let inboxCalls = 0;
    const originalInbox = transport.inbox;
    transport.inbox = async (...args) => {
      inboxCalls++;
      return originalInbox(...args);
    };
    const syncing = mail.syncMesh({ waitMs: 20 });
    await entered;
    const anotherSync = mail.syncMesh({ waitMs: 20 });
    let second;
    let callsWhileSuspended;
    try {
      second = await send('cmd-second');
      callsWhileSuspended = inboxCalls;
    } finally {
      releaseStage();
      await Promise.all([syncing, anotherSync]);
    }
    assert.equal(callsWhileSuspended, 1);
    const state = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(state.messages[first.outcome.message_id]?.conversation_id, 'conv-1');
    assert.equal(state.messages[second.outcome.message_id]?.conversation_id, 'conv-2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-254: failed reply write withholds answered stage and retries past MAX_MESH_TRACKED once storage recovers', async () => {
  const dir = makeTempDir();
  try {
    const recipient = 'worker-codex-1234abcd@example-host';
    const mesh = fakeMesh({ recipient });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });
    const first = await mail.sendMessage({ commandId: 'cmd-254-first', to: recipient, body: 'question one' });
    const firstConv = first.outcome.conversation_id;
    mesh.state.conversations[firstConv] = [
      { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
      { sequence: 2, type: 'delivered', createdAt: '2026-12-10T10:01:00.000Z' },
      { sequence: 3, type: 'visible', createdAt: '2026-12-10T10:02:00.000Z' },
      { sequence: 4, type: 'replied', content: 'recovered answer', createdAt: '2026-12-10T10:03:00.000Z' },
    ];

    // Block mail-store writes so the reply record fails while remote reports replied.
    const blocked = join(dir, 'messages');
    const existingMessages = readFileSync(join(blocked, `${first.outcome.message_id}.json`), 'utf8');
    rmSync(blocked, { recursive: true, force: true });
    writeFileSync(blocked, 'not a directory');

    const failedSync = await mail.syncMesh({ waitMs: 20 });
    assert.equal(failedSync.reply_failed, 1, 'sync reports the failed reply record write');
    const stateDuringFailure = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8'));
    assert.ok(
      !stateDuringFailure.messages[first.outcome.message_id].events.includes('replied'),
      'must not claim replied/answered before the reply record is stored',
    );
    assert.equal(stateDuringFailure.messages[first.outcome.message_id].reply_pending, true);

    // Restore storage and send 55 newer messages so firstConv drops out of MAX_MESH_TRACKED (50).
    rmSync(blocked, { force: true });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(blocked, { recursive: true, mode: 0o700 });
    writeFileSync(join(blocked, `${first.outcome.message_id}.json`), existingMessages, { mode: 0o600 });
    for (let i = 0; i < 55; i++) {
      await mail.sendMessage({ commandId: `cmd-254-filler-${i}`, to: recipient, body: `filler ${i}` });
    }

    const recovered = await mail.syncMesh({ waitMs: 20 });
    assert.equal(recovered.reply_failed, 0);
    const history = mail.getThreadHistory(first.outcome.thread_id);
    assert.ok(
      history.messages.some((message) => message.body === 'recovered answer'),
      'failed reply must be retried and recorded even after falling outside MAX_MESH_TRACKED',
    );
    const stateAfter = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8'));
    assert.ok(stateAfter.messages[first.outcome.message_id].events.includes('replied'));
    assert.equal(Boolean(stateAfter.messages[first.outcome.message_id].reply_pending), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-254: interrupted stage refresh after cursor save stays retryable across restart and past MAX_MESH_TRACKED', async () => {
  const dir = makeTempDir();
  try {
    const recipient = 'worker-codex-1234abcd@example-host';
    const mesh = fakeMesh({
      recipient,
      inbox: [{
        cursor: 1, conversationId: 'conv-in-1', sender: 'mesh-service@local',
        content: `[mesh from ${recipient}]\ninbound before exit`,
        createdAt: '2026-12-10T10:01:00.000Z',
      }],
    });
    const transport1 = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    const mail1 = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport1,
      now: () => new Date('2026-12-10T10:00:00.000Z'),
    });
    const first = await mail1.sendMessage({ commandId: 'cmd-254-stage-1', to: recipient, body: 'track me' });
    const firstConv = first.outcome.conversation_id;
    mesh.state.conversations[firstConv] = [
      { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
      { sequence: 2, type: 'delivered', createdAt: '2026-12-10T10:01:00.000Z' },
      { sequence: 3, type: 'replied', content: 'delayed stage reply', createdAt: '2026-12-10T10:02:00.000Z' },
    ];

    // Simulate interruption right after cursor save before stage refresh completes.
    transport1.stageFor = async () => { throw new Error('interrupted after cursor save'); };
    const interrupted = await mail1.syncMesh({ waitMs: 20 });
    assert.equal(interrupted.cursor, 1, 'cursor persisted after durable inbound write');
    assert.equal(interrupted.stage_failed, 1);

    // Ordinary restart on the same directory must retain the already-written inbound record.
    const transport2 = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    const mail2 = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport2,
      now: () => new Date('2026-12-10T10:05:00.000Z'),
    });
    const bodiesAfterRestart = mail2.listThreads({}).threads
      .flatMap((thread) => mail2.getThreadHistory(thread.thread_id).messages)
      .map((message) => message.body);
    assert.ok(bodiesAfterRestart.includes('inbound before exit'), 'ordinary exit keeps written inbound record');

    // Push firstConv out of MAX_MESH_TRACKED (50), then resume sync.
    for (let i = 0; i < 55; i++) {
      await mail2.sendMessage({ commandId: `cmd-254-stage-filler-${i}`, to: recipient, body: `s-filler ${i}` });
    }
    const resumed = await mail2.syncMesh({ waitMs: 20 });
    assert.equal(resumed.stage_failed, 0);
    const history = mail2.getThreadHistory(first.outcome.thread_id);
    assert.ok(
      history.messages.some((message) => message.body === 'delayed stage reply'),
      'interrupted stage refresh must remain retryable past MAX_MESH_TRACKED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-254: inbound record is fsynced (file + dir) before cursor commit; durability faults hold cursor and recover without duplicates', async () => {
  const { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync: writeFs, readdirSync } = await import('node:fs');
  const dir = makeTempDir();
  try {
    const ops = [];
    const fdPaths = new Map();
    let failFsyncForMessage = true;
    let failStateCommitOnce = false;
    const fileOps = {
      openSync(path, flags, mode) {
        const fd = openSync(path, flags, mode);
        fdPaths.set(fd, path);
        return fd;
      },
      writeFileSync(fd, data, enc) {
        ops.push(`write:${String(fdPaths.get(fd) ?? '')}`);
        return writeFs(fd, data, enc);
      },
      fsyncSync(fd) {
        const path = String(fdPaths.get(fd) ?? '');
        ops.push(`fsync:${path}`);
        if (failFsyncForMessage && path.includes('messages/mesh-')) {
          throw Object.assign(new Error('injected fsync EIO'), { code: 'EIO' });
        }
        if (failStateCommitOnce && path.endsWith('mesh-deliveries.json')) {
          failStateCommitOnce = false;
          throw Object.assign(new Error('injected dir fsync EIO'), { code: 'EIO' });
        }
        return fsyncSync(fd);
      },
      closeSync(fd) {
        fdPaths.delete(fd);
        return closeSync(fd);
      },
      renameSync(from, to) {
        ops.push(`rename:${to}`);
        if (failStateCommitOnce && to.endsWith('mesh-deliveries.json')) {
          failStateCommitOnce = false;
          throw Object.assign(new Error('injected state rename EIO'), { code: 'EIO' });
        }
        return renameSync(from, to);
      },
      unlinkSync(path) {
        ops.push(`unlink:${path}`);
        return unlinkSync(path);
      },
    };

    const recipient = 'worker-codex-1234abcd@example-host';
    const mesh = fakeMesh({
      recipient,
      inbox: [{
        cursor: 1, conversationId: 'conv-dur-1', sender: 'mesh-service@local',
        content: `[mesh from ${recipient}]\ndurable inbound`,
        createdAt: '2026-12-10T10:01:00.000Z',
      }],
    });
    const transport = createMeshTransport({ fetchImpl: mesh.fetchImpl });
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport,
      fileOps, now: () => new Date('2026-12-10T10:02:00.000Z'),
    });

    // 1. File fsync failure before rename: temp file cleaned up, cursor stays 0.
    const failed = await mail.syncMesh({ waitMs: 20 });
    assert.equal(failed.inbound, 0);
    assert.equal(failed.inbound_failed, 1);
    assert.equal(failed.cursor, 0);
    assert.equal(readdirSync(join(dir, 'messages')).filter((f) => f.endsWith('.tmp')).length, 0);

    // 2. Recover file fsync, fail mesh-deliveries.json commit after recordInbound succeeds.
    failFsyncForMessage = false;
    failStateCommitOnce = true;
    ops.length = 0;
    await assert.rejects(() => mail.syncMesh({ waitMs: 20 }), /injected state rename EIO/);
    const stateAfterFailedCommit = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(stateAfterFailedCommit.inbox_cursor, 0, 'cursor remains 0 when state commit fails');

    // Verify recordInbound finished write -> fsync(file) -> rename -> fsync(dir) BEFORE state commit started.
    const idxMsgFsync = ops.findIndex((o) => o.startsWith('fsync:') && o.includes('messages/mesh-') && o.endsWith('.tmp'));
    const idxMsgRename = ops.findIndex((o) => o.startsWith('rename:') && o.includes('messages/mesh-'));
    const idxMsgDirFsync = ops.findIndex((o) => o.startsWith('fsync:') && o.endsWith('/messages'));
    const idxStateWrite = ops.findIndex((o) => o.startsWith('write:') && o.includes('mesh-deliveries.json.') && o.endsWith('.tmp'));
    assert.ok(idxMsgFsync !== -1 && idxMsgRename > idxMsgFsync && idxMsgDirFsync > idxMsgRename && idxStateWrite > idxMsgDirFsync);

    // 3. Restart on same directory: item is already stored, cursor catches up with zero duplicates.
    const restarted = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: [recipient],
      meshTransport: createMeshTransport({ fetchImpl: mesh.fetchImpl }),
      fileOps, now: () => new Date('2026-12-10T10:03:00.000Z'),
    });
    const recovered = await restarted.syncMesh({ waitMs: 20 });
    assert.equal(recovered.cursor, 1);
    assert.equal(recovered.inbound, 0, 'deduplicated without creating a second copy');
    const allBodies = restarted.listThreads({}).threads
      .flatMap((t) => restarted.getThreadHistory(t.thread_id).messages)
      .map((m) => m.body);
    assert.deepEqual(allBodies, ['durable inbound']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MESH-258: transient tasks/get failures through real createMeshTransport preserve events and pending flags', async () => {
  const modes = ['http-503', 'rpc-error', 'malformed', 'throw'];
  for (const mode of modes) {
    const dir = makeTempDir(`ghub-mesh-258-${mode}-`);
    try {
      const recipient = 'worker-codex-1234abcd@example-host';
      const mesh = fakeMesh({ recipient });
      let failTasksGet = false;
      const wrappedFetch = async (url, options = {}) => {
        const parsed = new URL(String(url));
        const body = options.body ? JSON.parse(options.body) : null;
        if (failTasksGet && parsed.pathname === '/a2a' && body?.method === 'tasks/get') {
          if (mode === 'http-503') return jsonResponse({ error: 'unavailable' }, 503);
          if (mode === 'rpc-error') return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'boom' } });
          if (mode === 'malformed') return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { id: body.params.conversationId } });
          throw new Error('socket reset');
        }
        return mesh.fetchImpl(url, options);
      };
      const transport = createMeshTransport({ fetchImpl: wrappedFetch });
      const mail = createDashboardMail({
        mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport,
        now: () => new Date('2026-12-10T10:00:00.000Z'),
      });
      const sent = await mail.sendMessage({ commandId: `cmd-258-${mode}`, to: recipient, body: 'question' });
      const convId = sent.outcome.conversation_id;
      mesh.state.conversations[convId] = [
        { sequence: 1, type: 'accepted', createdAt: '2026-12-10T10:00:00.000Z' },
        { sequence: 2, type: 'delivered', createdAt: '2026-12-10T10:01:00.000Z' },
        { sequence: 3, type: 'replied', content: `reply-${mode}`, createdAt: '2026-12-10T10:02:00.000Z' },
      ];

      // Step 1: fail reply write so events=['accepted','delivered'] and reply_pending=true, stage_pending=true.
      const msgDir = join(dir, 'messages');
      const savedMsg = readFileSync(join(msgDir, `${sent.outcome.message_id}.json`), 'utf8');
      rmSync(msgDir, { recursive: true, force: true });
      writeFileSync(msgDir, 'blocked');
      const s1 = await mail.syncMesh({ waitMs: 20 });
      assert.equal(s1.reply_failed, 1, mode);

      // Step 2: restore storage, inject transient tasks/get failure through the REAL transport.
      rmSync(msgDir, { force: true });
      const { mkdirSync } = await import('node:fs');
      mkdirSync(msgDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(msgDir, `${sent.outcome.message_id}.json`), savedMsg, { mode: 0o600 });
      failTasksGet = true;
      const s2 = await mail.syncMesh({ waitMs: 20 });
      assert.equal(s2.stage_failed, 1, `${mode}: must count transient read failure`);
      const mid = JSON.parse(readFileSync(join(dir, 'mesh-deliveries.json'), 'utf8')).messages[sent.outcome.message_id];
      assert.deepEqual(mid.events, ['accepted', 'delivered'], `${mode}: must preserve prior events`);
      assert.equal(mid.stage_pending, true, `${mode}: must keep stage_pending`);
      assert.equal(mid.reply_pending, true, `${mode}: must keep reply_pending`);

      // Step 3: push past MAX_MESH_TRACKED (50), recover Mesh, sync, and verify reply lands.
      failTasksGet = false;
      for (let i = 0; i < 55; i++) {
        await mail.sendMessage({ commandId: `cmd-258-f-${mode}-${i}`, to: recipient, body: `f ${i}` });
      }
      const s3 = await mail.syncMesh({ waitMs: 20 });
      assert.equal(s3.stage_failed, 0, mode);
      assert.equal(s3.reply_failed, 0, mode);
      const bodies = mail.getThreadHistory(sent.outcome.thread_id).messages.map((m) => m.body);
      assert.ok(bodies.includes(`reply-${mode}`), `${mode}: reply must recover past MAX_MESH_TRACKED`);

      // Valid empty events list stays distinguishable from failure (no unavailable flag).
      const emptyConv = 'conv-empty-valid';
      mesh.state.conversations[emptyConv] = [];
      const emptyStage = await transport.stageFor(emptyConv);
      assert.notEqual(emptyStage.unavailable, true, `${mode}: valid empty event list is not unavailable`);
      assert.deepEqual(emptyStage.events, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('MESH-256: cross-process lock preserves concurrent send, inbound cursor, and recovers dead-PID stale locks', async () => {
  const { spawn } = await import('node:child_process');
  const { readdirSync } = await import('node:fs');
  const runChild = (code, args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (exitCode) => resolve({ exitCode, stderr }));
  });

  // Case 1: Two OS processes race between sendMessage (recordMeshSend) and syncMesh (inbound commit cursor 1).
  const dir1 = makeTempDir('ghub-mesh-256-two-');
  try {
    const barrier = join(dir1, 'barrier');
    const code = `
      import { existsSync, renameSync, writeFileSync } from 'node:fs';
      import { createDashboardMail } from './tools/ghub-dashboard-mail.mjs';
      const [role, dir, barrier] = process.argv.slice(1);
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const wait = (f, maxMs) => { const end = Date.now() + maxMs; while (!existsSync(f) && Date.now() < end) sleep(5); };
      const recipient = 'worker-codex-1234abcd@example-host';
      const fileOps = {
        renameSync(from, to) {
          if (to.endsWith('mesh-deliveries.json') && role === 'B') {
            writeFileSync(barrier + '.b-in-lock', '1');
            sleep(80);
          }
          return renameSync(from, to);
        },
      };
      const transport = {
        agent: 'hub',
        send: async ({ messageId }) => ({ status: 'accepted', conversationId: 'conv-' + messageId, meshId: recipient }),
        inbox: async () => role === 'B'
          ? [{ cursor: 1, conversationId: 'conv-in-1', from: recipient, body: 'from-b', createdAt: '2026-12-10T10:00:00.000Z' }]
          : [],
        stageFor: async () => ({ events: ['accepted'], observed_at: '2026-12-10T10:00:00.000Z', reply: null, replies: [] }),
      };
      const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport, fileOps });
      if (role === 'A') {
        wait(barrier + '.b-in-lock', 2000);
        await mail.sendMessage({ commandId: 'cmd-256-a', to: recipient, body: 'from A' });
      } else {
        await mail.syncMesh();
      }
    `;
    const [a, b] = await Promise.all([
      runChild(code, ['A', dir1, barrier]),
      runChild(code, ['B', dir1, barrier]),
    ]);
    assert.equal(a.exitCode, 0, a.stderr);
    assert.equal(b.exitCode, 0, b.stderr);
    const state = JSON.parse(readFileSync(join(dir1, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(Object.keys(state.messages).length, 1, 'concurrent send conversation link must survive');
    assert.equal(state.inbox_cursor, 1, 'concurrent inbound cursor must survive');
    assert.deepEqual(readdirSync(dir1).filter((n) => n.includes('.lock')), []);
  } finally {
    rmSync(dir1, { recursive: true, force: true });
  }

  // Case 2: Concurrent inbox syncs (cursor 5 vs cursor 2) never regress cursor.
  const dir2 = makeTempDir('ghub-mesh-256-cur-');
  try {
    const code = `
      import { createDashboardMail } from './tools/ghub-dashboard-mail.mjs';
      const [maxCursorRaw, dir] = process.argv.slice(1);
      const maxCursor = Number(maxCursorRaw);
      const recipient = 'worker-codex-1234abcd@example-host';
      const inbox = [];
      for (let c = 1; c <= maxCursor; c++) {
        inbox.push({ cursor: c, conversationId: 'conv-c-' + c, from: recipient, body: 'msg-' + c, createdAt: '2026-12-10T10:00:00.000Z' });
      }
      const transport = {
        agent: 'hub',
        send: async () => ({ status: 'unavailable', conversationId: null }),
        inbox: async ({ after }) => inbox.filter((item) => item.cursor > after),
        stageFor: async () => ({ events: ['accepted'], observed_at: '2026-12-10T10:00:00.000Z', reply: null, replies: [] }),
      };
      const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport });
      await mail.syncMesh();
    `;
    const [r5, r2] = await Promise.all([
      runChild(code, ['5', dir2]),
      runChild(code, ['2', dir2]),
    ]);
    assert.equal(r5.exitCode, 0, r5.stderr);
    assert.equal(r2.exitCode, 0, r2.stderr);
    const state = JSON.parse(readFileSync(join(dir2, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(state.inbox_cursor, 5, 'inbox_cursor must stay at highest committed cursor');
    assert.equal(Object.keys(state.inbound).length, 5);
    assert.deepEqual(readdirSync(dir2).filter((n) => n.includes('.lock')), []);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }

  // Case 3: Four processes racing on one dead-PID stale lock all succeed without losing any send or leaving lock artifacts.
  const dir3 = makeTempDir('ghub-mesh-256-stale-');
  try {
    writeFileSync(join(dir3, 'mesh-deliveries.json.lock'), JSON.stringify({ pid: 2147483646, token: 'dead-holder' }) + '\n', { mode: 0o600 });
    const code = `
      import { createDashboardMail } from './tools/ghub-dashboard-mail.mjs';
      const [idx, dir] = process.argv.slice(1);
      const recipient = 'worker-codex-1234abcd@example-host';
      const transport = {
        agent: 'hub',
        send: async ({ messageId }) => ({ status: 'accepted', conversationId: 'conv-stale-' + idx, meshId: recipient }),
        inbox: async () => [],
        stageFor: async () => ({ events: ['accepted'], observed_at: '2026-12-10T10:00:00.000Z', reply: null, replies: [] }),
      };
      const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: [recipient], meshTransport: transport });
      await mail.sendMessage({ commandId: 'cmd-stale-' + idx, to: recipient, body: 'stale-' + idx });
    `;
    const results = await Promise.all([0, 1, 2, 3].map((i) => runChild(code, [String(i), dir3])));
    for (const r of results) assert.equal(r.exitCode, 0, r.stderr);
    const state = JSON.parse(readFileSync(join(dir3, 'mesh-deliveries.json'), 'utf8'));
    assert.equal(Object.keys(state.messages).length, 4, 'all 4 sends must survive stale lock takeover');
    assert.deepEqual(readdirSync(dir3).filter((n) => n.includes('.lock')), [], 'no lock or reclaim files may survive');
  } finally {
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('MESH-255: sync queue enforces mutual exclusion, FIFO order, and tail recovery after rejection', async () => {
  const dir = makeTempDir('ghub-mesh-255-');
  try {
    const order = [];
    let callNum = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst;
    let firstEntered;
    const entered = new Promise((resolve) => { firstEntered = resolve; });
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const transport = {
      agent: 'hub',
      send: async () => ({ status: 'unavailable', conversationId: null }),
      inbox: async () => {
        const myCall = ++callNum;
        order.push(`start:${myCall}`);
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          if (myCall === 1) {
            firstEntered();
            await firstGate;
            throw new Error('first sync rejected');
          }
          await Promise.resolve();
          return [];
        } finally {
          order.push(`end:${myCall}`);
          inFlight -= 1;
        }
      },
      stageFor: async () => ({ events: ['accepted'], observed_at: '2026-12-10T10:00:00.000Z', reply: null, replies: [] }),
    };
    const mail = createDashboardMail({ mailDir: dir, actor: 'owner', peers: [], meshTransport: transport });

    const p1 = mail.syncMesh({ waitMs: 20 });
    await entered;
    const p2 = mail.syncMesh({ waitMs: 20 });
    const p3 = mail.syncMesh({ waitMs: 20 });
    assert.equal(callNum, 1, 'calls 2 and 3 must wait while call 1 is in flight');

    releaseFirst();
    await assert.rejects(() => p1, /mesh-unavailable|Mesh transport is unavailable/);
    const [r2, r3] = await Promise.all([p2, p3]);
    assert.equal(r2.source, 'available');
    assert.equal(r3.source, 'available');
    assert.equal(maxInFlight, 1, 'syncMeshOnce executions must never overlap');
    assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);

    // Queue must return cleanly to idle for subsequent calls.
    const r4 = await mail.syncMesh({ waitMs: 20 });
    assert.equal(r4.source, 'available');
    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3', 'start:4', 'end:4']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
