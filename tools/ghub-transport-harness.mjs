// ghub-transport-harness - the production owner of the transport peer (#86).
//
// The seam (#23) and its first adapter, ACP (#47), are real and tested, but
// nothing outside a test constructed the peer they need: `createAcpAdapter`
// was referenced only by its own definition and the two transport test files.
// A command type an operator enabled therefore answered
// `503 Transport adapter unavailable`, which reads like a transient fault
// rather than "this host has no peer at all".
//
// This module is the missing owner, and it is deliberately small. It starts
// one harness process named by the operator out of band
// (`GHUB_TRANSPORT_HARNESS_CMD`), speaks ACP's newline-delimited JSON-RPC over
// its stdin/stdout through the same peer shape the replay peer substitutes,
// and hands the resulting adapter to the dashboard server.
//
// What it does not do is choose a harness runtime. #7 closed without running
// its POC, so there is no evaluation result to build on; the operator names
// the command, and an unset variable means no peer. That absence is what the
// host now discloses instead of pretending a command might work.
//
// A harness is a child process, so every ending has to reach the hub: a child
// that exits, a request that never came back, a malformed line. A failure is
// reported once, through `onClose`, and every outstanding request is rejected
// rather than left hanging.

import { spawn as spawnChild } from 'node:child_process';
import { createAcpAdapter } from './ghub-transport-acp.mjs';
import { TransportError } from './ghub-transport.mjs';

// A single JSON-RPC message is a line on the wire. The bound is on the bytes
// the hub is willing to buffer for one message, not on a character count: a
// harness that streams an unbounded line would otherwise grow the reader's
// buffer for as long as it kept writing. An over-limit line is a broken
// transport, not a message the hub may drop silently, so the peer closes.
export const MAX_STDIO_LINE_BYTES = 1024 * 1024;

/**
 * Split a command line into argv. Whitespace separates arguments; single and
 * double quotes group them, and a backslash escapes the next character outside
 * single quotes. An unterminated quote is an error, not a guess: a mistyped
 * command must fail at start-up rather than run something else.
 */
export function splitCommandLine(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TransportError('invalid-command', 'Harness command is empty');
  }
  const argv = [];
  let current = '';
  let started = false;
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      } else if (character === '\\' && quote === '"' && index + 1 < text.length) {
        index += 1;
        current += text[index];
      } else {
        current += character;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) argv.push(current);
      current = '';
      started = false;
      continue;
    }
    if (character === '\\' && index + 1 < text.length) {
      index += 1;
      current += text[index];
      started = true;
      continue;
    }
    current += character;
    started = true;
  }
  if (quote !== null) throw new TransportError('invalid-command', 'Harness command has an unterminated quote');
  if (started) argv.push(current);
  if (argv.length === 0) throw new TransportError('invalid-command', 'Harness command is empty');
  // The first token is the program. Quoting has already been resolved, so a
  // quoted path may legitimately contain a space; only an empty token cannot
  // name a program.
  if (argv[0].trim() === '') {
    throw new TransportError('invalid-command', 'Harness command must start with a program name');
  }
  return { command: argv[0], args: argv.slice(1) };
}

function errorMessageFor(response) {
  if (response?.error && typeof response.error.message === 'string' && response.error.message.trim() !== '') {
    return response.error.message.trim().slice(0, 200);
  }
  return 'Harness rejected the request';
}

/**
 * Create a peer over a harness's stdin/stdout, matching the shape
 * `createAcpAdapter` needs:
 *
 *   request(method, params) -> Promise<result>
 *   notify(method, params)
 *   onMessage(handler)      - harness notifications
 *   onRequest(handler)      - harness requests; the handler's result is sent back
 *   onClose(handler)        - the harness went away (exits, breaks a line, or closes)
 *   close()                 - ordered shutdown
 */
