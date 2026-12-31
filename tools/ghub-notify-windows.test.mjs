// Windows desktop notifications (#353).
// Run: node --test tools/ghub-notify-windows.test.mjs
// The notification decision is proven in tools/ghub-notify-rules.ts (shared
// with the Android client). These tests drive the desktop notifier that maps
// hub answers onto it: one notification per new message, none for the owner's
// own messages, none repeated after a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { createDesktopHost, hubStatePath, notifyStatePath } from './ghub-desktop.mjs';
import {
  createNotifier, createNotifyStore, latestFromRooms, latestFromThreads, planPoll,
} from './ghub-notify-poll.mjs';
import {
  createWindowsPoster, openLink, parseOpenLink, toastCommand, toastXml,
} from './ghub-notify-windows.mjs';

const HUB = 'http://127.0.0.1:47820';
const root = new URL('../', import.meta.url);

const dir = () => mkdtempSync(join(tmpdir(), 'ghub-notify-win-'));

function message(id, at, from, body = 'hello') {
  return { id, created_at: at, from, to: from === 'owner' ? 'codex' : 'owner', body };
}
function thread(threadId, peer, latest) {
  return { thread_id: threadId, peer, latest_message: latest };
}
function room(id, name, latest) {
  return {
    id, name, members: ['codex'], unread: 0,
    latest_at: latest ? latest.at : '2026-12-01T00:00:00.000Z',
    latest_id: latest ? latest.id : null,
    latest_kind: latest ? latest.kind : null,
    latest_body: latest ? latest.body : null,
  };
}

// A fake hub the notifier polls through `fetchJson`.
function makeHub() {
  const hub = { threads: [], rooms: [], status: 200, roomStatus: 200 };
  hub.fetchJson = async (path) => {
    if (hub.status === 'down') throw new Error('unreachable');
    if (path === '/api/mail/threads') return { status: hub.status, body: { threads: hub.threads } };
    if (path === '/api/mail/rooms') return { status: hub.roomStatus, body: { rooms: hub.rooms } };
    return { status: 404, body: null };
  };
  return hub;
}

function makeNotifier({ hub, file, posted, paired = () => true, hubUrl = HUB, fail = false }) {
  return createNotifier({
    store: createNotifyStore(file),
    fetchJson: hub.fetchJson,
    paired,
    hubUrl: () => hubUrl,
    post: async (notification) => { posted.push(notification); return !fail; },
  });
}

test('WINNOTIFY-1: the first poll is silent, then each new incoming message notifies once', async () => {
  const hub = makeHub();
  const posted = [];
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex', 'old history'))];
  const notifier = makeNotifier({ hub, file: join(dir(), 'notify.json'), posted });
  notifier.change({ enabled: true });
  await notifier.poll();
  assert.equal(posted.length, 0, 'old history does not notify when the setting is first turned on');

  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:05:00.000Z', 'codex', 'new one'))];
  await notifier.poll();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].target.id, 't1');
  assert.equal(posted[0].target.kind, 'thread');

  await notifier.poll();
  await notifier.poll();
  assert.equal(posted.length, 1, 'the same message never notifies twice');
});

test('WINNOTIFY-2: the owner\'s own messages never notify, in a thread or a room', async () => {
  const hub = makeHub();
  const posted = [];
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex'))];
  hub.rooms = [room('r1', 'Plan', { id: 'x1', kind: 'member', at: '2026-12-01T10:00:00.000Z', body: 'first' })];
  const notifier = makeNotifier({ hub, file: join(dir(), 'notify.json'), posted });
  notifier.change({ enabled: true });
  await notifier.poll();

  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:10:00.000Z', 'owner', 'my own words'))];
  hub.rooms = [room('r1', 'Plan', { id: 'x2', kind: 'owner', at: '2026-12-01T10:11:00.000Z', body: 'me again' })];
  await notifier.poll();
  assert.equal(posted.length, 0);

  // A later reply from someone else still notifies: the owner's message did not hide it.
  hub.rooms = [room('r1', 'Plan', { id: 'x3', kind: 'member', at: '2026-12-01T10:12:00.000Z', body: 'reply' })];
  await notifier.poll();
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].target, { kind: 'room', id: 'r1' });
});

