import { afterEach, expect, test } from 'vitest';
import * as fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createMcpServer } from '../../../tools/ghub-mcp-server.mjs';
import { createStore } from '../../../tools/ghub-mcp-store.mjs';
import { resolveWakeAdapter, WAKE_CAPABILITY, WAKE_MODES } from '../../../tools/ghub-mcp-wake.mjs';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'drop-wake-'));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'store');
  const drop = join(base, 'drop');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(drop, { mode: 0o700 });
  return { base, root, drop };
}

function send(root: string, body = 'private body') {
  return createStore({ root, actor: 'claude-code', peers: ['codex', 'claude-code'] })
    .sendMessage({ to: 'codex', body });
}

function channel(root: string, drop: string, watchDirectory?: any, options: any = {}) {
  const errors: string[] = [];
  const frames: any[] = [];
  const server = createMcpServer({
    root, actor: 'codex', peers: ['codex', 'claude-code'], wakeAdapter: 'drop', wakeDropDir: drop,
    onWakeError: (error: any) => errors.push(error.message),
    emitNotification: (frame: any) => frames.push(frame),
    watchDirectory: watchDirectory ?? (() => Object.assign(new EventEmitter(), { close() {} })),
    ...options,
  });
  cleanup.push(() => server.close());
  const initialized = () => server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const init = server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } });
  return { server, errors, frames, init, initialized };
}

test('drop selection preserves existing auto precedence and requires a configured fallback', () => {
  const unknown = { clientInfo: { name: 'unknown-test-client' }, capabilities: {} };
  const known = { clientInfo: { name: 'Claude Code' }, capabilities: {} };
  const common = { capabilities: { experimental: { [WAKE_CAPABILITY]: { version: 1 } } } };
  expect(WAKE_MODES).toContain('drop');
  expect(resolveWakeAdapter('auto', unknown)).toBe('');
  expect(resolveWakeAdapter('auto', unknown, '/configured')).toBe('drop');
  expect(resolveWakeAdapter('auto', known, '/configured')).toBe('claude');
  expect(resolveWakeAdapter('auto', common, '/configured')).toBe('common');
});

test('forced drop arms only after initialized and never advertises an on-wire wake', () => {
  const { root, drop } = fixture();
  send(root);
  let arms = 0;
  const client = channel(root, drop, () => {
    arms++;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  expect(client.init.result.capabilities.experimental).toBeUndefined();
  expect(arms).toBe(0);
  client.initialized();
  expect(arms).toBe(1);
  expect(client.errors).toEqual([]);
  expect(client.frames).toEqual([]);
});

test('an unknown auto client selects a configured drop directory without advertising on-wire wake', () => {
  const { root, drop } = fixture();
  const message = send(root);
  const server = createMcpServer({ root, actor: 'codex', peers: ['codex', 'claude-code'], wakeAdapter: 'auto', wakeDropDir: drop,
    watchDirectory: () => Object.assign(new EventEmitter(), { close() {} }),
  });
  cleanup.push(() => server.close());
  const init = server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'unknown-client' }, capabilities: {} } });
  expect(init.result.capabilities.experimental).toBeUndefined();
  server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(readdirSync(drop)).toEqual([finalName(root, message.id)]);
});

test.each(['missing', 'inside-store', 'symlink', 'group-writable', 'sticky'])('%s drop directory degrades once without creating a directory or arming a watcher', (kind) => {
  const { root, drop, base } = fixture();
  send(root);
  let configured = drop;
  if (kind === 'missing') configured = join(base, 'absent');
  if (kind === 'inside-store') { configured = join(root, 'nested'); mkdirSync(configured, { mode: 0o700 }); }
  if (kind === 'symlink') { configured = join(base, 'link'); symlinkSync(drop, configured); }
  if (kind === 'group-writable') chmodSync(drop, 0o770);
  if (kind === 'sticky') chmodSync(drop, 0o1700);
  let arms = 0;
  const client = channel(root, configured, () => { arms++; return Object.assign(new EventEmitter(), { close() {} }); });
  client.initialized();
  client.initialized();
  expect(arms).toBe(0);
  expect(client.errors).toHaveLength(1);
  if (kind === 'missing') expect(existsSync(configured)).toBe(false);
  const reply = client.server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'message_inbox', arguments: {} } });
  expect(reply.result.isError).toBeUndefined();
});

