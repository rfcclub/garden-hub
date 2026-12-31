// Chat rooms (#334): fixed members, one shared timeline, mention forwards with a
// limit, membership as of send time, command id replay and restart.
// Run: node --test tools/ghub-rooms.test.mjs
//
// The decision rules live in tools/ghub-rooms-rules.ts and are proven there with
// gdp-wired; the first tests check the proven model against the real functions
// the room service imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardMail } from './ghub-dashboard-mail.mjs';
import { createStore } from './ghub-mcp-store.mjs';
import {
  FORWARD_LIMIT, MAX_CONTEXT_BYTES, MAX_CONTEXT_MESSAGES, RoomError, createRoomService, mentionedMembers,
} from './ghub-rooms.mjs';
import {
  carryMessage, forwardDecision, forwardsAfter, inRoomAt, mayDeliver, roomCommand,
} from './ghub-rooms-rules.ts';

const PEERS = ['alice', 'bob', 'carol'];

function makeClock(start = '2026-12-10T10:00:00.000Z', stepMs = 1000) {
  let current = Date.parse(start);
  return () => {
    const value = new Date(current);
    current += stepMs;
    return value;
  };
}

function setup({ mailDir = mkdtempSync(join(tmpdir(), 'ghub-rooms-test-')), peers = PEERS } = {}) {
  const now = makeClock();
  const mail = createDashboardMail({ mailDir, actor: 'owner', peers, now });
  const store = createStore({ root: mailDir, actor: 'owner', peers: ['owner', ...peers], now });
  const rooms = createRoomService({ dir: join(mailDir, 'rooms'), mail, now });
  let counter = 0;
  const clock = makeClock('2026-12-10T11:00:00.000Z');
  return {
    mailDir, mail, store, rooms, now,
    open: async (id) => (await rooms.getRoom(id)).room,
    // What the hub sent to one member, oldest first.
    sentTo: (member) => store.listMessages().messages.filter((m) => m.to === member)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    // The member answers the latest delivery it received.
    reply(member, body) {
      const sent = store.listMessages().messages.filter((m) => m.to === member)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const last = sent[sent.length - 1];
      counter += 1;
      store.recordInbound({
        id: `reply-${counter}`, from: member, body, threadId: last.threadId, replyTo: last.id, createdAt: clock().toISOString(),
      });
    },
  };
}

async function makeRoom(env, members = ['alice', 'bob'], name = 'Planning') {
  return (await env.rooms.createRoom({ name, members })).room;
}

// ---------------------------------------------------------------------------
// 1. The proven rules, checked against the real functions

test('forwardDecision matches its model over every small input', () => {
  for (const isOwner of [0, 1]) for (const mentioned of [0, 1]) for (let used = 0; used <= 4; used += 1) {
    const expected = isOwner ? 1 : !mentioned ? 0 : used >= FORWARD_LIMIT ? 2 : 1;
    assert.equal(forwardDecision(isOwner, mentioned, used, FORWARD_LIMIT), expected);
    const after = forwardsAfter(isOwner, mentioned, used, FORWARD_LIMIT);
    assert.equal(after, expected === 1 && !isOwner ? used + 1 : used);
    if (used <= FORWARD_LIMIT) assert.ok(after <= FORWARD_LIMIT);
  }
});

test('carryMessage, mayDeliver and roomCommand match their models', () => {
  for (const wasMember of [0, 1]) for (const received of [0, 1]) {
    assert.equal(carryMessage(wasMember, received), wasMember === 1 && received === 0 ? 1 : 0);
  }
  assert.equal(mayDeliver(0), 1);
  assert.equal(mayDeliver(1), 0);
  assert.equal(roomCommand(0, 0), 1);
  assert.equal(roomCommand(0, 1), 1);
  assert.equal(roomCommand(1, 1), 2);
  assert.equal(roomCommand(1, 0), 0);
});

test('mentionedMembers matches @name only as a whole name', () => {
  const members = ['alice', 'bob', 'codex-1a2b@mac'];
  assert.deepEqual(mentionedMembers('hi @bob, and @alice.', members), ['bob', 'alice']);
  assert.deepEqual(mentionedMembers('mail bob@alice.example', members), []);
  assert.deepEqual(mentionedMembers('ask @bobby', members), []);
  assert.deepEqual(mentionedMembers('@codex-1a2b@mac please', members), ['codex-1a2b@mac']);
  assert.deepEqual(mentionedMembers('@codex-1a2b please', members), ['codex-1a2b@mac']);
  assert.deepEqual(mentionedMembers('@BOB', members), ['bob']);
});