test('WINNOTIFY-3: after a restart, messages already seen do not notify again', async () => {
  const hub = makeHub();
  const file = join(dir(), 'notify.json');
  const before = [];
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex'))];
  const first = makeNotifier({ hub, file, posted: before });
  first.change({ enabled: true });
  await first.poll();
  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:05:00.000Z', 'codex'))];
  await first.poll();
  assert.equal(before.length, 1);

  // A new process with the same state file and the same hub answer.
  const after = [];
  const second = makeNotifier({ hub, file, posted: after });
  await second.poll();
  assert.equal(after.length, 0, 'the saved cursor survives the restart');

  // A message that arrived while the app was not running notifies once.
  hub.threads = [thread('t1', 'codex', message('m3', '2026-12-01T10:20:00.000Z', 'codex'))];
  await second.poll();
  await second.poll();
  assert.equal(after.length, 1);
});

test('WINNOTIFY-4: the cursor is saved before anything is posted, even when posting fails', async () => {
  const hub = makeHub();
  const file = join(dir(), 'notify.json');
  const posted = [];
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex'))];
  let seenInStore = null;
  const notifier = createNotifier({
    store: createNotifyStore(file),
    fetchJson: hub.fetchJson,
    paired: () => true,
    hubUrl: () => HUB,
    post: async (notification) => {
      seenInStore = JSON.parse(readFileSync(file, 'utf8')).cursors[HUB];
      posted.push(notification);
      return false;
    },
  });
  notifier.change({ enabled: true });
  await notifier.poll();
  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:05:00.000Z', 'codex'))];
  await notifier.poll();
  assert.deepEqual(seenInStore, { at: '2026-12-01T10:05:00.000Z', id: 'm2' });
  assert.equal(notifier.view().state, 'blocked');
  await notifier.poll();
  assert.equal(posted.length, 1, 'a failed toast is not retried into a repeat');
});

test('WINNOTIFY-5: muted, switched-off, unpaired and revoked devices stay silent', async () => {
  const hub = makeHub();
  const posted = [];
  const file = join(dir(), 'notify.json');
  let paired = true;
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex'))];
  const notifier = makeNotifier({ hub, file, posted, paired: () => paired });
  assert.equal(notifier.view().state, 'off');
  notifier.change({ enabled: true });
  await notifier.poll();

  notifier.change({ mute: { thread_id: 't1', muted: true } });
  assert.deepEqual(notifier.view().muted, ['t1']);
  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:05:00.000Z', 'codex'))];
  await notifier.poll();
  assert.equal(posted.length, 0, 'a muted conversation is silent');
  notifier.change({ mute: { thread_id: 't1', muted: false } });
  await notifier.poll();
  assert.equal(posted.length, 0, 'unmuting does not replay what was muted');

  paired = false;
  hub.threads = [thread('t1', 'codex', message('m3', '2026-12-01T10:06:00.000Z', 'codex'))];
  await notifier.poll();
  assert.equal(notifier.view().state, 'not-paired');
  assert.equal(posted.length, 0);

  paired = true;
  hub.status = 401;
  await notifier.poll();
  assert.equal(notifier.view().state, 'revoked');
  assert.equal(posted.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).cursors, {}, 'a revoked device drops its cursor');

  hub.status = 200;
  notifier.change({ enabled: false });
  await notifier.poll();
  assert.equal(notifier.view().state, 'off');
  assert.equal(posted.length, 0);
});

test('WINNOTIFY-6: a backlog is one summary, and text stays hidden unless the owner allows it', async () => {
  const hub = makeHub();
  const posted = [];
  const notifier = makeNotifier({ hub, file: join(dir(), 'notify.json'), posted });
  notifier.change({ enabled: true });
  await notifier.poll();
  hub.threads = [
    thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex', 'secret one')),
    thread('t2', 'claude', message('m2', '2026-12-01T10:01:00.000Z', 'claude', 'secret two')),
  ];
  hub.rooms = [room('r1', 'Plan', { id: 'x1', kind: 'member', at: '2026-12-01T10:02:00.000Z', body: 'secret three' })];
  await notifier.poll();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].target, null);
  assert.equal(JSON.stringify(posted[0]).includes('secret'), false);

  notifier.change({ show_text: true });
  hub.threads = [thread('t1', 'codex', message('m9', '2026-12-01T10:30:00.000Z', 'codex', 'shown text'))];
  await notifier.poll();
  assert.equal(posted.at(-1).title, 'codex');
  assert.equal(posted.at(-1).text, 'shown text');
});

