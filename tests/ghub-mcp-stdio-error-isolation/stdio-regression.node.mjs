import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER = fileURLToPath(new URL('../../tools/ghub-mcp-server.mjs', import.meta.url));

function stateRoot() {
  return mkdtempSync(join(tmpdir(), 'mcp-stdio-fixture-'));
}

function runInjectedStdio(requests) {
  const program = `
    import { runStdio } from ${JSON.stringify(pathToFileURL(SERVER).href)};
    runStdio({
      handle(request) {
        if (request.method === 'throw') throw new Error('PRIVATE_ERROR_SENTINEL');
        if (request.method === 'reject') return Promise.reject(new Error('PRIVATE_ERROR_SENTINEL'));
        if (!Object.hasOwn(request, 'id')) return undefined;
        const response = { jsonrpc: '2.0', id: request.id, result: 'ok' };
        if (request.method === 'slow') return new Promise(resolve => setTimeout(() => resolve(response), 25));
        return response;
      },
      close() {},
    });
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    input: `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`,
    encoding: 'utf8',
    timeout: 5000,
  });
}

function checkedStdioReplies(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout + run.stderr, /PRIVATE_(?:ERROR|PARAMETER)_SENTINEL/);
  return run.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function assertGenericError(reply, id) {
  assert.equal(reply.id, id);
  assert.deepEqual(reply.error, { code: -32603, message: 'Internal error' });
}

test('MCP-005: malformed initialize does not suppress batch neighbors', () => {
  const root = stateRoot();
  const requests = [
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: {
        clientInfo: { name: { toString: null, valueOf: null, marker: 'PRIVATE_PARAMETER_SENTINEL' } },
      } },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    ],
    { jsonrpc: '2.0', id: 4, method: 'tools/list' },
  ];
  const run = spawnSync(process.execPath, [SERVER], {
    input: `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`,
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      GHUB_MCP_ACTOR: 'fixture-actor',
      GHUB_MCP_PEERS: 'fixture-actor,fixture-peer',
      GHUB_MCP_STATE_DIR: root,
      GHUB_MCP_WAKE_ADAPTER: 'auto',
      GHUB_MCP_WAKE_DROP_DIR: '',
    },
  });
  const replies = checkedStdioReplies(run);
  const ids = replies.map((reply) => reply.id);
  assert.deepEqual([...ids].sort(), [1, 2, 3, 4]);
  assert.ok(ids.indexOf(1) < ids.indexOf(2) && ids.indexOf(2) < ids.indexOf(3));
  assertGenericError(replies.find((reply) => reply.id === 2), 2);
});

for (const [name, method] of [['synchronous', 'throw'], ['asynchronous', 'reject']]) {
  test(`MCP-00${method === 'throw' ? '6' : '7'}: ${name} handler errors preserve ordered batch replies and notification silence`, () => {
    const run = runInjectedStdio([[
      { jsonrpc: '2.0', id: 1, method: 'slow' },
      { jsonrpc: '2.0', id: 2, method, params: { marker: 'PRIVATE_PARAMETER_SENTINEL' } },
      { jsonrpc: '2.0', method },
      { jsonrpc: '2.0', id: 3, method: 'fast' },
    ]]);
    const replies = checkedStdioReplies(run);
    assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3]);
    assertGenericError(replies[1], 2);
  });

  test(`MCP-008 ${name}: single handler failures leave the transport responsive`, () => {
    const run = runInjectedStdio([
      { jsonrpc: '2.0', method },
      { jsonrpc: '2.0', id: 1, method, params: { marker: 'PRIVATE_PARAMETER_SENTINEL' } },
      { jsonrpc: '2.0', id: 2, method: 'fast' },
    ]);
    const replies = checkedStdioReplies(run);
    assert.deepEqual(replies.map((reply) => reply.id).sort(), [1, 2]);
    assertGenericError(replies.find((reply) => reply.id === 1), 1);
  });
}
