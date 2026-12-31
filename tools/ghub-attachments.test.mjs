// Chat attachments (#336): the proven rules, the store, the hub routes and the
// agent tool. Run: node --test tools/ghub-attachments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAttachmentStore, sniffType, sanitizeName, AttachmentError } from './ghub-attachments.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import { createMcpServer } from './ghub-mcp-server.mjs';
import { createStore } from './ghub-mcp-store.mjs';
import {
  attachmentAdmit, attachmentBindable, attachmentExpired, evictFirst, quotaToFree,
} from './ghub-attachment-rules.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<html><script>window.attachmentXss = true</script><body>hi</body></html>');
const TOKEN = 'test-attachment-owner-token-xyz';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'ghub-attach-test-'));
}

function clock(startIso = '2026-12-10T10:00:00.000Z') {
  let ms = Date.parse(startIso);
  const now = () => new Date(ms);
  now.advance = (seconds) => { ms += seconds * 1000; };
  return now;
}

function code(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AttachmentError, `unexpected error: ${error}`);
    return `${error.status}:${error.reason}`;
  }
  return 'no-error';
}

// ---------------------------------------------------------------------------
// 1. The proven rules, driven through the real functions
// ---------------------------------------------------------------------------

test('attachmentAdmit refuses an oversized, fifth or disallowed file', () => {
  assert.equal(attachmentAdmit(100, 1000, 0, 4, 1), 1);
  assert.equal(attachmentAdmit(1001, 1000, 0, 4, 1), 0, 'oversized');
  assert.equal(attachmentAdmit(100, 1000, 4, 4, 1), 0, 'fifth');
  assert.equal(attachmentAdmit(100, 1000, 0, 4, 0), 0, 'type');
  assert.equal(attachmentAdmit(0, 1000, 0, 4, 1), 0, 'empty');
  for (const size of [0, 1, 999, 1000, 1001]) {
    for (const count of [0, 3, 4, 5]) {
      for (const typeOk of [0, 1]) {
        const result = attachmentAdmit(size, 1000, count, 4, typeOk);
        if (result === 1) assert.ok(size >= 1 && size <= 1000 && count < 4 && typeOk >= 1);
        else assert.ok(size < 1 || size > 1000 || count >= 4 || typeOk < 1);
      }
    }
  }
});

test('quotaToFree, evictFirst, attachmentExpired and attachmentBindable', () => {
  assert.equal(quotaToFree(90, 10, 100), 0);
  assert.equal(quotaToFree(95, 10, 100), 5);
  assert.equal(evictFirst(1, 2), 0, 'the older file goes first');
  assert.equal(evictFirst(2, 1), 1);
  assert.equal(attachmentExpired(3599, 0, 2592000, 3600), 0);
  assert.equal(attachmentExpired(3600, 0, 2592000, 3600), 1, 'unattached lives one hour');
  assert.equal(attachmentExpired(3600, 1, 2592000, 3600), 0, 'a bound file lives the retention');
  assert.equal(attachmentExpired(2592000, 1, 2592000, 3600), 1);
  assert.equal(attachmentBindable(0), 1);
  assert.equal(attachmentBindable(1), 0, 'an id binds once');
  assert.equal(attachmentBindable(2), 0);
});

// ---------------------------------------------------------------------------
// 2. The store
// ---------------------------------------------------------------------------

test('the type comes from the bytes, not the name', () => {
  assert.equal(sniffType(PNG), 'image/png');
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(sniffType(Buffer.from('GIF89a....')), 'image/gif');
  assert.equal(sniffType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'image/webp');
  assert.equal(sniffType(PDF), 'application/pdf');
  assert.equal(sniffType(Buffer.from('plain words\n')), 'text/plain');
  assert.equal(sniffType(HTML), 'text/plain', 'HTML is text, served as text');
  assert.equal(sniffType(SVG), null, 'SVG is refused');
  assert.equal(sniffType(Buffer.from('<?xml version="1.0"?><svg/>')), null);
  assert.equal(sniffType(Buffer.from([0x00, 0x01, 0x02, 0x03])), null, 'binary');
  assert.equal(sniffType(Buffer.from([0xc3, 0x28])), null, 'invalid UTF-8');
});