test('WINNOTIFY-7: planPoll works on the shared proven rules and never moves the cursor back', () => {
  const latest = [
    { key: 'thread:a', kind: 'thread', target: 'a', title: 'a', at: '2026-12-01T10:00:00.000Z', id: 'm1', incoming: true, body: '' },
  ];
  const cursor = { at: '2026-12-01T11:00:00.000Z', id: 'm5' };
  const plan = planPoll({ cursor, latest, muted: new Set(), enabled: true, paired: true });
  assert.deepEqual(plan.notify, []);
  assert.deepEqual(plan.cursor, cursor);
  const empty = planPoll({ cursor: null, latest: [], muted: new Set(), enabled: true, paired: true });
  assert.deepEqual(empty.cursor, { at: '', id: '' }, 'an empty hub starts at a baseline before every real message');
  assert.deepEqual(planPoll({ cursor, latest, muted: new Set(), enabled: false, paired: true }).cursor, cursor);
  assert.deepEqual(latestFromThreads({ threads: [{ thread_id: 't', peer: 'p', latest_message: { id: '', created_at: 'x' } }] }), []);
  assert.deepEqual(latestFromRooms({ rooms: [room('r', 'n', null)] }), [], 'a room without a message announces nothing');
});

test('WINNOTIFY-8: toast text cannot break out of the toast, and nothing runs through a shell', async () => {
  const xml = toastXml({ title: '<b>"x"</b>', text: 'a & b \u0007', target: { kind: 'thread', id: 'id with space&x=1' } });
  assert.equal(xml.includes('<b>'), false);
  assert.match(xml, /&lt;b&gt;&quot;x&quot;&lt;\/b&gt;/);
  assert.match(xml, /a &amp; b /);
  assert.match(xml, /launch="garden-hub:\/\/open\?thread=id%20with%20space%26x%3D1"/);

  const command = toastCommand({ title: 'Garden Hub', text: '$(calc) `x` "; whoami', target: null });
  assert.equal(command.file, 'powershell.exe');
  assert.equal(command.args.some((arg) => arg.includes('whoami')), false, 'text is passed on stdin, not on the command line');
  const payload = JSON.parse(Buffer.from(command.input, 'base64').toString('utf8'));
  assert.equal(payload.appId, 'GardenHub.Desktop');
  assert.match(payload.xml, /whoami/);

  const calls = [];
  const poster = createWindowsPoster({
    platform: 'win32',
    execFileImpl: (file, args, options, done) => {
      calls.push({ file, shell: options.shell });
      setImmediate(() => done(null));
      return { stdin: { on() {}, end() {} } };
    },
  });
  assert.equal(await poster({ title: 't', text: 'x', target: null }), true);
  assert.deepEqual(calls, [{ file: 'powershell.exe', shell: undefined }]);
  assert.equal(await createWindowsPoster({ platform: 'linux' })({ title: 't', text: 'x', target: null }), false);
});

test('WINNOTIFY-9: a clicked link names one conversation, and nothing else opens', () => {
  assert.equal(openLink({ kind: 'room', id: 'r 1' }), 'garden-hub://open?room=r%201');
  assert.equal(openLink(null), 'garden-hub://open');
  assert.deepEqual(parseOpenLink('garden-hub://open?thread=t%2F1'), { kind: 'thread', id: 't/1' });
  assert.deepEqual(parseOpenLink('garden-hub://open?room=r1'), { kind: 'room', id: 'r1' });
  assert.deepEqual(parseOpenLink('garden-hub://open'), { kind: null, id: null });
  assert.deepEqual(parseOpenLink('garden-hub://open?thread=a&room=b'), { kind: null, id: null });
  assert.equal(parseOpenLink('https://evil.example/open?thread=a'), null);
  assert.equal(parseOpenLink('garden-hub://other?thread=a'), null);
  assert.equal(parseOpenLink('not a link'), null);
});

