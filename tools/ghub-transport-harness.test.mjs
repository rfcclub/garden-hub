// The production owner of the transport peer (issue #86).
// Run: node --test tools/ghub-transport-harness.test.mjs
//
// These tests start a real child process that speaks ACP over stdin/stdout, so
// the peer under test is the one the dashboard uses in production, not a
// replay: only the harness program itself is a fixture. The dashboard routes
// are reached over a Unix socket (the transport tests' pattern) so the suite
// does not need a loopback listener.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { TransportError } from './ghub-transport.mjs';
import {
  MAX_STDIO_LINE_BYTES, createHarnessTransport, createStdioPeer, splitCommandLine,
} from './ghub-transport-harness.mjs';
import { createDashboardServer } from './ghub-dashboard.mjs';

const TOKEN = 'fixture-transport-token';
const HOST = '127.0.0.1:7000';
const ORIGIN = `http://${HOST}`;
const NOW = new Date('2026-12-16T10:00:00.000Z');

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ght-harness-${name}-`));
}

// macOS keeps a Unix socket path under 104 bytes (sun_path), so a long TMPDIR must fall back to a short root (#169).
const SOCKET_PATH_MAX_BYTES = 90;
function socketDirFor() {
  const dir = tmpdirFor('sock');
  if (Buffer.byteLength(join(dir, 's')) <= SOCKET_PATH_MAX_BYTES) return dir;
  rmSync(dir, { recursive: true, force: true });
  return mkdtempSync(join(existsSync('/tmp') ? '/tmp' : tmpdir(), 'ght-'));
}

// A harness program: the smallest thing that speaks ACP well enough for the
// adapter to handshake, run a prompt turn, and ask one permission question.
// Every message is one line, exactly as the peer reads it.
const HARNESS_SOURCE = `
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const pending = new Map();
let questionSeq = 0;
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\\n');
  while (index !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() !== '') handle(JSON.parse(line));
    index = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