test('missing messages directory stays missing and disables drop for this connection', () => {
  const { root, drop } = fixture();
  const client = channel(root, drop);
  client.initialized();
  client.initialized();
  expect(existsSync(join(root, 'messages'))).toBe(false);
  expect(client.errors).toHaveLength(1);
});

test('a messages directory that cannot be traversed does not arm a watcher', () => {
  const { root, drop } = fixture();
  send(root);
  const messages = join(root, 'messages');
  chmodSync(messages, 0o400);
  cleanup.push(() => chmodSync(messages, 0o700));
  let arms = 0;
  const client = channel(root, drop, () => { arms++; return Object.assign(new EventEmitter(), { close() {} }); });
  client.initialized();
  expect(arms).toBe(0);
  expect(client.errors).toHaveLength(1);
  expect(readdirSync(drop)).toEqual([]);
});

function finalName(root: string, id: string) {
  const tag = createHash('sha256').update(realpathSync(root)).digest('hex');
  return `ghub-wake.${tag}.codex.${id}.json`;
}

test('the initial scan installs a private minimal hint for already pending mail', () => {
  const { root, drop } = fixture();
  const message = send(root, 'body stays in the inbox');
  const client = channel(root, drop);
  client.initialized();
  const hint = join(drop, finalName(root, message.id));
  expect(lstatSync(hint).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(hint, 'utf8'))).toEqual({ version: 1, recipient: 'codex', messageId: message.id });
  expect(client.errors).toEqual([]);
});

test('a healthy binding and delivered watcher callback install one private minimal hint idempotently', () => {
  const { root, drop } = fixture();
  // The messages directory already exists but the first inbox scan has no eligible mail.
  send(root, 'already acknowledged');
  const first = createStore({ root, actor: 'codex', peers: ['codex', 'claude-code'] }).inbox()[0];
  createStore({ root, actor: 'codex', peers: ['codex', 'claude-code'] }).ackMessage({ messageId: first.id });
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  expect(readdirSync(drop)).toEqual([]);
  const message = send(root, 'must never occur in hint');
  callback();
  const name = finalName(root, message.id);
  expect(readdirSync(drop)).toEqual([name]);
  const hint = join(drop, name);
  expect(lstatSync(hint).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(hint, 'utf8'))).toEqual({ version: 1, recipient: 'codex', messageId: message.id });
  expect(readFileSync(hint, 'utf8')).not.toContain('must never occur');
  callback();
  expect(readdirSync(drop)).toEqual([name]);
  expect(client.errors).toEqual([]);
});

test.each(['dangling-symlink', 'directory', 'malformed', 'wrong-id', 'wrong-recipient'])('an existing %s final is preserved and reported instead of adopted', (kind) => {
  const { root, drop } = fixture();
  const message = send(root);
  const final = join(drop, finalName(root, message.id));
  if (kind === 'dangling-symlink') symlinkSync('absent-target', final);
  else if (kind === 'directory') mkdirSync(final);
  else if (kind === 'malformed') writeFileSync(final, '{ invalid');
  else writeFileSync(final, JSON.stringify({ version: 1, recipient: kind === 'wrong-recipient' ? 'claude-code' : 'codex', messageId: kind === 'wrong-id' ? 'ffffffff-ffff-4fff-8fff-ffffffffffff' : message.id }));
  const before = lstatSync(final);
  const client = channel(root, drop);
  client.initialized();
  expect(lstatSync(final).ino).toBe(before.ino);
  expect(readdirSync(drop)).toEqual([finalName(root, message.id)]);
  expect(client.errors).toHaveLength(1);
});

test('an existing valid final is adopted without changing its bytes or inode', () => {
  const { root, drop } = fixture();
  const message = send(root);
  const name = finalName(root, message.id);
  const final = join(drop, name);
  const body = JSON.stringify({ version: 1, recipient: 'codex', messageId: message.id });
  writeFileSync(final, body, { mode: 0o600 });
  const ino = lstatSync(final).ino;
  const client = channel(root, drop);
  client.initialized();
  expect(lstatSync(final).ino).toBe(ino);
  expect(readFileSync(final, 'utf8')).toBe(body);
  expect(readdirSync(drop)).toEqual([name]);
});