function send(socketPath, path, { method = 'GET', body } = {}) {
  return new Promise((resolveReply, reject) => {
    const req = request({
      socketPath,
      path,
      method,
      headers: { host: '127.0.0.1:47830', 'x-ghub-client': '1', ...(method === 'POST' ? { origin: 'http://127.0.0.1:47830' } : {}) },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolveReply({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('WINNOTIFY-10: the desktop host answers the notification routes, and hands a clicked conversation to the page once', async () => {
  const hub = makeHub();
  const posted = [];
  const socketPath = join(dir(), 's');
  const store = { platform: 'test', load: () => null, save() {}, clear() {} };
  const host = createDesktopHost({
    hubUrl: HUB,
    socketPath,
    store,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    notifier: () => makeNotifier({ hub, file: join(dir(), 'notify.json'), posted }),
  });
  await host.listen();
  host.server.removeAllListeners('error');
  try {
    const initial = JSON.parse((await send(socketPath, '/api/client/notify')).body);
    assert.deepEqual(initial, { source: 'available', enabled: false, show_text: false, muted: [], state: 'off' });
    const changed = JSON.parse((await send(socketPath, '/api/client/notify', { method: 'POST', body: JSON.stringify({ show_text: true }) })).body);
    assert.equal(changed.show_text, true);
    assert.equal((await send(socketPath, '/api/client/notify', { method: 'POST', body: '[]' })).status, 400);

    assert.deepEqual(JSON.parse((await send(socketPath, '/api/client/pending-thread')).body), { thread_id: null, room_id: null });
    await send(socketPath, '/api/client/pending-thread', { method: 'POST', body: JSON.stringify({ kind: 'room', id: 'r1' }) });
    assert.deepEqual(JSON.parse((await send(socketPath, '/api/client/pending-thread')).body), { thread_id: null, room_id: 'r1' });
    assert.deepEqual(JSON.parse((await send(socketPath, '/api/client/pending-thread')).body), { thread_id: null, room_id: null }, 'handed over once');
    await send(socketPath, '/api/client/pending-thread', { method: 'POST', body: JSON.stringify({ kind: 'file', id: '/etc/passwd' }) });
    assert.deepEqual(JSON.parse((await send(socketPath, '/api/client/pending-thread')).body), { thread_id: null, room_id: null });
  } finally {
    await host.close();
  }

  // Without a notifier (another system) the routes stay absent and the page hides the panel.
  const bare = createDesktopHost({ hubUrl: HUB, socketPath: join(dir(), 's2'), store, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
  await bare.listen();
  bare.server.removeAllListeners('error');
  try {
    assert.equal((await send(bare.server.address(), '/api/client/notify')).status, 404);
  } finally {
    await bare.close();
  }
});

test('WINNOTIFY-11: the state files sit in the user profile and hold no token', () => {
  const win = { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\o\\AppData\\Local' }, home: 'C:\\Users\\o' };
  assert.match(notifyStatePath(win), /garden-hub[\\/]notify\.json$/);
  assert.equal(dirname(hubStatePath(win)), dirname(notifyStatePath(win)));
  const file = join(dir(), 'notify.json');
  const store = createNotifyStore(file);
  store.save({ enabled: true, show_text: false, muted: ['thread:a'], cursors: { [HUB]: { at: 'a', id: 'b' } } });
  assert.deepEqual(store.load().muted, ['thread:a']);
  assert.equal(/token/i.test(readFileSync(file, 'utf8')), false);
  assert.deepEqual(createNotifyStore(join(dir(), 'missing.json')).load(), { enabled: false, show_text: false, muted: [], cursors: {} });
});

test('WINNOTIFY-12: the installer copies every file the app imports, registers the link, and writes only to the user profile', () => {
  const installer = readFileSync(new URL('scripts/install-windows.ps1', root), 'utf8');
  const listed = (name) => {
    const block = installer.slice(installer.indexOf(`$${name} = @(`));
    return [...block.slice(0, block.indexOf(')')).matchAll(/'([^']+)'/g)].map((match) => match[1]);
  };
  const tools = listed('tools');
  const pages = listed('pages');
  // Every relative import of a shipped file is shipped too.
  for (const file of tools) {
    const source = readFileSync(new URL(`tools/${file}`, root), 'utf8');
    for (const match of source.matchAll(/from '\.\/([^']+)'/g)) {
      assert.ok(tools.includes(match[1]), `${file} imports ${match[1]}, which the installer does not copy`);
    }
  }
  for (const file of [...tools.map((name) => `tools/${name}`), ...pages.map((name) => `clients/shared/${name}`)]) {
    assert.ok(existsSync(resolve(new URL(file, root).pathname)), `${file} exists`);
  }
  assert.ok(tools.includes('ghub-desktop.mjs'));
  assert.ok(pages.includes('index.html'));
  assert.match(installer, /HKCU:\\Software\\Classes\\garden-hub/);
  assert.match(installer, /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run/);
  assert.match(installer, /AppUserModelId/);
  assert.equal(/HKLM|Program Files|RunAs/i.test(installer), false, 'no machine-wide write and no elevation');
  assert.equal(/Invoke-WebRequest|iwr |curl|Start-BitsTransfer/i.test(installer), false, 'the installer downloads nothing');
  assert.equal(/token/i.test(installer.replace(/The device token is never written here/, '')), false);
  const toast = readFileSync(new URL('tools/ghub-notify-windows.mjs', root), 'utf8');
  assert.match(toast, /APP_ID = 'GardenHub\.Desktop'/);
  assert.match(installer, /\$appId = 'GardenHub\.Desktop'/);
});

test('WINNOTIFY-13: no third-party push service, and the page opens a clicked room', () => {
  for (const file of ['ghub-notify-poll.mjs', 'ghub-notify-windows.mjs', 'ghub-desktop.mjs']) {
    const source = readFileSync(new URL(`tools/${file}`, root), 'utf8');
    assert.equal(/firebase|fcm|onesignal|pushy|wns\.|notify\.windows\.com|unifiedpush/i.test(source), false, file);
  }
  const page = readFileSync(new URL('clients/shared/client.js', root), 'utf8');
  assert.match(page, /result\.body\.room_id/);
  assert.equal(page, readFileSync(new URL('android/app/src/main/assets/client.js', root), 'utf8'));
});

test('WINNOTIFY-14: a setting changed while a poll waits on the hub is kept, and the poll obeys it', async () => {
  const hub = makeHub();
  const posted = [];
  const file = join(dir(), 'notify.json');
  hub.threads = [thread('t1', 'codex', message('m1', '2026-12-01T10:00:00.000Z', 'codex'))];
  const notifier = makeNotifier({ hub, file, posted });
  notifier.change({ enabled: true, show_text: true });
  await notifier.poll();

  hub.threads = [thread('t1', 'codex', message('m2', '2026-12-01T10:05:00.000Z', 'codex', 'secret'))];
  const inner = hub.fetchJson;
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  hub.fetchJson = async (path) => { await gate; return inner(path); };
  const pending = notifier.poll();
  notifier.change({ show_text: false });
  notifier.change({ mute: { thread_id: 't1', muted: true } });
  release();
  await pending;
  const saved = createNotifyStore(file).load();
  assert.equal(saved.show_text, false);
  assert.deepEqual(saved.muted, ['thread:t1']);
  assert.equal(posted.length, 0, 'the muted conversation stays silent');

  hub.fetchJson = async (path) => { await gate; return inner(path); };
  const second = notifier.poll();
  notifier.change({ enabled: false });
  await second;
  assert.equal(createNotifyStore(file).load().enabled, false, 'turning it off mid-poll is not undone');
  assert.equal(posted.length, 0);
});

test('WINNOTIFY-15: the link handler ignores a hub or port that rides along with a link', () => {
  const text = readFileSync(new URL('tools/ghub-desktop.mjs', root), 'utf8');
  assert.match(text, /args\.open === null && process\.argv\.includes\('--hub'\)/);
  assert.match(text, /if \(out\.open !== null\)/);
});
