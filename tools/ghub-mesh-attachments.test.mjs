// Attachments over the mesh (#342): who gets a local path, and how an inbound
// reply binds the file it references.
// Run: node --test tools/ghub-mesh-attachments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardMail } from './ghub-dashboard-mail.mjs';
import { inboundBind } from './ghub-attachment-rules.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
const HUB = 'hub-test@this-mac';
const LOCAL = 'codex-codex-9f8e7d6c@this-mac';
const REMOTE = 'codex-codex-9f8e7d6c@other-box';
const AT = '2026-12-10T10:00:00.000Z';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'ghub-mesh-att-'));
}

function clock() {
  let ms = Date.parse(AT);
  const now = () => new Date(ms);
  now.advance = (seconds) => { ms += seconds * 1000; };
  return now;
}

// A transport in the classic inbox mode.
function inboxTransport(items = []) {
  const sent = [];
  const transport = {
    agent: 'hub', machine: 'this-mac', sent, items,
    async send(input) { sent.push(input); return { status: 'accepted', conversationId: `conv-${sent.length}`, meshId: input.to }; },
    async inbox({ after }) { return items.filter((item) => item.cursor > after); },
    async stageFor() { return { events: ['accepted'], replies: [] }; },
  };
  return transport;
}

// A transport in the history mode: the hub sent one request, the peer replied.
function historyTransport(replyContent) {
  const hub = HUB;
  const request = { cursor: 1, conversationId: 'request-1', logicalId: 'request-1', sender: hub, target: LOCAL, createdAt: AT, content: `[mesh from ${hub}]\nquestion`, state: 'replied', replyTo: null, purgedAt: null };
  const sent = [];
  return {
    agent: 'hub', machine: 'this-mac', sent,
    async historyPage(after) {
      const entries = after < 1 ? [request] : [];
      return { meshId: hub, entries, nextCursor: 1, hasMore: false };
    },
    async historyEvents(id) {
      return id === 'request-1' ? [{ type: 'replied', sequence: 1, logicalId: 'reply:request-1', createdAt: AT, content: replyContent }] : [];
    },
    async send(input) { sent.push(input); return { status: 'accepted', conversationId: `new-${sent.length}`, meshId: input.to }; },
    async inbox() { throw Error('unused'); },
    async stageFor() { throw Error('unused'); },
  };
}

function inboundItem(cursor, content) {
  return {
    cursor, conversationId: `conv-in-${cursor}`, from: LOCAL, body: content, sender: 'mesh-service@local',
    createdAt: AT,
  };
}