test('an SVG, a disallowed file and an oversized file are refused whatever the name', () => {
  const dir = tempDir();
  try {
    const store = createAttachmentStore({ dir, limits: { maxFileBytes: 64 } });
    assert.equal(code(() => store.add({ bytes: SVG, name: 'logo.png' })), '413:attachment-too-large');
    const big = createAttachmentStore({ dir });
    assert.equal(code(() => big.add({ bytes: SVG, name: 'logo.png' })), '415:attachment-type-not-allowed');
    assert.equal(code(() => big.add({ bytes: Buffer.from([0, 1, 2, 3]), name: 'a.txt' })), '415:attachment-type-not-allowed');
    assert.equal(code(() => big.add({ bytes: Buffer.alloc(0), name: 'a.txt' })), '400:attachment-empty');
    // A PNG named .svg is a PNG.
    assert.equal(big.add({ bytes: PNG, name: 'x.svg' }).type, 'image/png');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a path in a file name has no effect', () => {
  const dir = tempDir();
  try {
    const store = createAttachmentStore({ dir });
    const stored = store.add({ bytes: PNG, name: '../../etc/passwd' });
    assert.equal(stored.name, 'passwd');
    assert.match(stored.id, /^[a-f0-9]{32}$/);
    const path = store.localPath(stored.id);
    assert.equal(path, join(dir, 'files', stored.id));
    assert.equal(statSync(path).mode & 0o077, 0, 'readable by the hub user only');
    assert.equal(sanitizeName('C:\\temp\\a.png'), 'a.png');
    assert.equal(sanitizeName('..'), 'file');
    assert.equal(sanitizeName('a\u0000b.png'), 'ab.png');
    assert.equal(existsSync(join(dir, '..', 'passwd')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fifth file is refused and an id binds to one message only', () => {
  const dir = tempDir();
  try {
    const store = createAttachmentStore({ dir });
    const ids = Array.from({ length: 5 }, () => store.add({ bytes: PNG, name: 'a.png' }).id);
    assert.equal(code(() => store.claim(ids, 'cmd-1')), '400:too-many-attachments');
    assert.equal(store.claim(ids.slice(0, 4), 'cmd-1').length, 4);
    store.finalize(ids.slice(0, 4), 'cmd-1', 'msg-1');
    assert.equal(code(() => store.claim([ids[0]], 'cmd-2')), '409:attachment-already-bound');
    assert.equal(store.claim([ids[0]], 'cmd-1').length, 1, 'the same command may repeat');
    assert.equal(store.forMessage('msg-1').length, 4);
    assert.equal(store.forMessage('msg-2').length, 0);
    // A failed send frees the claim.
    store.claim([ids[4]], 'cmd-3');
    store.release([ids[4]], 'cmd-3');
    assert.equal(store.claim([ids[4]], 'cmd-4').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a full quota removes the oldest file first and the message shows it expired', () => {
  const dir = tempDir();
  try {
    const now = clock();
    const store = createAttachmentStore({ dir, now, limits: { quotaBytes: PNG.length * 3 } });
    const first = store.add({ bytes: PNG, name: '1.png' });
    now.advance(1);
    const second = store.add({ bytes: PNG, name: '2.png' });
    now.advance(1);
    const third = store.add({ bytes: PNG, name: '3.png' });
    store.claim([first.id], 'cmd-1');
    store.finalize([first.id], 'cmd-1', 'msg-1');
    now.advance(1);
    const fourth = store.add({ bytes: PNG, name: '4.png' });
    assert.equal(code(() => store.read(first.id)), '410:attachment-expired', 'the oldest went first');
    assert.equal(store.read(second.id).meta.name, '2.png');
    assert.equal(store.read(third.id).meta.name, '3.png');
    assert.equal(store.read(fourth.id).meta.name, '4.png');
    assert.deepEqual(store.forMessage('msg-1').map((file) => file.expired), [true]);
    now.advance(1);
    store.add({ bytes: PNG, name: '5.png' });
    assert.equal(code(() => store.read(second.id)), '410:attachment-expired');
    assert.equal(store.read(third.id).meta.name, '3.png');
    assert.equal(existsSync(join(dir, 'files', first.id)), false, 'the bytes are gone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unattached file lives one hour and an attached one lives the retention', () => {
  const dir = tempDir();
  try {
    const now = clock();
    const store = createAttachmentStore({ dir, now, limits: { retentionDays: 30 } });
    const loose = store.add({ bytes: PNG, name: 'loose.png' });
    const held = store.add({ bytes: PNG, name: 'held.png' });
    store.claim([held.id], 'cmd-1');
    store.finalize([held.id], 'cmd-1', 'msg-1');
    now.advance(3599);
    assert.equal(store.read(loose.id).meta.name, 'loose.png');
    now.advance(1);
    assert.equal(code(() => store.read(loose.id)), '410:attachment-expired');
    assert.equal(store.read(held.id).meta.name, 'held.png');
    now.advance(30 * 86400 - 3600);
    assert.equal(code(() => store.read(held.id)), '410:attachment-expired');
    assert.deepEqual(store.forMessage('msg-1').map((file) => file.expired), [true]);
    assert.equal(code(() => store.read('0'.repeat(32))), '404:attachment-not-found');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. The hub routes
// ---------------------------------------------------------------------------

async function startHub(extra = {}) {
  const dir = tempDir();
  const server = createDashboardServer({
    eventsDir: dir, sessionToken: TOKEN, mailDir: dir, mailActor: 'owner', mailPeers: ['codex', 'claude'],
    ...extra,
  });
  const socketPath = join(tempDir(), 's');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  return { dir, socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function call(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { host: '127.0.0.1:47820', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const OWNER = { authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1:47820' };
const text = (res) => res.raw.toString('utf8');
const json = (res) => JSON.parse(text(res));

function upload(hub, bytes, name, headers = OWNER) {
  return call(hub.socketPath, `/api/mail/attachments?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: bytes,
  });
}

function send(hub, payload) {
  return call(hub.socketPath, '/api/mail/messages', {
    method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
}

test('upload, fetch headers, and the refusals', async () => {
  const hub = await startHub({ attachments: { maxFileBytes: 4096 } });
  try {
    const png = await upload(hub, PNG, 'shot.png');
    assert.equal(png.status, 201);
    const meta = json(png).attachment;
    assert.deepEqual(Object.keys(meta).sort(), ['id', 'name', 'size', 'type']);
    assert.equal(meta.type, 'image/png');

    const fetched = await call(hub.socketPath, `/api/mail/attachments/${meta.id}`, { headers: OWNER });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.raw, PNG);
    assert.equal(fetched.headers['content-type'], 'image/png');
    assert.match(fetched.headers['content-disposition'], /^inline/);
    assert.equal(fetched.headers['x-content-type-options'], 'nosniff');
    assert.match(fetched.headers['content-security-policy'], /default-src 'none'/);
    assert.doesNotMatch(fetched.headers['content-security-policy'], /script-src 'self'/);

    // HTML sent as text is served as plain text and downloaded.
    const html = await upload(hub, HTML, 'page.html');
    assert.equal(html.status, 201);
    const htmlFetch = await call(hub.socketPath, `/api/mail/attachments/${json(html).attachment.id}`, { headers: OWNER });
    assert.match(htmlFetch.headers['content-type'], /^text\/plain/);
    assert.match(htmlFetch.headers['content-disposition'], /^attachment/);
    assert.equal(htmlFetch.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(htmlFetch.raw, HTML);

    const pdf = await upload(hub, PDF, 'doc.pdf');
    const pdfFetch = await call(hub.socketPath, `/api/mail/attachments/${json(pdf).attachment.id}`, { headers: OWNER });
    assert.equal(pdfFetch.headers['content-type'], 'application/pdf');
    assert.match(pdfFetch.headers['content-disposition'], /^attachment/);

    const svg = await upload(hub, SVG, 'logo.png');
    assert.equal(svg.status, 415);
    assert.equal(json(svg).reason, 'attachment-type-not-allowed');

    const big = await upload(hub, Buffer.concat([PNG, Buffer.alloc(5000)]), 'big.png');
    assert.equal(big.status, 413);
    assert.equal(json(big).reason, 'attachment-too-large');

    const missing = await call(hub.socketPath, `/api/mail/attachments/${'a'.repeat(32)}`, { headers: OWNER });
    assert.equal(missing.status, 404);
  } finally {
    await hub.close();
    rmSync(hub.dir, { recursive: true, force: true });
  }
});

test('a request without chat access is refused', async () => {
  const hub = await startHub({ chatNoTokenWeb: false });
  try {
    const noCredential = await upload(hub, PNG, 'a.png', { origin: 'http://127.0.0.1:47820' });
    assert.equal(noCredential.status, 401);
    const wrong = await upload(hub, PNG, 'a.png', { authorization: 'Bearer wrong', origin: 'http://127.0.0.1:47820' });
    assert.equal(wrong.status, 401);
    const fetched = await call(hub.socketPath, `/api/mail/attachments/${'a'.repeat(32)}`);
    assert.equal(fetched.status, 401);
    const crossSite = await upload(hub, PNG, 'a.png', { authorization: `Bearer ${TOKEN}` });
    assert.equal(crossSite.status, 403, 'a web upload needs the exact Origin');
  } finally {
    await hub.close();
    rmSync(hub.dir, { recursive: true, force: true });
  }
});

test('a message carries the attachment, the recipient gets the local path, and an id binds once', async () => {
  const hub = await startHub();
  try {
    const stored = json(await upload(hub, PNG, 'shot.png')).attachment;
    const sent = await send(hub, { commandId: 'cmd-att-1', to: 'codex', body: 'look at this', attachments: [stored.id] });
    assert.equal(sent.status, 200);
    const receiptText = text(sent);
    assert.doesNotMatch(receiptText, /path:/);
    const threadId = json(sent).receipt.outcome.thread_id;

    // The agent reads the delivered text and finds the stored copy.
    const agentStore = createStore({ root: hub.dir, actor: 'codex', peers: ['owner', 'codex'] });
    const [delivered] = agentStore.inbox().messages ?? agentStore.inbox();
    const path = join(hub.dir, 'attachments', 'files', stored.id);
    assert.match(delivered.body, /^look at this/);
    assert.ok(delivered.body.includes(`path: ${path}`));
    assert.deepEqual(readFileSync(path), PNG);

    // The owner's thread shows the file, never the path.
    const thread = json(await call(hub.socketPath, `/api/mail/threads/${threadId}`, { headers: OWNER }));
    assert.equal(thread.messages[0].body, 'look at this');
    assert.deepEqual(thread.messages[0].attachments, [stored]);
    assert.doesNotMatch(JSON.stringify(thread), /\/files\//);

    // A second message cannot take the same id.
    const again = await send(hub, { commandId: 'cmd-att-2', to: 'codex', body: 'again', attachments: [stored.id] });
    assert.equal(again.status, 409);
    assert.equal(json(again).reason, 'attachment-already-bound');

    // Five files are refused.
    const five = [];
    for (let i = 0; i < 5; i++) five.push(json(await upload(hub, PNG, `f${i}.png`)).attachment.id);
    const tooMany = await send(hub, { commandId: 'cmd-att-3', to: 'codex', body: 'five', attachments: five });
    assert.equal(tooMany.status, 400);
    assert.equal(json(tooMany).reason, 'too-many-attachments');
    const fanout = await send(hub, { commandId: 'cmd-att-4', to: '@colony', body: 'all', attachments: [five[0]] });
    assert.equal(fanout.status, 400);
    assert.equal(json(fanout).reason, 'attachments-single-recipient');
    // The refused sends left the ids free.
    const fine = await send(hub, { commandId: 'cmd-att-5', to: 'claude', body: 'one', attachments: [five[0]] });
    assert.equal(fine.status, 200);
  } finally {
    await hub.close();
    rmSync(hub.dir, { recursive: true, force: true });
  }
});

test('an expired file answers 410 and its message stays and shows it expired', async () => {
  const now = clock();
  const hub = await startHub({ now });
  try {
    const stored = json(await upload(hub, PNG, 'shot.png')).attachment;
    const sent = await send(hub, { commandId: 'cmd-exp-1', to: 'codex', body: 'old news', attachments: [stored.id] });
    const threadId = json(sent).receipt.outcome.thread_id;
    now.advance(31 * 86400);
    const gone = await call(hub.socketPath, `/api/mail/attachments/${stored.id}`, { headers: OWNER });
    assert.equal(gone.status, 410);
    assert.equal(json(gone).reason, 'attachment-expired');
    const thread = json(await call(hub.socketPath, `/api/mail/threads/${threadId}`, { headers: OWNER }));
    assert.equal(thread.messages[0].body, 'old news');
    assert.equal(thread.messages[0].attachments[0].expired, true);
  } finally {
    await hub.close();
    rmSync(hub.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. The agent tool
// ---------------------------------------------------------------------------

test('an agent attaches a local file with the hub tool and the owner reads it', async () => {
  const hub = await startHub();
  const work = tempDir();
  try {
    const file = join(work, 'report.txt');
    writeFileSync(file, 'findings\n');
    const server = createMcpServer({ root: hub.dir, actor: 'codex', peers: ['owner', 'codex'], wakeAdapter: 'drop', wakeDropDir: join(work, 'drop') });
    const call_ = (name, args) => {
      const reply = server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return reply.result;
    };
    const added = JSON.parse(call_('attachment_add', { path: file }).content[0].text);
    assert.equal(added.type, 'text/plain');
    assert.equal(added.name, 'report.txt');
    assert.equal(added.reference, `[attachment:${added.id}]`);

    const missing = call_('attachment_add', { path: join(work, 'nope.txt') });
    assert.equal(missing.isError, true);

    const reply = JSON.parse(call_('message_send', { to: 'owner', body: `done ${added.reference}` }).content[0].text);
    const thread = json(await call(hub.socketPath, `/api/mail/threads/${reply.threadId}`, { headers: OWNER }));
    assert.deepEqual(thread.messages[0].attachments, [added].map(({ reference, ...meta }) => meta));

    // The web view opens it.
    const opened = await call(hub.socketPath, `/api/mail/attachments/${added.id}`, { headers: OWNER });
    assert.equal(text(opened), 'findings\n');
    assert.match(opened.headers['content-disposition'], /^attachment/);

    // A second message cannot take the same id.
    const second = call_('message_send', { to: 'owner', body: `again ${added.reference}` });
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /already belongs to a message/);
  } finally {
    await hub.close();
    rmSync(hub.dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});