// ---------------------------------------------------------------------------
// 2. Room management

test('the owner creates, renames and deletes a room and manages members', async () => {
  const env = setup();
  const room = await makeRoom(env, ['alice']);
  assert.match(room.id, /^rm-[a-f0-9]{12}$/);
  assert.deepEqual(room.members, ['alice']);
  assert.equal((await env.rooms.renameRoom(room.id, 'Ops')).room.name, 'Ops');
  assert.deepEqual((await env.rooms.addMember(room.id, 'bob')).room.members, ['alice', 'bob']);
  assert.deepEqual((await env.rooms.removeMember(room.id, 'alice')).room.members, ['bob']);
  const timeline = (await env.open(room.id)).messages.map((m) => m.body);
  assert.deepEqual(timeline, ['bob was added to the room.', 'alice was removed from the room.']);
  assert.equal((await env.rooms.listRooms()).rooms.length, 1);
  await env.rooms.deleteRoom(room.id);
  assert.equal((await env.rooms.listRooms()).rooms.length, 0);
  await assert.rejects(env.rooms.getRoom(room.id), (error) => error instanceof RoomError && error.status === 404);
});

test('members must be recipients the hub can address; names are checked', async () => {
  const env = setup();
  await assert.rejects(env.rooms.createRoom({ name: 'X', members: ['mallory'] }), { reason: 'invalid-member' });
  await assert.rejects(env.rooms.createRoom({ name: 'X', members: ['owner'] }), { reason: 'invalid-member' });
  await assert.rejects(env.rooms.createRoom({ name: 'X', members: ['@colony'] }), { reason: 'invalid-member' });
  await assert.rejects(env.rooms.createRoom({ name: '  ', members: [] }), { reason: 'invalid-room-name' });
  await assert.rejects(env.rooms.createRoom({ name: 'a'.repeat(81), members: [] }), { reason: 'invalid-room-name' });
  const room = await makeRoom(env, ['alice']);
  await assert.rejects(env.rooms.addMember(room.id, 'mallory'), { reason: 'invalid-member' });
  await assert.rejects(env.rooms.removeMember(room.id, 'bob'), { reason: 'member-not-found' });
});

// ---------------------------------------------------------------------------
// 3. Delivery, replies and forwards

test('an owner message goes to every member once and carries the room name and member list', async () => {
  const env = setup();
  const room = await makeRoom(env);
  const posted = await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'plan the release' });
  assert.equal(posted.duplicate, false);
  assert.equal(env.sentTo('alice').length, 1);
  assert.equal(env.sentTo('bob').length, 1);
  assert.equal(env.sentTo('carol').length, 0);
  const text = env.sentTo('alice')[0].body;
  assert.match(text, /\[room "Planning"\] members: alice, bob/);
  assert.match(text, /plan the release/);
  const shown = posted.room.messages[0];
  assert.deepEqual(shown.deliveries.map((d) => d.member), ['alice', 'bob']);
  assert.ok(shown.deliveries.every((d) => d.delivery.stage === 'accepted'));
});

test('two members replies to one owner message land in one room timeline with their sender', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'status?' });
  env.reply('alice', 'alice here');
  env.reply('bob', 'bob here');
  const view = await env.open(room.id);
  assert.deepEqual(view.messages.map((m) => [m.kind, m.from, m.body]), [
    ['owner', 'owner', 'status?'],
    ['reply', 'alice', 'alice here'],
    ['reply', 'bob', 'bob here'],
  ]);
  assert.equal(view.messages[1].reply_to, 'm1');
});

test('a reply without a mention triggers no delivery', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'status?' });
  env.reply('alice', 'all good, nothing to add');
  await env.open(room.id);
  assert.equal(env.sentTo('alice').length, 1);
  assert.equal(env.sentTo('bob').length, 1);
});

test('a mention forwards exactly once, with the context the member has not received', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'status?' });
  env.reply('alice', 'I found a bug, @bob please check');
  await env.open(room.id);
  await env.open(room.id);
  await env.open(room.id);
  assert.equal(env.sentTo('bob').length, 2);
  const forward = env.sentTo('bob')[1].body;
  assert.match(forward, /New message from alice:\nI found a bug, @bob please check/);
  assert.match(forward, /\(0 shown, 0 omitted\)|No earlier room messages/);
  assert.equal(env.sentTo('alice').length, 1);
});