test('flushes the newly opened temp before linking and safely adopts a concurrent winner', () => {
  const { root, drop } = fixture();
  const message = send(root);
  const events: string[] = [];
  const winner = JSON.stringify({ version: 1, recipient: 'codex', messageId: message.id });
  const client = channel(root, drop, undefined, { dropFileOps: {
    ...fs,
    fsyncSync(fd: number) { events.push('fsync'); return fs.fsyncSync(fd); },
    linkSync(temp: string, final: string) {
      events.push('link');
      writeFileSync(final, winner, { flag: 'wx', mode: 0o600 });
      return fs.linkSync(temp, final);
    },
  } });
  client.initialized();
  expect(events).toEqual(['fsync', 'link']);
  expect(readdirSync(drop)).toEqual([finalName(root, message.id)]);
  expect(readFileSync(join(drop, finalName(root, message.id)), 'utf8')).toBe(winner);
});

test('exclusive temp creation preserves a pre-existing entry on EEXIST', () => {
  const { root, drop } = fixture();
  send(root);
  const tag = createHash('sha256').update(realpathSync(root)).digest('hex');
  const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const temp = join(drop, `ghub-wake.tmp.${tag}.codex.${token}.tmp`);
  writeFileSync(temp, 'someone else owns this');
  const client = channel(root, drop, undefined, { dropTempToken: () => token });
  client.initialized();
  expect(readFileSync(temp, 'utf8')).toBe('someone else owns this');
  expect(readdirSync(drop)).toHaveLength(1);
  expect(client.errors).toHaveLength(1);
});

test('descriptor comparison preserves a replacement temp after rename-aside', () => {
  const { root, drop } = fixture();
  const message = send(root);
  let replacement = '';
  let moved = '';
  const client = channel(root, drop, undefined, { dropFileOps: {
    ...fs,
    linkSync(temp: string, final: string) {
      fs.linkSync(temp, final);
      moved = `${temp}.aside`;
      renameSync(temp, moved);
      replacement = temp;
      writeFileSync(temp, 'not the opened temp');
    },
  } });
  client.initialized();
  expect(readFileSync(replacement, 'utf8')).toBe('not the opened temp');
  expect(existsSync(moved)).toBe(true);
  expect(existsSync(join(drop, finalName(root, message.id)))).toBe(true);
  expect(client.errors).toHaveLength(1);
});

test('an unlink failure reports once and leaves the attempted temp', () => {
  const { root, drop } = fixture();
  const message = send(root);
  const client = channel(root, drop, undefined, { dropFileOps: {
    ...fs,
    unlinkSync() { throw Object.assign(new Error('test cleanup failure'), { code: 'EACCES' }); },
  } });
  client.initialized();
  expect(existsSync(join(drop, finalName(root, message.id)))).toBe(true);
  expect(readdirSync(drop).filter(name => name.startsWith('ghub-wake.tmp.'))).toHaveLength(1);
  expect(client.errors).toHaveLength(1);
});

test('no callback and no ack produces no hint until a later delivered callback', async () => {
  const { root, drop } = fixture();
  const seed = send(root);
  createStore({ root, actor: 'codex', peers: ['codex', 'claude-code'] }).ackMessage({ messageId: seed.id });
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  const later = send(root);
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(readdirSync(drop)).toEqual([]);
  callback();
  expect(readdirSync(drop)).toEqual([finalName(root, later.id)]);
});

function ack(client: ReturnType<typeof channel>, messageId: string) {
  return client.server.handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'message_ack', arguments: { messageId } } });
}

test('a successful same-connection acknowledgement reconciles other pending mail without pruning the earlier hint', () => {
  const { root, drop } = fixture();
  const first = send(root);
  const client = channel(root, drop);
  client.initialized();
  const next = send(root);
  expect(ack(client, first.id).result.isError).toBeUndefined();
  expect(readdirSync(drop).sort()).toEqual([finalName(root, first.id), finalName(root, next.id)].sort());
});