function handle(message) {
  if (message.method === undefined) {
    // A response to the harness's own permission request.
    const resolve = pending.get(message.id);
    if (resolve) { pending.delete(message.id); resolve(message.result); }
    return;
  }
  if (message.id === undefined) return; // a notification from the hub
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: {} });
  } else if (message.method === 'session/new') {
    reply({ sessionId: 'sess-harness' });
  } else if (message.method === 'session/prompt') {
    if (message.params && message.params.ask === true) {
      questionSeq += 1;
      const id = 9000 + questionSeq;
      // The turn does not complete until the hub answers the harness's own
      // request: that is exactly the wait an unanswerable card creates.
      pending.set(id, () => { reply({ stopReason: 'end_turn' }); });
      send({
        jsonrpc: '2.0', id, method: 'session/request_permission',
        params: {
          sessionId: 'sess-harness',
          toolCall: { toolCallId: 'call-h1', title: 'Run a command' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    reply({ stopReason: 'end_turn' });
  } else {
    reply({});
  }
}
`;

function harnessScript(name = 'harness') {
  const dir = tmpdirFor(name);
  const path = join(dir, 'fake-harness.mjs');
  writeFileSync(path, HARNESS_SOURCE, 'utf8');
  return { dir, path };
}

function harnessEnv(scriptPath, extra = {}) {
  return {
    ...process.env,
    GHUB_TRANSPORT_HARNESS_CMD: `"${process.execPath}" "${scriptPath}"`,
    ...extra,
  };
}

function http(socketPath, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { host: HOST, ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`no response to ${method} ${path}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function startServer(options) {
  const server = createDashboardServer(options);
  const socketPath = join(socketDirFor(), 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return { socketPath, close: () => new Promise((resolve) => server.close(resolve)) };
}

function authorizedHeaders(extra = {}) {
  return { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, ...extra };
}

// --- the command line -------------------------------------------------------

test('HARNESS-1: a command line splits into argv with quotes and escapes', () => {
  assert.deepEqual(splitCommandLine('node tools/harness.mjs'), {
    command: 'node', args: ['tools/harness.mjs'],
  });
  assert.deepEqual(splitCommandLine('  node   --flag  a  '), {
    command: 'node', args: ['--flag', 'a'],
  });
  assert.deepEqual(splitCommandLine('"/opt/My Node/bin/node" --x'), {
    command: '/opt/My Node/bin/node', args: ['--x'],
  });
  assert.deepEqual(splitCommandLine("hs '--name=a b'"), { command: 'hs', args: ['--name=a b'] });
  assert.deepEqual(splitCommandLine('hs "a \\"b\\""'), { command: 'hs', args: ['a "b"'] });
  assert.deepEqual(splitCommandLine('hs a\\ b'), { command: 'hs', args: ['a b'] });
});

test('HARNESS-2: a malformed command line is refused instead of guessed', () => {
  for (const [value, code] of [
    ['', 'invalid-command'],
    ['   ', 'invalid-command'],
    ['hs "unterminated', 'invalid-command'],
    ['hs   \'open', 'invalid-command'],
  ]) {
    assert.throws(
      () => splitCommandLine(value),
      (error) => error instanceof TransportError && error.code === code,
      `expected ${JSON.stringify(value)} to be refused`,
    );
  }
});

// --- the stdio peer ---------------------------------------------------------

test('HARNESS-3: the peer completes a request/response round trip and refuses after close', async () => {
  const { path } = harnessScript('roundtrip');
  const peer = createStdioPeer({ command: process.execPath, args: [path] });
  try {
    assert.deepEqual(await peer.request('initialize', { protocolVersion: 1 }), {
      protocolVersion: 1, agentCapabilities: {},
    });
    assert.deepEqual(await peer.request('session/new', {}), { sessionId: 'sess-harness' });
  } finally {
    peer.close();
  }
  assert.equal(peer.closed, true);
  await assert.rejects(
    () => peer.request('session/new', {}),
    (error) => error instanceof TransportError && error.code === 'peer-closed',
  );
});

test('HARNESS-4: a harness that exits rejects the requests it never answered', async () => {
  const { path } = harnessScript('exit');
  // A program that exits immediately is a harness that never answers: every
  // outstanding request must be refused, not left pending forever.
  const peer = createStdioPeer({ command: process.execPath, args: ['-e', 'process.exit(0)'] });
  await assert.rejects(
    () => peer.request('initialize', {}),
    (error) => error instanceof TransportError && error.code === 'peer-closed',
  );
  assert.equal(peer.closed, true);
  peer.close(); // idempotent
  assert.ok(path);
});

test('HARNESS-5: a line beyond the bound closes the peer instead of buffering it', async () => {
  const peer = createStdioPeer({
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(4096))"],
    maxLineBytes: 1024,
  });
  const closed = new Promise((resolve) => peer.onClose(resolve));
  await closed;
  assert.equal(peer.closed, true);
  assert.ok(MAX_STDIO_LINE_BYTES > 1024, 'the default bound is the one the peer would otherwise use');
});

// A fake harness that stays open: nothing it is sent ends the peer, so a test
// observing `closed` is observing the peer's own decision and not a child that
// happened to exit. `stdout` is fed by the test.
function fakeChild({ backpressure = false } = {}) {
  const stdin = new EventEmitter();
  stdin.destroyed = false;
  stdin.writableEnded = false;
  stdin.written = [];
  stdin.write = (text) => {
    stdin.written.push(text);
    return !backpressure;
  };
  stdin.end = () => { stdin.writableEnded = true; };
  const stdout = new PassThrough();
  stdout.setEncoding('utf8');
  const child = new EventEmitter();
  child.stdin = stdin;
  child.stdout = stdout;
  child.kill = () => true;
  return child;
}

test('HARNESS-5b: a complete line past the bound closes the peer, not only a partial one', async () => {
  // A line that arrives with its newline is a whole message, so the leftover
  // check alone would hand it straight to JSON.parse. The child stays open, so
  // a peer that accepts the message is not closed by anything else and the
  // assertion below is about the bound, not about an exiting harness.
  const child = fakeChild();
  const peer = createStdioPeer({ command: 'harness', spawn: () => child, maxLineBytes: 1024 });
  try {
    const answer = peer.request('initialize', { protocolVersion: 1 });
    const tooLong = JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'x'.repeat(4096) });
    child.stdout.write(`${tooLong}\n`);
    await assert.rejects(
      () => answer,
      (error) => error instanceof TransportError && error.code === 'peer-closed',
      'the over-bound message must not answer a request',
    );
    assert.equal(peer.closed, true, 'a complete over-bound line is a broken transport');
  } finally {
    peer.close();
  }
});

test('HARNESS-5c: a complete line at the bound is still a message', async () => {
  // The bound is a ceiling, not a margin: a message exactly at it is delivered.
  const child = fakeChild();
  const peer = createStdioPeer({ command: 'harness', spawn: () => child, maxLineBytes: 1024 });
  try {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'x' });
    const padded = `${line}${' '.repeat(1024 - Buffer.byteLength(line, 'utf8'))}`;
    assert.equal(Buffer.byteLength(padded, 'utf8'), 1024);
    const answer = peer.request('initialize', { protocolVersion: 1 });
    child.stdout.write(`${padded}\n`);
    assert.equal(await answer, 'x', 'the padded message is still that message');
    assert.equal(peer.closed, false, 'a line at the bound does not close the peer');
  } finally {
    peer.close();
  }
});