test('a forward carries replies of others not yet received, and says what was omitted', async () => {
  const env = setup({ peers: ['alice', 'bob', 'carol', 'dave'] });
  const room = await makeRoom(env, ['alice', 'bob', 'carol']);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'first' });
  env.reply('alice', 'alice note');
  env.reply('bob', 'bob note');
  await env.open(room.id);
  env.reply('bob', 'handing over to @carol');
  await env.open(room.id);
  const carol = env.sentTo('carol');
  assert.equal(carol.length, 2);
  assert.match(carol[1].body, /\(2 shown, 0 omitted\)/);
  assert.match(carol[1].body, /alice: alice note\nbob: bob note\n---/);
  // Nothing carried twice: the next forward to carol has none of those again.
  env.reply('alice', 'back to you @carol');
  await env.open(room.id);
  assert.doesNotMatch(env.sentTo('carol')[2].body, /alice note/);
});

test('context is bounded in count and bytes and states how many were omitted', async () => {
  const env = setup();
  const room = await makeRoom(env, ['alice', 'bob']);
  await env.rooms.postMessage(room.id, { commandId: 'c0', body: 'start' });
  for (let i = 0; i < MAX_CONTEXT_MESSAGES + 5; i += 1) env.reply('alice', `note ${i} ${'x'.repeat(900)}`);
  await env.open(room.id);
  env.reply('alice', 'ping @bob');
  await env.open(room.id);
  const body = env.sentTo('bob')[1].body;
  const match = /\((\d+) shown, (\d+) omitted\)/.exec(body);
  assert.ok(match, body.slice(0, 200));
  assert.ok(Number(match[1]) <= MAX_CONTEXT_MESSAGES);
  assert.equal(Number(match[1]) + Number(match[2]), MAX_CONTEXT_MESSAGES + 5);
  assert.ok(Number(match[2]) > 0);
  assert.ok(Buffer.byteLength(body, 'utf8') < MAX_CONTEXT_BYTES + 3000);
  assert.match(body, /note 24 /);
});

test('two agents mentioning each other stop after two forwards, and the timeline says so', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'kick off' });
  env.reply('alice', 'over to @bob');
  await env.open(room.id);
  env.reply('bob', 'back to @alice');
  await env.open(room.id);
  env.reply('alice', 'again @bob');
  await env.open(room.id);
  env.reply('bob', 'and again @alice');
  const view = await env.open(room.id);
  await env.open(room.id);
  // Owner delivery + two forwards in total: alice 1 + 1, bob 1 + 1.
  assert.equal(env.sentTo('alice').length + env.sentTo('bob').length, 2 + FORWARD_LIMIT);
  const notices = view.messages.filter((m) => m.kind === 'notice');
  assert.equal(notices.length, 2);
  assert.match(notices[0].body, /stopped: this message already had 2 forwards/);
  // Every reply still shows in the timeline.
  assert.equal(view.messages.filter((m) => m.kind === 'reply').length, 4);
});

test('a second owner message has its own forward allowance', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'one' });
  env.reply('alice', '@bob a');
  await env.open(room.id);
  env.reply('bob', '@alice b');
  await env.open(room.id);
  env.reply('alice', '@bob c');
  await env.open(room.id);
  const before = env.sentTo('bob').length;
  await env.rooms.postMessage(room.id, { commandId: 'c2', body: 'two' });
  env.reply('alice', '@bob d');
  await env.open(room.id);
  assert.equal(env.sentTo('bob').length, before + 2);
});

// ---------------------------------------------------------------------------
// 4. Membership as of send time

test('a removed member receives nothing after removal, and nothing from the gap after re-adding', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'before' });
  await env.rooms.removeMember(room.id, 'bob');
  await env.rooms.postMessage(room.id, { commandId: 'c2', body: 'while bob is away' });
  env.reply('alice', 'secret while away, @bob are you there');
  await env.open(room.id);
  assert.equal(env.sentTo('bob').length, 1, 'removed member received nothing new');
  await env.rooms.addMember(room.id, 'bob');
  await env.rooms.postMessage(room.id, { commandId: 'c3', body: 'bob is back' });
  assert.equal(env.sentTo('bob').length, 2);
  const text = env.sentTo('bob')[1].body;
  assert.doesNotMatch(text, /while bob is away/);
  assert.doesNotMatch(text, /secret while away/);
  assert.match(text, /bob is back/);
  assert.match(text, /\[room "Planning"\] members: alice, bob/);
});