async function withMail(transport, fn, options = {}) {
  const dir = tempDir();
  const now = clock();
  try {
    const mail = createDashboardMail({ mailDir: dir, actor: HUB, peers: [LOCAL, REMOTE], meshTransport: transport, now, meshSyncIntervalMs: 0, ...options });
    await fn({ mail, dir, now, store: mail.attachments });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const upload = (store) => store.add({ bytes: PNG, name: 'shot.png' });

test('inboundBind binds a free file once and leaves a held one alone', () => {
  assert.equal(inboundBind(0, 0), 1);
  assert.equal(inboundBind(1, 0), 0, 'held by another message');
  assert.equal(inboundBind(0, 1), 0, 'the same message again changes nothing');
  assert.equal(inboundBind(2, 1), 0);
});

test('a recipient on the hub machine gets the local path, a remote one does not', async () => {
  const transport = inboxTransport();
  await withMail(transport, async ({ mail, store }) => {
    const a = upload(store);
    await mail.sendMessage({ commandId: 'cmd-local', to: LOCAL, body: 'look', attachments: [a.id] });
    assert.match(transport.sent[0].content, new RegExp(`path: .*${a.id}`));
    const b = upload(store);
    await mail.sendMessage({ commandId: 'cmd-remote', to: REMOTE, body: 'look', attachments: [b.id] });
    assert.doesNotMatch(transport.sent[1].content, /path:/);
    assert.match(transport.sent[1].content, /cannot be fetched/);
  });
});

test('a local recipient gets the path in history mode too, and a replay still succeeds', async () => {
  const transport = historyTransport('answer');
  await withMail(transport, async ({ mail, store }) => {
    const a = upload(store);
    const first = await mail.sendMessage({ commandId: 'cmd-h1', to: LOCAL, body: 'look', attachments: [a.id] });
    assert.match(transport.sent[0].content, new RegExp(`path: .*${a.id}`));
    const b = upload(store);
    await mail.sendMessage({ commandId: 'cmd-h2', to: REMOTE, body: 'look', attachments: [b.id] });
    assert.doesNotMatch(transport.sent[1].content, /path:/);
    const replay = await mail.sendMessage({ commandId: 'cmd-h1', to: LOCAL, body: 'look', attachments: [a.id] });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.outcome.message_id, first.outcome.message_id);
    assert.equal(transport.sent.length, 2);
  });
});

test('an agent file referenced in an inbox item binds to it, once, and survives a re-sync', async () => {
  const transport = inboxTransport();
  await withMail(transport, async ({ mail, store, now }) => {
    const file = upload(store);
    transport.items.push(inboundItem(1, `here it is [attachment:${file.id}]`));
    transport.items.push(inboundItem(2, `same file again [attachment:${file.id}]`));
    const synced = await mail.syncMesh({ waitMs: 20 });
    assert.equal(synced.inbound, 2);
    const threads = mail.listThreads({}).threads;
    const messages = threads.flatMap((thread) => mail.getThreadHistory(thread.thread_id).messages);
    const holders = messages.filter((message) => (message.attachments ?? []).some((entry) => entry.id === file.id));
    assert.equal(holders.length, 1, 'the file binds to one message only');
    assert.equal(holders[0].body, 'here it is [attachment:' + file.id + ']');

    // Taking the same items in again changes nothing.
    await mail.syncMesh({ waitMs: 20 });
    now.advance(2 * 3600);
    const after = mail.listThreads({}).threads.flatMap((thread) => mail.getThreadHistory(thread.thread_id).messages);
    assert.equal(after.filter((m) => (m.attachments ?? []).some((e) => e.id === file.id)).length, 1);
    assert.equal(store.read(file.id).bytes.length, PNG.length, 'not swept after the unattached hour');
  });
});

test('a file no message references is swept after one hour, a bound one is not', async () => {
  const transport = inboxTransport();
  await withMail(transport, async ({ mail, store, now }) => {
    const bound = upload(store);
    const loose = upload(store);
    transport.items.push(inboundItem(1, `[attachment:${bound.id}]`));
    await mail.syncMesh({ waitMs: 20 });
    now.advance(3601);
    assert.throws(() => store.read(loose.id), { reason: 'attachment-expired' });
    assert.equal(store.read(bound.id).bytes.length, PNG.length);
  });
});

test('an unknown id, an expired file and a file held by another message are left alone', async () => {
  const transport = inboxTransport();
  await withMail(transport, async ({ mail, store, now }) => {
    const held = upload(store);
    store.claim([held.id], 'cmd-owner');
    store.finalize([held.id], 'cmd-owner', 'owner-msg');
    const old = upload(store);
    now.advance(3601);
    transport.items.push(inboundItem(1, `[attachment:${held.id}] [attachment:${old.id}] [attachment:${'0'.repeat(32)}]`));
    await mail.syncMesh({ waitMs: 20 });
    assert.deepEqual(store.forMessage('owner-msg').map((entry) => entry.id), [held.id]);
    assert.throws(() => store.read(old.id), { reason: 'attachment-expired' });
  });
});

test('in history mode a reply referencing a file binds it and survives a restart', async () => {
  const dir = tempDir();
  const now = clock();
  try {
    const first = createDashboardMail({ mailDir: dir, actor: HUB, peers: [], meshTransport: historyTransport('x'), now });
    const file = upload(first.attachments);
    const transport = historyTransport(`done [attachment:${file.id}]`);
    const mail = createDashboardMail({ mailDir: dir, actor: HUB, peers: [], meshTransport: transport, now });
    const { threads } = await mail.listThreads({});
    const history = await mail.getThreadHistory(threads[0].thread_id);
    const reply = history.messages.find((message) => message.body.startsWith('done'));
    assert.deepEqual(reply.attachments.map((entry) => entry.id), [file.id]);

    // A new service over the same directory (a restart) still shows it, and the
    // unattached hour does not take the file.
    now.advance(2 * 3600);
    const restarted = createDashboardMail({ mailDir: dir, actor: HUB, peers: [], meshTransport: historyTransport(`done [attachment:${file.id}]`), now });
    const again = await restarted.getThreadHistory(threads[0].thread_id);
    assert.deepEqual(again.messages.find((message) => message.body.startsWith('done')).attachments.map((entry) => entry.id), [file.id]);
    assert.equal(restarted.attachments.read(file.id).bytes.length, PNG.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in history mode a second reply cannot take a file the first one holds', async () => {
  const dir = tempDir();
  const now = clock();
  try {
    const seed = createDashboardMail({ mailDir: dir, actor: HUB, peers: [], meshTransport: historyTransport('x'), now });
    const file = upload(seed.attachments);
    const store = seed.attachments;
    store.bindInbound([file.id], 'first-msg');
    store.bindInbound([file.id], 'second-msg');
    store.bindInbound([file.id], 'first-msg');
    assert.deepEqual(store.forMessage('first-msg').map((entry) => entry.id), [file.id]);
    assert.deepEqual(store.forMessage('second-msg'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the hub binds an agent file on its own timer when no client reads', async () => {
  const transport = inboxTransport();
  let tick = null;
  await withMail(transport, async ({ mail, store, now }) => {
    const file = upload(store);
    transport.items.push(inboundItem(1, `[attachment:${file.id}]`));
    tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    now.advance(2 * 3600);
    assert.equal(store.read(file.id).bytes.length, PNG.length);
    mail.close();
  }, { meshSyncIntervalMs: 300000, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
});