test('HARNESS-5d: a write that reports backpressure is not a closed peer', async () => {
  // `write` returns false when the child's pipe is above its high-water mark,
  // not when the peer is gone: the bytes are already accepted and flush on
  // 'drain'. Treating that as a lost child would spuriously fail live requests.
  const child = fakeChild({ backpressure: true });
  const peer = createStdioPeer({ command: 'harness', spawn: () => child });
  try {
    const answer = peer.request('initialize', { protocolVersion: 1 });
    // The request is in flight, not rejected: backpressure is flow control.
    assert.equal(peer.closed, false);
    assert.equal(child.stdin.written.length, 1, 'the bytes were accepted by the pipe');
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })}\n`);
    assert.deepEqual(await answer, { ok: true });
    assert.equal(peer.closed, false);
  } finally {
    peer.close();
  }
});

test('HARNESS-5e: a stdout stream error closes the peer and rejects its requests', async () => {
  // A broken pipe surfaces as an `error` on the stdout stream, not only on the
  // child. Without a listener the emission throws out of the peer and the
  // outstanding request is never settled, so the peer must treat it as an end.
  const child = fakeChild();
  const peer = createStdioPeer({ command: 'harness', spawn: () => child });
  try {
    const answer = peer.request('initialize', { protocolVersion: 1 });
    child.stdout.emit('error', new Error('EPIPE'));
    await assert.rejects(
      () => answer,
      (error) => error instanceof TransportError && error.code === 'peer-closed',
    );
    assert.equal(peer.closed, true, 'a broken stdout stream is a harness that went away');
  } finally {
    peer.close();
  }
});

test('HARNESS-6: the peer refuses the adapter-shaped arguments it cannot honour', () => {
  assert.throws(() => createStdioPeer({ command: '' }), (error) => error.code === 'invalid-adapter');
  assert.throws(
    () => createStdioPeer({ command: 'node', maxLineBytes: 0 }),
    (error) => error.code === 'invalid-adapter',
  );
});

// --- the production owner ---------------------------------------------------

test('HARNESS-7: no configured harness is no peer, not an error', () => {
  assert.equal(createHarnessTransport({ env: {} }), null);
  assert.equal(createHarnessTransport({ env: { GHUB_TRANSPORT_HARNESS_CMD: '   ' } }), null);
});

test('HARNESS-8: a configured harness owns one started adapter over one child', async () => {
  const { path } = harnessScript('owner');
  const transport = createHarnessTransport({ env: harnessEnv(path), now: () => NOW });
  assert.ok(transport, 'a named harness is a peer');
  try {
    assert.equal(transport.command, process.execPath);
    assert.deepEqual(transport.args, [path]);
    const started = await transport.adapter.start();
    assert.equal(started.protocolVersion, 1);
    assert.equal(transport.adapter.diagnostics().status, 'ready');
    assert.deepEqual(await transport.adapter.request('session/new', {}), { sessionId: 'sess-harness' });
  } finally {
    transport.peer.close();
  }
});

test('HARNESS-9: a permission question reaches the hub through the real child and is answered', async () => {
  const { path } = harnessScript('question');
  const transport = createHarnessTransport({ env: harnessEnv(path), now: () => NOW });
  assert.ok(transport);
  try {
    await transport.adapter.start();
    await transport.adapter.request('session/new', {});
    const turn = transport.adapter.request('session/prompt', { sessionId: 'sess-harness', ask: true });
    // The harness asked on its own initiative; the hub holds the question.
    for (let attempt = 0; attempt < 100 && transport.adapter.pendingQuestions().length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const [question] = transport.adapter.pendingQuestions();
    assert.ok(question, 'the question the child asked is pending');
    assert.equal(question.kind, 'permission');
    assert.equal(question.toolCallId, 'call-h1');
    assert.deepEqual(question.options.map((option) => option.optionId), ['allow-once', 'reject-once']);

    assert.deepEqual(transport.adapter.answerQuestion(question.id, 'allow-once'), {
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    assert.deepEqual(await turn, { stopReason: 'end_turn' });
    assert.deepEqual(transport.adapter.pendingQuestions(), [], 'the question left with its turn');
  } finally {
    transport.peer.close();
  }
});

// --- the routes, over the peer the CLI builds -------------------------------

test('HARNESS-10: an operator-enabled prompt command answers 200 through the started harness', async () => {
  const { path } = harnessScript('route');
  const transport = createHarnessTransport({ env: harnessEnv(path), now: () => NOW });
  assert.ok(transport);
  await transport.adapter.start();
  const running = await startServer({
    sessionToken: TOKEN,
    transportAdapter: transport.adapter,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-prompt'],
    now: () => NOW,
  });
  try {
    const capabilities = await http(running.socketPath, '/api/transport/capabilities', {
      headers: authorizedHeaders(),
    });
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.body.commands['session-prompt'], 'available');
    assert.equal(capabilities.body.commands['session-answer'], 'available-but-disabled');

    const response = await http(running.socketPath, '/api/transport/commands', {
      method: 'POST',
      headers: authorizedHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ commandId: 'cmd-h-1', type: 'session-prompt', params: { sessionId: 'sess-harness' } }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.source, 'available');
    assert.equal(response.body.receipt.command_id, 'cmd-h-1');
    assert.deepEqual(response.body.receipt.outcome, { stopReason: 'end_turn' });
  } finally {
    await running.close();
    transport.peer.close();
  }
});

test('HARNESS-11: without a peer the capability read says unreachable and the command names the missing component', async () => {
  const running = await startServer({
    sessionToken: TOKEN,
    transportStateDir: tmpdirFor('state'),
    transportCommands: ['session-prompt', 'session-cancel', 'session-answer'],
    now: () => NOW,
  });
  try {
    const capabilities = await http(running.socketPath, '/api/transport/capabilities', {
      headers: authorizedHeaders(),
    });
    assert.equal(capabilities.status, 200);
    assert.deepEqual(capabilities.body.commands, {
      'session-prompt': 'unsupported',
      'session-cancel': 'unsupported',
      'session-answer': 'unsupported',
      'session-start': 'unsupported',
      'session-resume': 'unsupported',
    });

    const questions = await http(running.socketPath, '/api/transport/questions', {
      headers: authorizedHeaders(),
    });
    assert.deepEqual(questions.body, {
      source: 'unavailable', questions: [], dropped: 0, incomplete_reasons: [],
    });

    for (const type of ['session-prompt', 'session-cancel', 'session-answer']) {
      const response = await http(running.socketPath, '/api/transport/commands', {
        method: 'POST',
        headers: authorizedHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ commandId: `cmd-nope-${type}`, type, params: {} }),
      });
      assert.equal(response.status, 503, `${type} is refused without a peer`);
      assert.match(response.body.error, /no transport peer/i, `${type} names the missing component`);
    }
  } finally {
    await running.close();
  }
});

test('HARNESS-12: a long TMPDIR still yields a bindable short socket path', async () => {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), 'socket-regression-'));
  const longTmp = join(root, 'x'.repeat(80));
  mkdirSync(longTmp);
  process.env.TMPDIR = longTmp;
  let running;
  try {
    running = await startServer({
      sessionToken: TOKEN,
      transportStateDir: tmpdirFor('state'),
      transportCommands: ['session-prompt'],
      now: () => NOW,
    });
    assert.ok(Buffer.byteLength(running.socketPath) <= 90, `socket path is short: ${running.socketPath}`);
    const capabilities = await http(running.socketPath, '/api/transport/capabilities', {
      headers: authorizedHeaders(),
    });
    assert.equal(capabilities.status, 200);
  } finally {
    if (running) {
      await running.close();
      rmSync(join(running.socketPath, '..'), { recursive: true, force: true });
    }
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
