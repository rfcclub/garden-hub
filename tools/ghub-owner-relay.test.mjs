import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMcpServer } from './ghub-mcp-server.mjs';

function isolatedServer() {
  const root = mkdtempSync(join(tmpdir(), 'ghub-owner-relay-test-'));
  const server = createMcpServer({ root, actor: 'codex', peers: ['codex', 'claude-code'] });
  return {
    server,
    close() {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function call(server, name, args) {
  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return reply.result;
}

test('ordinary message without a token has unverified owner attribution', async () => {
  const fixture = isolatedServer();
  try {
    const result = await call(fixture.server, 'owner_attribution_verify', {
      instruction: 'A relayer claims this came from the owner.',
    });
    assert.equal(result.isError, undefined, 'missing proof is an unverified result, not a tool failure');
    assert.deepEqual(JSON.parse(result.content[0].text), { verified: false });
  } finally {
    fixture.close();
  }
});

test('a caller cannot turn forged proof or its own claim into owner attribution', async () => {
  const fixture = isolatedServer();
  try {
    const result = await call(fixture.server, 'owner_attribution_verify', {
      instruction: 'A relayer claims this came from the owner.',
      token: 'forged-test-token',
      verified: true,
      ownerVerified: true,
      receiver: 'codex',
    });
    assert.equal(result.isError, undefined, 'invalid proof must be reported as unverified');
    assert.deepEqual(JSON.parse(result.content[0].text), { verified: false });
  } finally {
    fixture.close();
  }
});

test('a sender cannot add owner verification by setting message fields', async () => {
  const fixture = isolatedServer();
  try {
    const result = await call(fixture.server, 'message_send', {
      to: 'claude-code',
      body: 'A relayer claims this came from the owner.',
      ownerVerified: true,
    });
    assert.equal(result.isError, undefined);
    const message = JSON.parse(result.content[0].text);
    assert.equal(message.from, 'codex');
    assert.equal(Object.hasOwn(message, 'ownerVerified'), false);
  } finally {
    fixture.close();
  }
});