export function createStdioPeer({
  command,
  args = [],
  env = process.env,
  cwd,
  spawn = spawnChild,
  maxLineBytes = MAX_STDIO_LINE_BYTES,
} = {}) {
  if (typeof command !== 'string' || command.trim() === '') {
    throw new TransportError('invalid-adapter', 'stdio peer needs a harness command');
  }
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new TransportError('invalid-adapter', 'stdio peer needs a positive line bound');
  }

  const child = spawn(command, args, {
    env,
    ...(cwd ? { cwd } : {}),
    // stdin/stdout carry the protocol; stderr is the harness's own log and is
    // inherited so its diagnostics are not swallowed by the hub.
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  const handlers = new Set();
  const requestHandlers = new Set();
  const closeHandlers = new Set();
  const pending = new Map();
  const calls = [];
  let nextId = 1;
  let buffer = '';
  let closed = false;

  function emitClose() {
    if (closed) return;
    closed = true;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new TransportError('peer-closed', `Harness went away before answering ${entry.method}`));
    }
    for (const handler of closeHandlers) handler();
  }

  function write(message) {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try {
      // `write` returns false when the child's pipe is above its high-water
      // mark, not when the peer is gone: the bytes are already accepted and
      // flush on 'drain'. Backpressure is flow control, so it is ignored here
      // and a real end of the child still arrives through 'error', 'exit' or
      // stdout 'end'.
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function reply(id, value) {
    write({ jsonrpc: '2.0', id, result: value });
  }

  function replyError(id, code, message) {
    write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function deliverRequest(message) {
    const [handler] = requestHandlers;
    if (!handler) {
      replyError(message.id, -32601, 'Hub has no handler for this request');
      return;
    }
    Promise.resolve()
      .then(() => handler(message))
      .then(
        (result) => reply(message.id, result === undefined ? null : result),
        (error) => replyError(message.id, -32603, error instanceof Error ? error.message : 'Hub failed the request'),
      );
  }

  function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    // A response is settled by its id; a request carries both an id and a
    // method; anything else with a method is a notification.
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) deliverRequest(message);
      else for (const handler of handlers) handler(message);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error !== undefined) {
      entry.reject(new TransportError('rpc-error', errorMessageFor(message)));
      return;
    }
    entry.resolve(message.result);
  }

  function onLine(line) {
    if (line.trim() === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // The wire shape is the contract. A line the hub cannot parse means the
      // transport is not ACP, so the adapter's questions would be answered
      // against a stream it never understood; fail closed instead.
      emitClose();
      return;
    }
    handleMessage(message);
  }

  // The stdout stream can fail on its own - Node surfaces a broken pipe as an
  // `error` on the stream, not only on the child - and an unhandled `error`
  // would throw out of the peer while its requests stayed pending. Listen
  // before `setEncoding`/`data` are installed so the stream is never without a
  // handler, and treat the failure like any other end of the harness.
  child.stdout.on('error', emitClose);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      // The bound is on the message, not on what is left over between chunks:
      // a chunk that arrives with its newline contains a whole line already,
      // and handing it to `JSON.parse` without this check would accept a
      // message the bound exists to refuse.
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
        buffer = '';
        emitClose();
        return;
      }
      onLine(line);
      if (closed) return;
      newline = buffer.indexOf('\n');
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
      buffer = '';
      emitClose();
    }
  });
  child.stdout.on('end', emitClose);
  child.on('exit', emitClose);
  child.on('error', emitClose);
  child.stdin.on('error', emitClose);

  return {
    calls,
    get closed() { return closed; },
    request(method, params) {
      if (closed) {
        return Promise.reject(new TransportError('peer-closed', `Harness is gone; cannot send ${method}`));
      }
      const id = nextId;
      nextId += 1;
      calls.push({ kind: 'request', method, params });
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        if (!write({ jsonrpc: '2.0', id, method, params })) {
          pending.delete(id);
          reject(new TransportError('peer-closed', `Harness is gone; cannot send ${method}`));
        }
      });
    },
    notify(method, params) {
      if (closed) return;
      calls.push({ kind: 'notify', method, params });
      write({ jsonrpc: '2.0', method, params });
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onRequest(handler) {
      requestHandlers.add(handler);
      return () => requestHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(new TransportError('peer-closed', `Harness was stopped before answering ${entry.method}`));
      }
      try {
        child.stdin.end();
      } catch {
        /* already gone */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      for (const handler of closeHandlers) handler();
    },
  };
}

/**
 * Read the harness command out of the environment and build the peer and
 * adapter pair the dashboard server passes in as `transportAdapter`.
 *
 * Returns `null` when `GHUB_TRANSPORT_HARNESS_CMD` is unset or blank: no peer
 * is a state the host discloses, not a start-up error. A command that is set
 * but unusable is an error, because an operator who named a harness must not
 * silently get a dashboard that never talks to it.
 */
export function createHarnessTransport({ env = process.env, spawn = spawnChild, now } = {}) {
  const commandLine = env?.GHUB_TRANSPORT_HARNESS_CMD;
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return null;
  const { command, args } = splitCommandLine(commandLine);
  const peer = createStdioPeer({ command, args, env, spawn });
  const adapter = createAcpAdapter({ peer, ...(now === undefined ? {} : { now }) });
  return { peer, adapter, command, args };
}