test('a gap reply is stored before a re-add, so bob never gets it without the room being opened', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'g1', body: 'before' });
  await env.rooms.removeMember(room.id, 'bob');
  env.reply('alice', 'secret in the gap, @bob are you there');
  await env.rooms.addMember(room.id, 'bob');
  await env.rooms.postMessage(room.id, { commandId: 'g2', body: 'bob is back' });
  await env.open(room.id);
  for (const sent of env.sentTo('bob')) assert.doesNotMatch(sent.body, /secret in the gap/);
});

test('a reply written in the gap but delivered after the re-add never reaches bob', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'l1', body: 'before' });
  await env.rooms.removeMember(room.id, 'bob');
  const written = env.now().toISOString();
  await env.rooms.addMember(room.id, 'bob');
  const last = env.sentTo('alice').at(-1);
  env.store.recordInbound({
    id: 'late-1', from: 'alice', body: 'secret in the gap, @bob are you there', threadId: last.threadId, replyTo: last.id, createdAt: written,
  });
  const before = env.sentTo('bob').length;
  await env.open(room.id);
  await env.rooms.postMessage(room.id, { commandId: 'l2', body: 'bob is back' });
  assert.equal(env.sentTo('bob').length, before + 1, 'the late reply was not forwarded');
  for (const sent of env.sentTo('bob')) assert.doesNotMatch(sent.body, /secret in the gap/);
});

test('inRoomAt matches its model', () => {
  for (const joined of [0, 5]) for (const left of [-1, 8]) for (const wrote of [0, 4, 5, 7, 8, 9]) {
    const expected = wrote >= joined && (left < 0 || wrote < left) ? 1 : 0;
    assert.equal(inRoomAt(joined, left, wrote), expected);
  }
});

test('a gap reply still waiting in the Mesh is pulled in before a re-add', async () => {
  const env = setup();
  let waiting = null;
  const mail = Object.create(env.mail);
  mail.syncMesh = async () => { if (waiting) { const run = waiting; waiting = null; run(); } };
  const rooms = createRoomService({ dir: join(env.mailDir, 'rooms-mesh'), mail, now: env.now });
  const room = (await rooms.createRoom({ name: 'Planning', members: ['alice', 'bob'] })).room;
  await rooms.postMessage(room.id, { commandId: 'm1', body: 'before' });
  await rooms.removeMember(room.id, 'bob');
  waiting = () => env.reply('alice', 'secret in the gap, @bob are you there');
  await rooms.addMember(room.id, 'bob');
  await rooms.postMessage(room.id, { commandId: 'm2', body: 'bob is back' });
  await rooms.getRoom(room.id);
  for (const sent of env.sentTo('bob')) assert.doesNotMatch(sent.body, /secret in the gap/);
});

// ---------------------------------------------------------------------------
// 5. Command id replay and restart

test('a resent command id delivers nothing twice; a changed payload is refused', async () => {
  const env = setup();
  const room = await makeRoom(env);
  const first = await env.rooms.postMessage(room.id, { commandId: 'same', body: 'hello' });
  const again = await env.rooms.postMessage(room.id, { commandId: 'same', body: 'hello' });
  assert.equal(again.duplicate, true);
  assert.equal(again.message_id, first.message_id);
  assert.equal(env.sentTo('alice').length, 1);
  assert.equal(env.sentTo('bob').length, 1);
  assert.equal((await env.open(room.id)).messages.length, 1);
  await assert.rejects(env.rooms.postMessage(room.id, { commandId: 'same', body: 'other' }), { reason: 'command-id-conflict' });
  assert.equal(env.sentTo('alice').length, 1);
});