test('a watcher error leaves earlier hints and disables callbacks and ack until a new connection', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  const watcher = Object.assign(new EventEmitter(), { close() {} });
  const client = channel(root, drop, (_path: string, deliver: () => void) => { callback = deliver; return watcher; });
  client.initialized();
  expect(readdirSync(drop)).toEqual([finalName(root, first.id)]);
  watcher.emit('error', new Error('watcher failed'));
  const next = send(root);
  callback();
  expect(ack(client, first.id).result.isError).toBeUndefined();
  expect(readdirSync(drop)).toEqual([finalName(root, first.id)]);
  expect(client.errors).toHaveLength(1);
  const fresh = channel(root, drop);
  fresh.initialized();
  expect(readdirSync(drop).sort()).toEqual([finalName(root, first.id), finalName(root, next.id)].sort());
});

test('a watcher that cannot arm leaves the connection pull-only without creating hints', () => {
  const { root, drop } = fixture();
  const first = send(root);
  const client = channel(root, drop, () => { throw new Error('cannot arm'); });
  client.initialized();
  const next = send(root);
  expect(ack(client, first.id).result.isError).toBeUndefined();
  expect(readdirSync(drop)).toEqual([]);
  expect(client.errors).toHaveLength(1);
  expect(createStore({ root, actor: 'codex', peers: ['codex', 'claude-code'] }).inbox().map((message: any) => message.id)).toContain(next.id);
});

test('a replaced bound directory disables this connection and a fresh connection can bind the replacement', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  renameSync(drop, `${drop}-old`);
  mkdirSync(drop, { mode: 0o700 });
  const next = send(root);
  callback();
  expect(ack(client, first.id).result.isError).toBeUndefined();
  callback();
  expect(readdirSync(drop)).toEqual([]);
  expect(client.errors).toHaveLength(1);
  const fresh = channel(root, drop);
  fresh.initialized();
  expect(readdirSync(drop)).toEqual([finalName(root, next.id)]);
});

test('a missing or replaced watched messages directory disables drop until a fresh connection', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  renameSync(join(root, 'messages'), join(root, 'old-messages'));
  callback();
  expect(client.errors).toHaveLength(1);
  mkdirSync(join(root, 'messages'), { mode: 0o700 });
  const later = send(root);
  callback();
  expect(readdirSync(drop)).toEqual([finalName(root, first.id)]);
  const fresh = channel(root, drop);
  fresh.initialized();
  expect(readdirSync(drop).sort()).toEqual([finalName(root, first.id), finalName(root, later.id)].sort());
});

test('the watcher does not silently follow a replacement messages directory at the same path', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  renameSync(join(root, 'messages'), join(root, 'old-messages'));
  mkdirSync(join(root, 'messages'), { mode: 0o700 });
  const later = send(root);
  callback();
  expect(client.errors).toHaveLength(1);
  expect(readdirSync(drop)).toEqual([finalName(root, first.id)]);
  const fresh = channel(root, drop);
  fresh.initialized();
  expect(readdirSync(drop).sort()).toEqual([finalName(root, first.id), finalName(root, later.id)].sort());
});

test('unsupported hard links disable future attempts on the same connection', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  let links = 0;
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  }, { dropFileOps: { ...fs, linkSync() { links++; throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); } } });
  client.initialized();
  send(root);
  callback();
  ack(client, first.id);
  callback();
  expect(links).toBe(1);
  expect(client.errors).toHaveLength(1);
  expect(readdirSync(drop)).toEqual([]);
});

test('the per-store and recipient threshold stops further installs without deleting existing hints', () => {
  const { root, drop } = fixture();
  const message = send(root);
  const tag = createHash('sha256').update(realpathSync(root)).digest('hex');
  for (let i = 0; i < 1000; i++) {
    const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
    writeFileSync(join(drop, `ghub-wake.${tag}.codex.${id}.json`), '{}');
  }
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  callback();
  expect(readdirSync(drop)).toHaveLength(1000);
  expect(existsSync(join(drop, finalName(root, message.id)))).toBe(false);
  expect(client.errors).toHaveLength(1);
});

