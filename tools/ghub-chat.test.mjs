// Colony chat (#236): pairing, device tokens, fan-out, delivery stages, QR and
// the dashboard chat surface. Run: node --test tools/ghub-chat.test.mjs
//
// The decision rules live in tools/ghub-chat-rules.ts and are proven there
// with gdp-wired; these tests drive the real functions the server imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';

import {
  createDashboardMail, COLONY_RECIPIENT, DashboardMailError, UNAVAILABLE_DELIVERY_STATES,
} from './ghub-dashboard-mail.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';
import {
  createPairingStore, PAIRING_CODE_TTL_SECONDS, DEFAULT_WRONG_CODE_LIMIT,
} from './ghub-pairing.mjs';
import {
  chatAccess, deliveryLevel, deviceUsable, fanoutCommand, fanoutCount,
  pairingAttemptAllowed, pairingRedeems,
} from './ghub-chat-rules.ts';
import { formatBits, qrMaskOf, qrMatrix, qrSvg, reedSolomonRemainder } from './ghub-qr.mjs';

const HTML = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const SCRIPT = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const XSS = '<img id="chat-xss" src=x onerror="window.chatXss=true">';

function makeTempDir(prefix = 'ghub-chat-test-') {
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

async function startUnix(options) {
  const server = createDashboardServer(options);
  const socketPath = join(makeTempDir('ghub-chat-sock-'), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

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

function jsonOf(res) {
  return JSON.parse(res.body);
}

// ---------------------------------------------------------------------------
// 1. Proven decision rules, driven through the real functions
// ---------------------------------------------------------------------------

test('CHAT-1: the proven rules are the code that runs (pairing, devices, delivery, fan-out)', () => {
  // pairingRedeems: single use, unexpired, attempts left.
  assert.equal(pairingRedeems(0, 0, 1), 1);
  assert.equal(pairingRedeems(1, 0, 5), 0, 'single use');
  assert.equal(pairingRedeems(0, 1, 5), 0, 'expired');
  assert.equal(pairingRedeems(0, 0, 0), 0, 'rate limited');
  // Exhaustively: a redeemed code is never used twice.
  for (const used of [0, 1, 2]) {
    for (const expired of [0, 1]) {
      for (const left of [0, 1, 2, 5]) {
        const result = pairingRedeems(used, expired, left);
        if (result === 1) assert.ok(used < 1 && expired < 1 && left >= 1);
        if (used >= 1 || expired >= 1 || left < 1) assert.equal(result, 0);
      }
    }
  }

  // pairingAttemptAllowed: blocked at the limit, open below it.
  for (const limit of [1, 3, 5]) {
    for (const failures of [0, 1, 2, 3, 4, 5, 6]) {
      const allowed = pairingAttemptAllowed(failures, limit);
      assert.equal(allowed, failures < limit ? 1 : 0);
    }
  }

  // deviceUsable: revoked or expired is refused.
  assert.equal(deviceUsable(0, 0), 1);
  assert.equal(deviceUsable(1, 0), 0);
  assert.equal(deviceUsable(0, 1), 0);

  // deliveryLevel: accepted is never delivered; levels 4..6 have no path.
  for (const ack of [0, 1]) {
    for (const accepted of [0, 1]) {
      for (const failed of [0, 1]) {
        const level = deliveryLevel(ack, accepted, failed);
        assert.ok(level <= 3, 'accepted is not delivered, read or answered');
        if (ack >= 1) assert.equal(level, 3);
        else if (accepted >= 1) assert.equal(level, 2);
        else if (failed >= 1) assert.equal(level, 1);
        else assert.equal(level, 0);
      }
    }
  }

  // fanoutCount: never exceeds the cap or the request.
  for (const requested of [0, 1, 2, 10, 64, 65, 1000]) {
    for (const cap of [0, 1, 3, 64, 65]) {
      const count = fanoutCount(requested, cap);
      assert.ok(count <= Math.max(0, cap));
      assert.ok(count <= Math.max(0, requested));
      if (requested >= 1 && cap >= 1) assert.ok(count >= 1);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Pairing store: single use, expiry, digests, revocation, rate limit
// ---------------------------------------------------------------------------

test('CHAT-2: pairing code is single use, expires in ten minutes, and only digests are stored', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const pairing = createPairingStore({ dir, now: clock });

    const issued = await pairing.issueCode();
    assert.equal(issued.expires_in_seconds, PAIRING_CODE_TTL_SECONDS);
    assert.equal(PAIRING_CODE_TTL_SECONDS, 600);
    assert.match(issued.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(issued.qr, `ghub:pair:${issued.code}`);

    // The stored state holds digests only, never the code or the token.
    const stored = readFileSync(join(dir, 'pairing.json'), 'utf8');
    assert.equal(stored.includes(issued.code), false);
    assert.ok(JSON.parse(stored).code.digest.length === 64);

    // First redemption succeeds and yields a device token.
    const first = await pairing.redeem({ code: issued.code, label: 'Pixel 9' });
    assert.equal(first.ok, true);
    assert.equal(first.status, 200);
    assert.equal(first.device.label, 'Pixel 9');
    assert.ok(typeof first.token === 'string' && first.token.length >= 32);
    const storedAfter = readFileSync(join(dir, 'pairing.json'), 'utf8');
    assert.equal(storedAfter.includes(first.token), false, 'token is stored as a digest only');
    assert.equal(storedAfter.includes(issued.code), false);

    // Second redemption of the same code is refused: single use.
    const second = await pairing.redeem({ code: issued.code, label: 'other' });
    assert.equal(second.ok, false);
    assert.equal(second.status, 410);
    assert.equal(second.reason, 'code-used');

    // The token authenticates as its device.
    const device = pairing.authenticate(first.token);
    assert.equal(device.id, first.device.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-3: an expired code is refused and the token stops working after revocation', async () => {
  const dir = makeTempDir();
  try {
    let nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const pairing = createPairingStore({ dir, now: () => new Date(nowMs) });

    const issued = await pairing.issueCode();
    nowMs += 601 * 1000; // past the ten-minute lifetime
    const expired = await pairing.redeem({ code: issued.code });
    assert.equal(expired.ok, false);
    assert.equal(expired.status, 410);
    assert.equal(expired.reason, 'code-expired');

    // A fresh code works; then the owner revokes the device.
    const fresh = await pairing.issueCode();
    const redeemed = await pairing.redeem({ code: fresh.code });
    assert.equal(redeemed.ok, true);
    assert.ok(pairing.authenticate(redeemed.token));

    const revoked = await pairing.revoke(redeemed.device.id);
    assert.equal(revoked.ok, true);
    assert.equal(pairing.authenticate(redeemed.token), null, 'revoked device is refused');
    const listed = pairing.listDevices();
    assert.equal(listed.devices.find((entry) => entry.id === redeemed.device.id).active, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-4: wrong codes are rate limited, and a fresh code replaces the old one', async () => {
  const dir = makeTempDir();
  try {
    let nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const pairing = createPairingStore({ dir, now: () => new Date(nowMs) });

    const issued = await pairing.issueCode();
    for (let attempt = 0; attempt < DEFAULT_WRONG_CODE_LIMIT; attempt++) {
      const wrong = await pairing.redeem({ code: 'AAAA-BBBB-CCCC' });
      assert.equal(wrong.ok, false);
      assert.equal(wrong.status, 401);
      assert.equal(wrong.reason, 'invalid-code');
    }
    // Now even the right code is refused while the window is closed.
    const blocked = await pairing.redeem({ code: issued.code });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.reason, 'rate-limited');
    assert.ok(blocked.retry_after_seconds >= 1);

    // After the window passes, a fresh code redeems.
    nowMs += 601 * 1000;
    const fresh = await pairing.issueCode();
    const ok = await pairing.redeem({ code: fresh.code });
    assert.equal(ok.ok, true);

    // Issuing again replaces the code, so an older one is not redeemable.
    const one = await pairing.issueCode();
    const two = await pairing.issueCode();
    const stale = await pairing.redeem({ code: one.code });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'invalid-code');
    const live = await pairing.redeem({ code: two.code });
    assert.equal(live.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. QR encoder: format bits, Reed-Solomon, and the matrix shape
// ---------------------------------------------------------------------------

test('CHAT-5: QR encoder produces a version 2-L matrix for the pairing payload', () => {
  // Format information: BCH(15,5) of (EC level L = 01, mask) XOR 0x5412.
  // For mask 0 the standard value is 0x77C4 (level L).
  assert.equal(formatBits(0), 0x77c4);
  // Reed-Solomon remainder over a known codeword vector.
  const remainder = reedSolomonRemainder([0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11]);
  assert.equal(remainder.length, 10);
  assert.ok(remainder.every((byte) => byte >= 0 && byte <= 255));

  const payload = 'ghub:pair:ABCD-EFGH-JKLM';
  const matrix = qrMatrix(payload);
  assert.equal(matrix.length, 25);
  assert.ok(matrix.every((row) => row.length === 25));
  assert.equal(qrMaskOf(payload) >= 0 && qrMaskOf(payload) < 8, true);

  // Finder patterns: the three corners carry the 7x7 pattern with a dark border.
  for (const [cx, cy] of [[3, 3], [21, 3], [3, 21]]) {
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        assert.equal(matrix[cy + dy][cx + dx], distance !== 2, `finder at ${cx},${cy}`);
      }
    }
  }
  // Timing patterns alternate on row 6 and column 6.
  for (let i = 8; i < 17; i++) {
    assert.equal(matrix[6][i], i % 2 === 0);
    assert.equal(matrix[i][6], i % 2 === 0);
  }
  // Too long a payload is refused rather than truncated.
  assert.equal(qrMatrix('x'.repeat(107)), null);

  const svg = qrSvg(payload);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal(svg.includes('<script'), false);
  assert.equal(svg.includes('href'), false);
});

// ---------------------------------------------------------------------------
// 4. Fan-out and honest delivery stages in the mail service
// ---------------------------------------------------------------------------

test('CHAT-6: a group message sends one copy per recipient with a result each', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex', 'claude', 'reviewer'],
      now: clock,
    });

    const result = await mail.sendMessage({
      commandId: 'cmd-group-1',
      to: ['codex', 'claude'],
      body: 'Stand-up in five minutes.',
    });
    assert.equal(result.type, 'mail-fanout');
    assert.equal(result.fanout, true);
    assert.equal(result.results.length, 2);
    assert.deepEqual(result.results.map((entry) => entry.to).sort(), ['claude', 'codex']);
    assert.ok(result.results.every((entry) => entry.ok && entry.delivery.stage === 'accepted'));
    assert.equal(result.outcome.count, 2);
    assert.equal(result.outcome.accepted, 2);

    // Each recipient has its own message in the store, each accepted only.
    const history = mail.listThreads({});
    assert.equal(history.threads.length, 2);
    for (const thread of history.threads) {
      assert.equal(thread.latest_message.delivery.stage, 'accepted');
      assert.equal(thread.latest_message.delivery.state, 'queued');
    }
    assert.deepEqual(history.unavailable_states, ['delivered', 'read', 'answered']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-7: the whole colony is one message per peer, bounded by the fan-out rule', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const peers = Array.from({ length: 80 }, (_, i) => `agent-${i}`);
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers,
      now: clock,
    });

    const result = await mail.sendMessage({
      commandId: 'cmd-colony-1',
      to: COLONY_RECIPIENT,
      body: 'All hands: check the queue.',
    });
    assert.equal(result.fanout, true);
    // fanoutCount caps at 64, so 64 of the 80 peers are addressed.
    assert.equal(result.results.length, 64);
    assert.equal(result.outcome.count, 64);
    assert.ok(result.results.every((entry) => entry.to !== 'owner'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-8: an agent or lane worker the status view knows is addressable, and delivery stays honest', async () => {
  const dir = makeTempDir();
  try {
    const clock = makeClock();
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex'],
      recipientProvider: () => [
        { id: 'lane-worker-1', name: 'Lane worker 1', kind: 'worker', state: 'working', online: true },
        { id: 'bad id/../x', name: 'smuggled' },
        { id: 'owner', name: 'owner' },
      ],
      now: clock,
    });

    const recipients = mail.listRecipients();
    const ids = recipients.recipients.map((entry) => entry.id);
    assert.ok(ids.includes('lane-worker-1'), 'agent is offered as a recipient');
    assert.ok(ids.includes('codex'), 'configured peer is still offered');
    assert.equal(ids.includes('owner'), false, 'the owner is never offered as a recipient');
    assert.equal(ids.includes('bad id/../x'), false, 'unsafe ids are dropped');
    assert.equal(recipients.colony, COLONY_RECIPIENT);

    const sent = await mail.sendMessage({
      commandId: 'cmd-worker-1',
      to: 'lane-worker-1',
      body: 'Please pick up #236.',
    });
    assert.equal(sent.outcome.to, 'lane-worker-1');
    assert.equal(sent.outcome.status, 'queued');
    assert.equal(sent.outcome.stage, 'accepted');

    const history = mail.getThreadHistory(sent.outcome.thread_id);
    assert.equal(history.messages[0].delivery.stage, 'accepted');
    assert.equal(history.messages[0].delivery.state, 'queued');
    assert.deepEqual(history.unavailable_states, UNAVAILABLE_DELIVERY_STATES);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-9: retention prunes stored message text by age and count', async () => {
  const dir = makeTempDir();
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const mail = createDashboardMail({
      mailDir: dir,
      actor: 'owner',
      peers: ['codex'],
      retentionDays: 1,
      maxStoredMessages: 2,
      now: () => new Date(nowMs),
    });

    for (let i = 0; i < 4; i++) {
      nowMs += 60 * 1000;
      await mail.sendMessage({ commandId: `cmd-ret-${i}`, to: 'codex', body: `message ${i}` });
    }
    // Count cap keeps only the newest two.
    let threads = mail.listThreads({});
    assert.equal(threads.threads.length, 2);

    // Age cap removes what is older than a day.
    nowMs += 2 * 24 * 3600 * 1000;
    await mail.sendMessage({ commandId: 'cmd-ret-new', to: 'codex', body: 'fresh' });
    threads = mail.listThreads({});
    assert.equal(threads.threads.length, 1);
    assert.equal(threads.threads[0].latest_message.body, 'fresh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. HTTP routes: pairing, device tokens, chat over the private network
// ---------------------------------------------------------------------------

test('CHAT-10: pairing routes issue, redeem, list and revoke; wrong codes are rate limited', async () => {
  const dir = makeTempDir();
  const pairingDir = makeTempDir('ghub-chat-pairing-');
  const token = 'test-chat-owner-token-secret-xyz';
  const running = await startUnix({
    eventsDir: dir,
    sessionToken: token,
    mailDir: dir,
    mailActor: 'owner',
    mailPeers: ['codex', 'claude'],
    pairingDir,
    now: makeClock(),
  });
  try {
    const { socketPath } = running;
    const auth = { authorization: `Bearer ${token}` };

    // Issuing needs the owner.
    const anonymous = await sendUnix(socketPath, '/api/pairing/code', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:47820' }, body: '{}',
    });
    assert.equal(anonymous.status, 401);

    const issued = await sendUnix(socketPath, '/api/pairing/code', {
      method: 'POST', headers: { ...auth, origin: 'http://127.0.0.1:47820' }, body: '{}',
    });
    assert.equal(issued.status, 200);
    const code = jsonOf(issued).code;
    assert.match(jsonOf(issued).qr_svg, /^<svg/);

    // Redeeming needs an exact Origin but no owner token.
    const noOrigin = await sendUnix(socketPath, '/api/pairing/redeem', {
      method: 'POST', body: JSON.stringify({ code }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(jsonOf(noOrigin).reason, 'invalid-origin');

    const wrong = await sendUnix(socketPath, '/api/pairing/redeem', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:47820' }, body: JSON.stringify({ code: 'AAAA-BBBB-CCCC' }),
    });
    assert.equal(wrong.status, 401);
    assert.equal(jsonOf(wrong).reason, 'invalid-code');

    const redeemed = await sendUnix(socketPath, '/api/pairing/redeem', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:47820' }, body: JSON.stringify({ code, label: 'Desktop' }),
    });
    assert.equal(redeemed.status, 200);
    const deviceToken = jsonOf(redeemed).token;
    assert.equal(redeemed.body.includes(code), false);

    // Reusing the code is refused.
    const reused = await sendUnix(socketPath, '/api/pairing/redeem', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:47820' }, body: JSON.stringify({ code }),
    });
    assert.equal(reused.status, 410);
    assert.equal(jsonOf(reused).reason, 'code-used');

    // The device token authenticates chat: recipients and sending work.
    const recipients = await sendUnix(socketPath, '/api/mail/recipients', {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(recipients.status, 200);
    assert.ok(jsonOf(recipients).recipients.some((entry) => entry.id === 'codex'));

    const sent = await sendUnix(socketPath, '/api/mail/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${deviceToken}`, origin: 'http://127.0.0.1:47820', 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-device-1', to: 'codex', body: 'from the phone' }),
    });
    assert.equal(sent.status, 200);
    assert.equal(jsonOf(sent).receipt.outcome.stage, 'accepted');

    // The device list never exposes a token, and revoking stops the device.
    const listed = await sendUnix(socketPath, '/api/pairing/devices', { headers: auth });
    assert.equal(listed.status, 200);
    const devices = jsonOf(listed).devices;
    assert.equal(devices.length, 1);
    assert.equal(listed.body.includes(deviceToken), false);

    const revoked = await sendUnix(socketPath, `/api/pairing/devices/${encodeURIComponent(devices[0].id)}`, {
      method: 'DELETE', headers: { ...auth, origin: 'http://127.0.0.1:47820' },
    });
    assert.equal(revoked.status, 200);
    const afterRevoke = await sendUnix(socketPath, '/api/mail/recipients', {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(pairingDir, { recursive: true, force: true });
  }
});

test('CHAT-11: the private-network web view needs no token by default; cross-site is refused', async () => {
  const dir = makeTempDir();
  const pairingDir = makeTempDir('ghub-chat-pairing-');
  const token = 'test-chat-owner-token-secret-xyz';
  try {
    // Default: the web view reached over the private network needs no token.
    const on = await startUnix({
      eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex'],
      pairingDir,
      allowedHosts: ['hub.lan:47820'], allowedOrigins: ['https://hub.lan:47820'],
    });
    try {
      const { socketPath } = on;
      const headers = { host: 'hub.lan:47820', origin: 'https://hub.lan:47820' };
      const peers = await sendUnix(socketPath, '/api/mail/peers', { headers });
      assert.equal(peers.status, 200);

      const sent = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: 'cmd-web-1', to: 'codex', body: 'from the web view' }),
      });
      assert.equal(sent.status, 200);

      // Cross-site request is refused even with the no-token web view on.
      const crossSite = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST',
        headers: { host: 'hub.lan:47820', origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: 'cmd-web-2', to: 'codex', body: 'cross-site' }),
      });
      assert.equal(crossSite.status, 403);
      assert.equal(jsonOf(crossSite).reason, 'invalid-origin');

      // A non-POST read with a cross-site Origin is refused too.
      const crossRead = await sendUnix(socketPath, '/api/mail/threads', {
        headers: { host: 'hub.lan:47820', origin: 'https://evil.example' },
      });
      assert.equal(crossRead.status, 403);

      // A foreign host is refused before any handler runs.
      const foreignHost = await sendUnix(socketPath, '/api/mail/peers', {
        headers: { host: 'other.lan:47820' },
      });
      assert.equal(foreignHost.status, 403);
    } finally {
      await on.close();
    }

    // Disabled: the owner may still require the session token.
    const off = await startUnix({
      eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex'],
      pairingDir, chatNoTokenWeb: false,
      allowedHosts: ['hub.lan:47820'], allowedOrigins: ['https://hub.lan:47820'],
    });
    try {
      const res = await sendUnix(off.socketPath, '/api/mail/peers', { headers: { host: 'hub.lan:47820' } });
      assert.equal(res.status, 401);
      assert.equal(jsonOf(res).reason, 'missing-session');
    } finally {
      await off.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(pairingDir, { recursive: true, force: true });
  }
});

test('CHAT-12: a fan-out over HTTP returns a result per recipient', async () => {
  const dir = makeTempDir();
  const token = 'test-chat-owner-token-secret-xyz';
  const running = await startUnix({
    eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex', 'claude'],
    now: makeClock(),
  });
  try {
    const res = await sendUnix(running.socketPath, '/api/mail/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, origin: 'http://127.0.0.1:47820', 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd-http-group', to: ['codex', 'claude'], body: 'hello group' }),
    });
    assert.equal(res.status, 200);
    const body = jsonOf(res);
    assert.equal(body.receipt.type, 'mail-fanout');
    assert.equal(body.results.length, 2);
    assert.deepEqual(body.results.map((entry) => entry.to).sort(), ['claude', 'codex']);
    assert.ok(body.results.every((entry) => entry.ok && entry.delivery.stage === 'accepted'));
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5b. Fan-out idempotency (#236 review): a command id holds one command-level
// snapshot, so a changed group or expanded recipient set is refused before any
// send, a partial retry sends only what is missing, and concurrent replays
// send once.
// ---------------------------------------------------------------------------

test('CHAT-13: a fan-out command id keeps one command-level payload and recipient snapshot', async () => {
  const dir = makeTempDir();
  try {
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex', 'claude', 'reviewer'], now: makeClock(),
    });

    // The command-level rule itself: a fresh command sends, a replay with the
    // same payload replays, and a changed payload or recipient set is refused.
    assert.equal(fanoutCommand(0, 1), 1, 'fresh command sends');
    assert.equal(fanoutCommand(1, 1), 2, 'same payload replays the stored result');
    assert.equal(fanoutCommand(1, 0), 0, 'changed payload or recipient set is refused');
    for (const claimed of [0, 1, 2]) {
      for (const same of [0, 1, 2]) {
        const verdict = fanoutCommand(claimed, same);
        if (claimed < 1) assert.equal(verdict, 1);
        else if (same < 1) assert.equal(verdict, 0);
        else assert.equal(verdict, 2);
      }
    }

    const first = await mail.sendMessage({
      commandId: 'cmd-fanout-snapshot', to: ['codex', 'claude'], body: 'stand-up',
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.results.length, 2);
    const threadsAfterFirst = mail.listThreads({}).threads.length;
    assert.equal(threadsAfterFirst, 2);

    // Same command id, same payload and recipient set: a replay that sends nothing.
    const replay = await mail.sendMessage({
      commandId: 'cmd-fanout-snapshot', to: ['claude', 'codex'], body: 'stand-up',
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.results.length, 2);
    assert.equal(mail.listThreads({}).threads.length, 2, 'a replay creates no new message');

    // Same command id, expanded recipient set: refused before anything is sent.
    await assert.rejects(
      () => mail.sendMessage({
        commandId: 'cmd-fanout-snapshot', to: ['codex', 'claude', 'reviewer'], body: 'stand-up',
      }),
      (error) => error instanceof DashboardMailError && error.status === 409 && error.reason === 'command-id-conflict',
    );
    assert.equal(mail.listThreads({}).threads.length, 2, 'a changed group creates no new message');

    // Same command id, changed body: refused.
    await assert.rejects(
      () => mail.sendMessage({
        commandId: 'cmd-fanout-snapshot', to: ['codex', 'claude'], body: 'different body',
      }),
      (error) => error instanceof DashboardMailError && error.status === 409 && error.reason === 'command-id-conflict',
    );

    // A command id already used for a single message cannot be reused for a fan-out.
    await mail.sendMessage({ commandId: 'cmd-single-then-group', to: 'codex', body: 'one' });
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-single-then-group', to: ['codex', 'claude'], body: 'one' }),
      (error) => error instanceof DashboardMailError && error.status === 409 && error.reason === 'command-id-conflict',
    );
    // And a fan-out command id cannot be reused for a single message.
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-fanout-snapshot', to: 'codex', body: 'stand-up' }),
      (error) => error instanceof DashboardMailError && error.status === 409 && error.reason === 'command-id-conflict',
    );
    assert.equal(mail.listThreads({}).threads.length, 3, 'only the single message was added');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-14: a partial fan-out retry sends only the recipient that was not recorded', async () => {
  const dir = makeTempDir();
  try {
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: makeClock(),
    });

    const first = await mail.sendMessage({
      commandId: 'cmd-partial', to: ['codex', 'claude'], body: 'partial delivery',
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.results.filter((entry) => entry.ok).length, 2);
    assert.equal(mail.listThreads({}).threads.length, 2);

    // Simulate a crash between the two recipient writes: codex is recorded and
    // delivered, claude is neither recorded in the command snapshot nor stored.
    const ledgerFile = join(dir, 'owner-mail-receipts.json');
    const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    const claudeMessageId = first.results.find((entry) => entry.to === 'claude').receipt.outcome.message_id;
    delete ledger.entries['cmd-partial'].results.claude;
    delete ledger.entries['cmd-partial\u0000claude'];
    writeFileSync(ledgerFile, `${JSON.stringify(ledger)}\n`, 'utf8');
    rmSync(join(dir, 'messages', `${claudeMessageId}.json`));
    assert.equal(mail.listThreads({}).threads.length, 1, 'only codex was stored before the crash');

    // The retry with the same command id and payload sends only claude: the
    // recorded recipient is reused and never sent twice.
    const retry = await mail.sendMessage({
      commandId: 'cmd-partial', to: ['codex', 'claude'], body: 'partial delivery',
    });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.results.length, 2);
    assert.ok(retry.results.every((entry) => entry.ok), 'the retry completes the missing recipient');
    assert.equal(
      retry.results.find((entry) => entry.to === 'codex').receipt.outcome.message_id,
      first.results.find((entry) => entry.to === 'codex').receipt.outcome.message_id,
      'the recorded recipient keeps its original message',
    );
    const threads = mail.listThreads({}).threads;
    const codexThread = threads.filter((thread) => thread.peer === 'codex');
    assert.equal(codexThread.length, 1, 'codex received exactly one message across both attempts');
    assert.equal(codexThread[0].message_count, 1);
    const claudeThread = threads.filter((thread) => thread.peer === 'claude');
    assert.equal(claudeThread.length, 1, 'claude received its one message on the retry');
    assert.equal(claudeThread[0].message_count, 1);
    assert.equal(threads.length, 2);

    // A third replay sends nothing at all.
    const replay = await mail.sendMessage({
      commandId: 'cmd-partial', to: ['codex', 'claude'], body: 'partial delivery',
    });
    assert.equal(replay.duplicate, true);
    assert.equal(mail.listThreads({}).threads.length, 2);
    assert.equal(
      mail.listThreads({}).threads.find((thread) => thread.peer === 'codex').message_count,
      1,
      'a full replay never resends a recorded recipient',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CHAT-15: concurrent replays of one fan-out send once and share the result', async () => {
  const dir = makeTempDir();
  try {
    const mail = createDashboardMail({
      mailDir: dir, actor: 'owner', peers: ['codex', 'claude'], now: makeClock(),
    });

    const [first, second] = await Promise.all([
      mail.sendMessage({ commandId: 'cmd-concurrent', to: ['codex', 'claude'], body: 'once' }),
      mail.sendMessage({ commandId: 'cmd-concurrent', to: ['codex', 'claude'], body: 'once' }),
    ]);
    assert.equal(first.id, second.id);
    assert.equal(second.duplicate, true);
    assert.equal(mail.listThreads({}).threads.length, 2, 'two recipients, two messages, never four');

    // A concurrent replay with a different recipient set is refused.
    const other = mail.sendMessage({ commandId: 'cmd-concurrent-2', to: ['codex', 'claude'], body: 'twice' });
    await assert.rejects(
      () => mail.sendMessage({ commandId: 'cmd-concurrent-2', to: ['codex'], body: 'twice' }),
      (error) => error instanceof DashboardMailError && error.status === 409 && error.reason === 'command-id-conflict',
    );
    await other;
    assert.equal(mail.listThreads({}).threads.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5c. Chat authentication (#236 review): the default no-token web view, a
// revoked or invalid bearer, and a valid native client with no Origin.
// ---------------------------------------------------------------------------

test('CHAT-16: chat access follows the proven rule: valid credentials in, invalid credentials refused', async () => {
  // The rule itself.
  assert.equal(chatAccess(1, 0, 0, 0), 1, 'a valid device token authenticates');
  assert.equal(chatAccess(0, 1, 0, 0), 1, 'a valid session authenticates');
  assert.equal(chatAccess(0, 0, 0, 1), 1, 'the no-token web view is open');
  assert.equal(chatAccess(0, 0, 1, 1), 0, 'an invalid credential is refused even when the web view is open');
  assert.equal(chatAccess(0, 0, 0, 0), 0, 'anonymous is refused without the web view');
  assert.equal(chatAccess(1, 0, 1, 0), 1, 'a valid credential wins over a failed one');

  const dir = makeTempDir();
  const pairingDir = makeTempDir('ghub-chat-pairing-');
  const token = 'test-chat-owner-token-secret-xyz';
  try {
    // Default no-token web view on a private network.
    const on = await startUnix({
      eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex'],
      pairingDir,
      allowedHosts: ['hub.lan:47820'], allowedOrigins: ['https://hub.lan:47820'],
    });
    try {
      const { socketPath } = on;
      const host = { host: 'hub.lan:47820' };
      const webPost = { ...host, origin: 'https://hub.lan:47820', 'content-type': 'application/json' };

      // 1. Default: no credential at all uses the private-network web view.
      const anonymousRead = await sendUnix(socketPath, '/api/mail/peers', { headers: host });
      assert.equal(anonymousRead.status, 200);
      const anonymousPost = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST', headers: webPost,
        body: JSON.stringify({ commandId: 'cmd-web-default', to: 'codex', body: 'web view' }),
      });
      assert.equal(anonymousPost.status, 200);

      // 2. An invalid bearer is refused, not treated as anonymous.
      const badBearer = await sendUnix(socketPath, '/api/mail/peers', {
        headers: { ...host, authorization: 'Bearer not-a-real-token-at-all-000000' },
      });
      assert.equal(badBearer.status, 401);
      assert.equal(jsonOf(badBearer).reason, 'invalid-credentials');

      // 3. A malformed authorization header is also an invalid credential.
      const malformed = await sendUnix(socketPath, '/api/mail/peers', {
        headers: { ...host, authorization: 'Bearer' },
      });
      assert.equal(malformed.status, 401);
      assert.equal(jsonOf(malformed).reason, 'invalid-credentials');

      // 4. An invalid bearer on a POST is refused too, even with the right Origin.
      const badBearerPost = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST', headers: { ...webPost, authorization: 'Bearer not-a-real-token-at-all-000000' },
        body: JSON.stringify({ commandId: 'cmd-web-bad-bearer', to: 'codex', body: 'nope' }),
      });
      assert.equal(badBearerPost.status, 401);
      assert.equal(jsonOf(badBearerPost).reason, 'invalid-credentials');

      // 5. Pairing management is owner-only: an invalid bearer is refused.
      const badPairing = await sendUnix(socketPath, '/api/pairing/devices', {
        headers: { ...host, authorization: 'Bearer not-a-real-token-at-all-000000' },
      });
      assert.equal(badPairing.status, 401);
      assert.equal(jsonOf(badPairing).reason, 'invalid-credentials');

      // 6. A valid native request: a paired device token, no browser Origin.
      const issued = await sendUnix(socketPath, '/api/pairing/code', {
        method: 'POST', headers: { ...host, authorization: `Bearer ${token}`, origin: 'https://hub.lan:47820' },
        body: '{}',
      });
      assert.equal(issued.status, 200);
      const redeemed = await sendUnix(socketPath, '/api/pairing/redeem', {
        method: 'POST', headers: { ...host, origin: 'https://hub.lan:47820' },
        body: JSON.stringify({ code: jsonOf(issued).code, label: 'Native desktop' }),
      });
      assert.equal(redeemed.status, 200);
      const deviceToken = jsonOf(redeemed).token;

      // A native client sends no Origin and still reads and sends.
      const nativeRead = await sendUnix(socketPath, '/api/mail/recipients', {
        headers: { ...host, authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(nativeRead.status, 200);
      const nativePost = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST',
        headers: { ...host, authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: 'cmd-native-1', to: 'codex', body: 'from the native client' }),
      });
      assert.equal(nativePost.status, 200);
      assert.equal(jsonOf(nativePost).receipt.outcome.stage, 'accepted');

      // A hostile Origin is refused even with a valid device token.
      const hostile = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST',
        headers: {
          ...host, authorization: `Bearer ${deviceToken}`, origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ commandId: 'cmd-native-hostile', to: 'codex', body: 'cross-site' }),
      });
      assert.equal(hostile.status, 403);
      assert.equal(jsonOf(hostile).reason, 'invalid-origin');

      // A POST with no Origin and no device token is still refused: a web POST
      // needs the exact Origin, and an anonymous native POST has no credential.
      const noOriginNoToken = await sendUnix(socketPath, '/api/mail/messages', {
        method: 'POST', headers: { ...host, 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: 'cmd-no-origin-native', to: 'codex', body: 'who' }),
      });
      assert.equal(noOriginNoToken.status, 403);
      assert.equal(jsonOf(noOriginNoToken).reason, 'invalid-origin');

      // 7. Revoking the device stops it at once: the token is now an invalid
      // credential, refused rather than falling back to the open web view.
      const listed = await sendUnix(socketPath, '/api/pairing/devices', {
        headers: { ...host, authorization: `Bearer ${token}` },
      });
      const device = jsonOf(listed).devices.find((entry) => entry.label === 'Native desktop');
      const revoked = await sendUnix(socketPath, `/api/pairing/devices/${encodeURIComponent(device.id)}`, {
        method: 'DELETE', headers: { ...host, authorization: `Bearer ${token}`, origin: 'https://hub.lan:47820' },
      });
      assert.equal(revoked.status, 200);
      const afterRevoke = await sendUnix(socketPath, '/api/mail/peers', {
        headers: { ...host, authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(afterRevoke.status, 401);
      assert.equal(jsonOf(afterRevoke).reason, 'invalid-credentials');
    } finally {
      await on.close();
    }

    // The no-token web view turned off: no credential is refused as missing.
    const off = await startUnix({
      eventsDir: dir, sessionToken: token, mailDir: dir, mailActor: 'owner', mailPeers: ['codex'],
      pairingDir, chatNoTokenWeb: false,
      allowedHosts: ['hub.lan:47820'], allowedOrigins: ['https://hub.lan:47820'],
    });
    try {
      const missing = await sendUnix(off.socketPath, '/api/mail/peers', { headers: { host: 'hub.lan:47820' } });
      assert.equal(missing.status, 401);
      assert.equal(jsonOf(missing).reason, 'missing-session');
      const invalid = await sendUnix(off.socketPath, '/api/mail/peers', {
        headers: { host: 'hub.lan:47820', authorization: 'Bearer not-a-real-token-at-all-000000' },
      });
      assert.equal(invalid.status, 401);
      assert.equal(jsonOf(invalid).reason, 'invalid-credentials');

      // Every mail route is closed to anonymous callers when the no-token web
      // view is off, including a POST carrying the exact Origin.
      const webPost = {
        host: 'hub.lan:47820', origin: 'https://hub.lan:47820', 'content-type': 'application/json',
      };
      for (const [method, path, body] of [
        ['GET', '/api/mail/peers'],
        ['GET', '/api/mail/recipients'],
        ['GET', '/api/mail/threads'],
        ['GET', '/api/mail/commands/cmd-x'],
        ['POST', '/api/mail/messages', JSON.stringify({ commandId: 'cmd-off', to: 'codex', body: 'no' })],
      ]) {
        const res = await sendUnix(off.socketPath, path, { method, headers: webPost, body });
        assert.equal(res.status, 401, `${method} ${path} is closed when chatNoTokenWeb is false`);
        assert.equal(jsonOf(res).reason, 'missing-session', `${method} ${path}`);
      }
      // Pairing management is closed to anonymous callers too.
      const pairingOff = await sendUnix(off.socketPath, '/api/pairing/devices', { headers: { host: 'hub.lan:47820' } });
      assert.equal(pairingOff.status, 401);
      assert.equal(jsonOf(pairingOff).reason, 'missing-session');

      // A valid owner session still opens the same routes.
      const owner = await sendUnix(off.socketPath, '/api/mail/peers', {
        headers: { host: 'hub.lan:47820', authorization: `Bearer ${token}` },
      });
      assert.equal(owner.status, 200);
    } finally {
      await off.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(pairingDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. UI: group addressing, per-recipient results, stages, pairing panel
// ---------------------------------------------------------------------------

function replyJson(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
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

function openChatDom(handler) {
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
    return handler(new URL(String(url)), options);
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

test('CHAT-UI-1: group and colony addressing shows a result per recipient, accepted is not delivered', async () => {
  const posted = [];
  const { dom, doc, errors } = openChatDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex', 'claude'] });
    if (url.pathname === '/api/mail/recipients') {
      return replyJson({
        source: 'available', actor: 'owner', colony: '@colony',
        recipients: [
          { id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null },
          { id: 'claude', name: 'claude', kind: 'peer', state: 'unknown', online: null },
          { id: `worker-${XSS}`, name: `worker-${XSS}`, kind: 'worker', state: 'working', online: true },
        ],
        unavailable_states: ['delivered', 'read', 'answered'],
      });
    }
    if (url.pathname === '/api/pairing/devices') return replyJson({ source: 'available', devices: [] });
    if (url.pathname === '/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', threads: [], next: null, complete: true, incomplete_reasons: [], dropped: 0, unavailable_states: ['delivered', 'read', 'answered'] });
    }
    if (url.pathname === '/api/mail/messages' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      posted.push(payload);
      const recipients = Array.isArray(payload.to) ? payload.to : payload.to === '@colony' ? ['codex', 'claude'] : [payload.to];
      return replyJson({
        source: 'available',
        receipt: {
          id: 'rcpt-fanout-1', command_id: payload.commandId, type: 'mail-fanout', duplicate: false,
          outcome: { recipients: recipients.map((to) => ({ to, ok: true, stage: 'accepted' })), count: recipients.length, accepted: recipients.length },
        },
        results: recipients.map((to) => ({
          to, ok: true,
          receipt: { id: 'rcpt-x', command_id: payload.commandId, outcome: { to, status: 'queued', stage: 'accepted' } },
          delivery: { stage: 'accepted', state: 'queued', provenance: 'mail-store' },
        })),
      });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => !doc.getElementById('mail-recipient').disabled, 'peers loaded');
    await waitFor(() => doc.querySelectorAll('.mail-group-item').length === 3, 'recipients listed');

    // XSS in a recipient name stays inert.
    assert.equal(doc.querySelector('#chat-xss'), null);
    assert.equal(dom.window.chatXss, undefined);

    // Address two at once.
    const boxes = [...doc.querySelectorAll('.mail-group-item input')];
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const bodyEl = doc.getElementById('mail-compose-body');
    bodyEl.value = 'Group hello';
    bodyEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('mail-compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => doc.getElementById('mail-fanout-results').hidden === false, 'fan-out results shown');
    const items = [...doc.querySelectorAll('.mail-fanout-item')];
    assert.equal(items.length, 2);
    const text = doc.getElementById('mail-fanout-list').textContent;
    assert.match(text, /codex: accepted/);
    assert.match(text, /claude: accepted/);
    assert.match(text, /not delivered/);
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0].to.sort(), ['claude', 'codex']);

    // Whole colony addresses the colony marker.
    const colonyBox = doc.getElementById('mail-group-colony');
    colonyBox.checked = true;
    colonyBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    bodyEl.value = 'Colony hello';
    bodyEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('mail-compose-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => posted.length === 2, 'colony post');
    assert.equal(posted[1].to, '@colony');

    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CHAT-UI-3: an agent card opens a quick instruction dialog that sends to the registered address', async () => {
  const address = 'alpha-codex-1a2b3c4d@nams-mac';
  const posted = [];
  const messages = [];
  const { dom, doc, errors } = openChatDom((url, options) => {
    if (url.pathname === '/api/agents') {
      return replyJson({
        source: 'available', observed_at: '2026-12-10T10:00:00.000Z', complete: true, incomplete_reasons: [],
        agents: [
          { id: address, name: 'Alpha', harness: 'codex', state: 'working', online: true, last_seen: null, sources: ['agent-runtime'], history: [] },
        ],
        cli_agents: [{ name: 'Alpha', group: 'local', registration: address }], reports: {},
      });
    }
    if (url.pathname === '/api/mail/mesh/sync') return replyJson({ source: 'available' });
    if (url.pathname === '/api/mail/messages') {
      const body = JSON.parse(options.body);
      posted.push(body);
      messages.push({ id: 'm1', thread_id: 'thr-1', from: 'owner', to: body.to, body: body.body, created_at: '2026-12-10T10:00:00.000Z', delivery: { stage: 'accepted', state: 'accepted' } });
      messages.push({ id: 'm2', thread_id: 'thr-1', from: body.to, to: 'owner', body: 'on it', created_at: '2026-12-10T10:00:05.000Z', delivery: { stage: 'accepted', state: 'received' } });
      return replyJson({ receipt: { id: 'r1', outcome: { thread_id: 'thr-1', to: body.to } } }, 201);
    }
    if (url.pathname === '/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', next: null, threads: messages.length ? [{ thread_id: 'thr-1', peer: address }] : [] });
    }
    if (url.pathname === '/api/mail/threads/thr-1') {
      return replyJson({ source: 'available', actor: 'owner', next: null, messages });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.querySelector('.colony-agent[data-recipient]'), 'agent card');
    const card = doc.querySelector('.colony-agent[data-recipient]');
    assert.equal(card.querySelector('button'), null, 'the board carries no button');
    assert.equal(card.getAttribute('role'), 'button');
    card.click();
    const dialog = doc.getElementById('agent-chat');
    assert.equal(dialog.hasAttribute('open'), true);
    assert.equal(doc.getElementById('agent-chat-title').textContent, 'Alpha');
    await waitFor(() => doc.getElementById('agent-chat-messages').textContent.includes('No messages yet'), 'empty chat');

    const input = doc.getElementById('agent-chat-body');
    input.value = 'Stop and report';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    doc.getElementById('agent-chat-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => doc.getElementById('agent-chat-messages').textContent.includes('on it'), 'reply shown');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].to, address);
    assert.equal(posted[0].body, 'Stop and report');
    assert.ok(posted[0].commandId);
    assert.equal(input.value, '');

    doc.getElementById('agent-chat-close').click();
    assert.equal(dialog.hasAttribute('open'), false);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CHAT-UI-268: a retry after a lost response resends the identical request and sends once', async () => {
  const address = 'alpha-codex-1a2b3c4d@nams-mac';
  const posted = [];
  const messages = [];
  let probes = 0;
  const { dom, doc, errors } = openChatDom((url, options) => {
    if (url.pathname === '/api/agents') {
      return replyJson({
        source: 'available', observed_at: '2026-12-10T10:00:00.000Z', complete: true, incomplete_reasons: [],
        agents: [], cli_agents: [{ name: 'Alpha', group: 'local', registration: address }], reports: {},
      });
    }
    if (url.pathname === '/api/mail/mesh/sync') return replyJson({ source: 'available' });
    if (url.pathname === '/api/mail/messages') {
      posted.push(JSON.parse(options.body));
      if (posted.length === 1) {
        // The server records the message, then the response is lost.
        messages.push({ id: 'm1', thread_id: 'thr-1', from: 'owner', to: address, body: 'Stop', created_at: '2026-12-10T10:00:00.000Z', delivery: { stage: 'accepted', state: 'accepted' } });
        throw new Error('connection lost');
      }
      return replyJson({ receipt: { id: 'r1', duplicate: true, outcome: { thread_id: 'thr-1', to: address } } });
    }
    if (url.pathname.startsWith('/api/mail/commands/')) {
      probes += 1;
      throw new Error('still offline');
    }
    if (url.pathname === '/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', next: null, threads: messages.length ? [{ thread_id: 'thr-1', peer: address }] : [] });
    }
    if (url.pathname === '/api/mail/threads/thr-1') {
      return replyJson({ source: 'available', actor: 'owner', next: null, messages });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.querySelector('.colony-agent[data-recipient]'), 'agent card');
    doc.querySelector('.colony-agent[data-recipient]').click();
    await waitFor(() => doc.getElementById('agent-chat-messages').textContent.includes('No messages yet'), 'empty chat');
    const input = doc.getElementById('agent-chat-body');
    const form = doc.getElementById('agent-chat-form');
    const submit = () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    input.value = 'Stop';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    submit();
    await waitFor(() => doc.getElementById('agent-chat-status').textContent.includes('Not confirmed'), 'uncertain');
    assert.equal(probes, 1);
    // Reopening refreshes the chat, which now sees the committed message and its thread.
    doc.getElementById('agent-chat-close').click();
    doc.querySelector('.colony-agent[data-recipient]').click();
    await waitFor(() => doc.getElementById('agent-chat-messages').textContent.includes('Stop'), 'committed message shown');
    assert.equal(input.value, 'Stop', 'the draft is kept');
    submit();
    await waitFor(() => doc.getElementById('agent-chat-status').textContent.startsWith('Sent'), 'confirmed');
    assert.equal(posted.length, 2);
    assert.deepEqual(posted[1], posted[0]);
    assert.equal(input.value, '');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CHAT-UI-272: the dialog shows the twenty newest messages across threads with that agent', async () => {
  const address = 'alpha-codex-1a2b3c4d@nams-mac';
  const message = (n) => ({ id: `m${n}`, from: n % 2 ? 'owner' : address, to: n % 2 ? address : 'owner', body: `line-${String(n).padStart(2, '0')}`, created_at: `2026-12-10T10:00:${String(n).padStart(2, '0')}.000Z`, delivery: { stage: 'accepted', state: 'accepted' } });
  const older = Array.from({ length: 16 }, (_, index) => message(index + 1));
  const newer = Array.from({ length: 8 }, (_, index) => message(index + 17));
  const { dom, doc, errors } = openChatDom((url) => {
    if (url.pathname === '/api/agents') {
      return replyJson({
        source: 'available', observed_at: '2026-12-10T10:00:00.000Z', complete: true, incomplete_reasons: [],
        agents: [], cli_agents: [{ name: 'Alpha', group: 'local', registration: address }], reports: {},
      });
    }
    if (url.pathname === '/api/mail/mesh/sync') return replyJson({ source: 'available' });
    if (url.pathname === '/api/mail/threads') {
      return replyJson({ source: 'available', actor: 'owner', next: null, threads: [{ thread_id: 'thr-new', peer: address }, { thread_id: 'thr-other', peer: 'someone' }, { thread_id: 'thr-old', peer: address }] });
    }
    if (url.pathname === '/api/mail/threads/thr-new') return replyJson({ source: 'available', actor: 'owner', next: null, messages: newer });
    if (url.pathname === '/api/mail/threads/thr-old') return replyJson({ source: 'available', actor: 'owner', next: null, messages: older });
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    await waitFor(() => doc.querySelector('.colony-agent[data-recipient]'), 'agent card');
    doc.querySelector('.colony-agent[data-recipient]').click();
    await waitFor(() => doc.querySelectorAll('.agent-chat-message').length === 20, 'twenty messages');
    const shown = [...doc.querySelectorAll('.agent-chat-message p')].map((node) => node.textContent);
    assert.equal(shown[0], 'line-05');
    assert.equal(shown[19], 'line-24');
    assert.deepEqual(shown, [...shown].sort());
    doc.getElementById('agent-chat-close').click();
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CHAT-UI-2: delivery stages say accepted, not delivered; pairing panel shows the code and revokes a device', async () => {
  let issued = 0;
  const revoked = [];
  const { dom, doc, errors } = openChatDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: ['codex'] });
    if (url.pathname === '/api/mail/recipients') {
      return replyJson({ source: 'available', actor: 'owner', colony: '@colony', recipients: [{ id: 'codex', name: 'codex', kind: 'peer', state: 'unknown', online: null }], unavailable_states: ['delivered', 'read', 'answered'] });
    }
    if (url.pathname === '/api/mail/threads') {
      return replyJson({
        source: 'available', actor: 'owner', complete: true, next: null, incomplete_reasons: [], dropped: 0,
        unavailable_states: ['delivered', 'read', 'answered'],
        threads: [{
          thread_id: 'thr-1', peer: 'codex', message_count: 1, latest_at: '2026-12-10T10:00:00.000Z',
          latest_message: { id: 'm1', thread_id: 'thr-1', from: 'owner', to: 'codex', body: 'hi', created_at: '2026-12-10T10:00:00.000Z', delivery: { stage: 'accepted', state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:00:00.000Z' } },
        }],
      });
    }
    if (url.pathname === '/api/mail/threads/thr-1') {
      return replyJson({
        source: 'available', actor: 'owner', thread_id: 'thr-1', complete: true, next: null, incomplete_reasons: [], dropped: 0,
        unavailable_states: ['delivered', 'read', 'answered'],
        messages: [{ id: 'm1', thread_id: 'thr-1', from: 'owner', to: 'codex', body: 'hi', created_at: '2026-12-10T10:00:00.000Z', delivery: { stage: 'accepted', state: 'queued', provenance: 'mail-store', observed_at: '2026-12-10T10:00:00.000Z' } }],
      });
    }
    if (url.pathname === '/api/pairing/devices' && options.method === 'GET') {
      return replyJson({
        source: 'available',
        devices: [{ id: 'dev-1', label: 'Desktop', created_at: '2026-12-10T10:00:00.000Z', revoked_at: null, active: true }],
      });
    }
    if (url.pathname === '/api/pairing/code' && options.method === 'POST') {
      issued += 1;
      return replyJson({
        source: 'available', code: 'ABCD-EFGH-JKLM', qr: 'ghub:pair:ABCD-EFGH-JKLM',
        qr_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
        expires_at: '2026-12-10T10:10:00.000Z', expires_in_seconds: 600,
      });
    }
    if (url.pathname === '/api/pairing/devices/dev-1' && options.method === 'DELETE') {
      revoked.push('dev-1');
      return replyJson({ source: 'available', device: { id: 'dev-1', revoked_at: '2026-12-10T10:05:00.000Z' } });
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => doc.getElementById('mail-fanout-results') !== null && !doc.getElementById('mail-recipient').disabled, 'mail loaded');
    await waitFor(() => doc.getElementById('pairing-panel').hidden === false, 'pairing panel shown');

    // The stage badge says accepted and never claims delivered.
    doc.querySelector('.mail-thread-item').click();
    await waitFor(() => doc.querySelectorAll('.mail-message').length === 1, 'history shown');
    const badge = doc.querySelector('.mail-delivery-badge');
    assert.equal(badge.dataset.stage, 'accepted');
    assert.match(doc.getElementById('mail-thread-messages').textContent, /accepted is not delivered/i);

    // Pairing: issue a code, show it, revoke the device.
    doc.getElementById('pairing-new').click();
    await waitFor(() => doc.getElementById('pairing-code').textContent === 'ABCD-EFGH-JKLM', 'code shown');
    assert.equal(issued, 1);
    assert.match(doc.getElementById('pairing-expiry').textContent, /single use/i);
    // The QR image must use a source the dashboard CSP (img-src 'self' data:) allows.
    const qrImg = doc.getElementById('pairing-qr');
    assert.equal(qrImg.hidden, false);
    assert.ok(!qrImg.getAttribute('src').startsWith('blob:'));
    assert.match(qrImg.getAttribute('src'), /^data:image\/svg\+xml/);

    const revokeBtn = doc.querySelector('.pairing-revoke');
    assert.ok(revokeBtn);
    revokeBtn.click();
    await waitFor(() => revoked.length === 1, 'device revoked');
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});

test('CHAT-UI-277: paired-device list grants/withdraws approval with confirmation, disables in flight, reloads on error, and hides controls on expired/revoked', async () => {
  const approvalCalls = [];
  let devices = [
    { id: 'dev-active', label: 'Pixel', created_at: '2026-12-10T10:00:00.000Z', revoked_at: null, active: true, can_approve: false },
    { id: 'dev-expired', label: 'OldPhone', created_at: '2026-12-01T10:00:00.000Z', revoked_at: null, active: false, expired: true, can_approve: false },
    { id: 'dev-revoked', label: 'LostPhone', created_at: '2026-12-02T10:00:00.000Z', revoked_at: '2026-12-05T10:00:00.000Z', active: false, can_approve: false },
  ];
  let nextStatus = 200;
  let releasePost = null;
  const { dom, doc, errors } = openChatDom((url, options) => {
    if (url.pathname === '/api/mail/peers') return replyJson({ source: 'available', actor: 'owner', peers: [] });
    if (url.pathname === '/api/mail/recipients') return replyJson({ source: 'available', actor: 'owner', colony: '@colony', recipients: [], unavailable_states: [] });
    if (url.pathname === '/api/mail/threads') return replyJson({ source: 'available', actor: 'owner', complete: true, next: null, incomplete_reasons: [], dropped: 0, unavailable_states: [], threads: [] });
    if (url.pathname === '/api/pairing/devices' && options.method === 'GET') {
      return replyJson({ source: 'available', devices });
    }
    if (url.pathname === '/api/pairing/devices/dev-active/approval' && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      approvalCalls.push(payload);
      const finish = () => {
        if (nextStatus !== 200) return replyJson({ error: 'device-expired', reason: 'device-expired' }, nextStatus);
        devices = devices.map((d) => (d.id === 'dev-active' ? { ...d, can_approve: payload.enabled } : d));
        return replyJson({ source: 'available', device: devices[0] });
      };
      if (releasePost) return releasePost.then(finish);
      return finish();
    }
    throw new Error(`Unexpected URL ${url.pathname}`);
  });

  const confirmAnswers = [];
  dom.window.confirm = () => confirmAnswers.shift() ?? false;

  try {
    doc.querySelector('[data-go="mail"]').click();
    await waitFor(() => doc.querySelectorAll('.pairing-device').length === 3, 'three devices listed');
    assert.equal(doc.querySelectorAll('.pairing-approval').length, 1, 'only active device gets approval button');
    assert.match(doc.querySelectorAll('.pairing-device')[0].textContent, /approve off/);

    // Cancelled confirmation sends nothing.
    confirmAnswers.push(false);
    doc.querySelector('.pairing-approval').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(approvalCalls.length, 0);

    // Accepted confirmation disables button while request runs, then grants approval.
    let resolveInFlight;
    releasePost = new Promise((resolve) => { resolveInFlight = resolve; });
    confirmAnswers.push(true);
    const btn = doc.querySelector('.pairing-approval');
    btn.click();
    assert.equal(btn.disabled, true, 'button disabled while request runs');
    resolveInFlight();
    releasePost = null;
    await waitFor(() => doc.querySelectorAll('.pairing-device')[0].textContent.includes('may approve'), 'approval granted');
    assert.deepEqual(approvalCalls, [{ enabled: true }]);
    assert.equal(doc.querySelector('.pairing-approval').textContent, 'Remove approval');

    // Removing approval runs without confirmation prompt.
    doc.querySelector('.pairing-approval').click();
    await waitFor(() => doc.querySelectorAll('.pairing-device')[0].textContent.includes('approve off'), 'approval removed');
    assert.deepEqual(approvalCalls, [{ enabled: true }, { enabled: false }]);

    // On failure, list reloads real state and status preserves the error message.
    nextStatus = 409;
    confirmAnswers.push(true);
    doc.querySelector('.pairing-approval').click();
    await waitFor(() => doc.getElementById('pairing-devices-status').textContent.includes('device-expired'), 'error kept after reload');
    assert.match(doc.querySelectorAll('.pairing-device')[0].textContent, /approve off/);
    assert.equal(errors.length, 0);
  } finally {
    dom.window.close();
  }
});