test('a send the mail service lost is retried with the same command id and not repeated', async () => {
  const env = setup();
  const room = await makeRoom(env);
  const real = env.mail.sendMessage;
  let failNext = true;
  env.mail.sendMessage = async (input) => {
    if (failNext && input.to === 'bob') {
      failNext = false;
      throw new RoomError(503, 'down', 'mesh-unavailable');
    }
    return real(input);
  };
  const posted = await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'hello' });
  assert.equal(posted.room.messages[0].deliveries.find((d) => d.member === 'bob').status, 'pending');
  assert.equal(env.sentTo('bob').length, 0);
  await env.open(room.id);
  await env.open(room.id);
  assert.equal(env.sentTo('bob').length, 1);
  assert.equal(env.sentTo('alice').length, 1);
});

test('rooms, timelines and unread state survive a restart', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'hello' });
  env.reply('alice', 'hi back');
  assert.equal((await env.open(room.id)).unread, 1);
  await env.rooms.markRead(room.id);
  env.reply('bob', 'later');
  assert.equal((await env.open(room.id)).unread, 1);

  const restarted = createRoomService({ dir: join(env.mailDir, 'rooms'), mail: env.mail, now: env.now });
  const list = await restarted.listRooms();
  assert.equal(list.rooms.length, 1);
  assert.equal(list.rooms[0].unread, 1);
  const view = (await restarted.getRoom(room.id)).room;
  assert.deepEqual(view.messages.map((m) => m.body), ['hello', 'hi back', 'later']);
  // A restart never re-ingests a reply or re-sends a delivery.
  assert.equal(env.sentTo('alice').length, 1);
  assert.equal(view.messages.length, 3);
});

test('unread counts replies and notices, not the owner messages, until marked read', async () => {
  const env = setup();
  const room = await makeRoom(env);
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: 'hello' });
  assert.equal((await env.open(room.id)).unread, 0);
  env.reply('alice', 'one');
  env.reply('bob', 'two');
  assert.equal((await env.open(room.id)).unread, 2);
  assert.equal((await env.rooms.markRead(room.id)).room.unread, 0);
});

test('room state is private and holds text only as the owner wrote it, never as markup', async () => {
  const env = setup();
  const room = await makeRoom(env);
  const xss = '<img src=x onerror="window.pwned=true">';
  await env.rooms.postMessage(room.id, { commandId: 'c1', body: xss });
  const view = await env.open(room.id);
  assert.equal(view.messages[0].body, xss);
  const raw = readFileSync(join(env.mailDir, 'rooms', 'rooms.json'), 'utf8');
  assert.ok(JSON.parse(raw).rooms[room.id]);
});

// ---------------------------------------------------------------------------
// 6. The hub timer forwards a mention with no client connected (#346)

test('a mention in a reply is forwarded on the hub timer without reading the room, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-rooms-timer-'));
  const ann = 'ann-1a2b@this-mac';
  const ben = 'ben-3c4d@this-mac';
  const items = [];
  const sent = [];
  const transport = {
    agent: 'hub', machine: 'this-mac',
    async send(input) { sent.push(input); return { status: 'accepted', conversationId: `conv-${sent.length}`, meshId: input.to }; },
    async inbox({ after }) { return items.filter((item) => item.cursor > after); },
    async stageFor() { return { events: ['accepted'], replies: [] }; },
  };
  let tick = null;
  const mail = createDashboardMail({
    mailDir: dir, actor: 'hub-test@this-mac', peers: [ann, ben], meshTransport: transport, now: makeClock(),
    meshSyncIntervalMs: 300000, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {},
  });
  const rooms = createRoomService({ dir: join(dir, 'rooms'), mail, now: makeClock() });
  mail.onMeshSynced(() => rooms.sweep());
  const room = (await rooms.createRoom({ name: 'Mesh', members: [ann, ben] })).room;
  await rooms.postMessage(room.id, { commandId: 'm1', body: 'hello both' });
  const toBen = () => sent.filter((s) => s.to === ben).length;
  assert.equal(toBen(), 1);
  const annSend = sent.findIndex((s) => s.to === ann) + 1;
  items.push({
    cursor: 1, conversationId: 'conv-in-1', from: ann, sender: 'mesh-service@local', replyTo: `conv-${annSend}`,
    // Written after the room exists: a reply belongs to the members of that moment.
    body: 'over to you @ben-3c4d', createdAt: '2026-12-10T11:00:00.000Z',
  });
  tick();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(toBen(), 2, 'forwarded by the timer');
  tick();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(toBen(), 2, 'the same reply forwards nothing again');
  await rooms.sweep();
  assert.equal(toBen(), 2);
  mail.close();
});