async function raceProducers(root: string, drop: string, messages: any[]) {
  const barrier = new SharedArrayBuffer(4);
  const module = new URL('../../../tools/ghub-mcp-wake.mjs', import.meta.url).href;
  const workerSource = `
    const fs = require('node:fs');
    const { workerData, parentPort } = require('node:worker_threads');
    (async () => {
      const { bindDropDirectory, createDropWakePublisher } = await import(workerData.module);
      const shared = new Int32Array(workerData.barrier);
      const diagnostics = [];
      const ops = { ...fs, linkSync(temp, final) {
        Atomics.add(shared, 0, 1); Atomics.notify(shared, 0);
        while (Atomics.load(shared, 0) < 2) {
          if (Atomics.wait(shared, 0, 1, 5000) === 'timed-out') throw new Error('race barrier timed out');
        }
        return fs.linkSync(temp, final);
      } };
      createDropWakePublisher({ binding: bindDropDirectory(workerData.root, workerData.drop),
        inbox: () => [workerData.message], onError: error => diagnostics.push(error.message), fileOps: ops })();
      parentPort.postMessage({ diagnostics });
    })().catch(error => { throw error; });
  `;
  const workers = messages.map(message => new Worker(workerSource, { eval: true, workerData: { barrier, module, root, drop, message } }));
  return Promise.all(workers.map(worker => new Promise<any>((resolve, reject) => {
    let result: any;
    worker.on('message', value => { result = value; });
    worker.on('error', reject);
    worker.on('exit', code => code === 0 && result ? resolve(result) : reject(new Error(`worker exited ${code} without a result`)));
  })));
}

test('two concurrent producers preserve one final and the losing producer validates the winner before adoption', async () => {
  const { root, drop } = fixture();
  const message = send(root);
  const results = await raceProducers(root, drop, [message, message]);
  const name = finalName(root, message.id);
  expect(readdirSync(drop)).toEqual([name]);
  expect(JSON.parse(readFileSync(join(drop, name), 'utf8'))).toEqual({ version: 1, recipient: 'codex', messageId: message.id });
  expect(results.flatMap(result => result.diagnostics)).toContain('existing drop hint was preserved and adopted by convention');
}, 15000);

test('concurrent producers can exceed the soft threshold after both count the same directory', async () => {
  const { root, drop } = fixture();
  const messages = [send(root), send(root)];
  const tag = createHash('sha256').update(realpathSync(root)).digest('hex');
  for (let i = 0; i < 999; i++) {
    const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
    writeFileSync(join(drop, `ghub-wake.${tag}.codex.${id}.json`), '{}');
  }
  await raceProducers(root, drop, messages);
  expect(readdirSync(drop)).toHaveLength(1001);
  for (const message of messages) expect(existsSync(join(drop, finalName(root, message.id)))).toBe(true);
}, 15000);

test('a bound directory that becomes group-writable disables later installs', () => {
  const { root, drop } = fixture();
  const first = send(root);
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  chmodSync(drop, 0o770);
  const later = send(root);
  callback();
  chmodSync(drop, 0o700);
  callback();
  expect(existsSync(join(drop, finalName(root, first.id)))).toBe(true);
  expect(existsSync(join(drop, finalName(root, later.id)))).toBe(false);
  expect(client.errors).toHaveLength(1);
});

test('the drop adapter does not widen the wake recipient allowlist', () => {
  const { root, drop } = fixture();
  const peers = ['codex', 'observer'];
  createStore({ root, actor: 'codex', peers }).sendMessage({ to: 'observer', body: 'still available from the inbox' });
  const errors: string[] = [];
  const server = createMcpServer({ root, actor: 'observer', peers, wakeAdapter: 'drop', wakeDropDir: drop,
    onWakeError: (error: any) => errors.push(error.message),
    watchDirectory: () => Object.assign(new EventEmitter(), { close() {} }),
  });
  cleanup.push(() => server.close());
  server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(readdirSync(drop)).toEqual([]);
  expect(errors).toEqual([]);
  expect(createStore({ root, actor: 'observer', peers }).inbox()).toHaveLength(1);
});

test('pre-existing unrelated final hints are preserved and reported once', () => {
  const { root, drop } = fixture();
  const seed = send(root);
  createStore({ root, actor: 'codex', peers: ['codex', 'claude-code'] }).ackMessage({ messageId: seed.id });
  const name = `ghub-wake.${'f'.repeat(64)}.codex.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json`;
  writeFileSync(join(drop, name), '{}');
  let callback = () => {};
  const client = channel(root, drop, (_path: string, deliver: () => void) => {
    callback = deliver;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  client.initialized();
  callback();
  expect(readdirSync(drop)).toEqual([name]);
  expect(client.errors).toHaveLength(1);
});
