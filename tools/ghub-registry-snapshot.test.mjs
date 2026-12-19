// Registry snapshot tool (issue #178).
// Run: node --test tools/ghub-registry-snapshot.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mapRegistry, snapshot, main, writeAtomic } from './ghub-registry-snapshot.mjs';

const NOW = new Date('2026-12-19T12:00:00.000Z');
const dir = () => mkdtempSync(join(tmpdir(), 'ghsnap-'));

function registryServer(body, { status = 200, methods = [] } = {}) {
  const socketPath = join(dir(), 's');
  const server = createServer((req, res) => {
    methods.push(`${req.method} ${req.url}`);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(socketPath, () =>
    resolve({ socketPath, close: () => new Promise((r) => server.close(r)) })));
}

test('maps registry entries to dashboard records', () => {
  const agents = mapRegistry({ 'carin@host1': { harness: 'omp', status: 'online', cwd: '/w/a' } }, NOW);
  assert.deepEqual(agents, [{
    id: 'carin@host1', name: 'carin', harness: 'omp', online: true,
    working_directory: '/w/a', last_seen: NOW.toISOString(),
  }]);
});

test('offline entries are not online and have no last_seen', () => {
  const [a] = mapRegistry({ eve: { harness: 'x', status: 'offline', cwd: '/w' } }, NOW);
  assert.equal(a.online, false);
  assert.equal(a.last_seen, null);
  assert.equal(a.name, 'eve');
});

test('malformed list is rejected', () => {
  assert.throws(() => mapRegistry([], NOW));
  assert.throws(() => mapRegistry(null, NOW));
});

test('snapshot reads over the socket with GET /list only and writes the file', async () => {
  const methods = [];
  const srv = await registryServer({ a: { harness: 'h', status: 'online', cwd: '/c' } }, { methods });
  const outPath = join(dir(), 'registry.json');
  try {
    assert.equal(await snapshot({ socketPath: srv.socketPath, outPath, now: () => NOW }), 1);
  } finally { await srv.close(); }
  assert.deepEqual(methods, ['GET /list']);
  assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).agents[0].id, 'a');
});

test('unreadable registry keeps the old file and exits non-zero', async () => {
  const outPath = join(dir(), 'registry.json');
  writeFileSync(outPath, '{"agents":[{"id":"old"}]}');
  const missing = join(dir(), 'nope');
  assert.equal(await main(['--socket', missing, '--out', outPath], {}), 1);
  assert.equal(readFileSync(outPath, 'utf8'), '{"agents":[{"id":"old"}]}');
  for (const [body, status] of [['not json', 200], ['{}', 500]]) {
    const srv = await registryServer(body, { status });
    try { await assert.rejects(snapshot({ socketPath: srv.socketPath, outPath })); } finally { await srv.close(); }
    assert.equal(readFileSync(outPath, 'utf8'), '{"agents":[{"id":"old"}]}');
  }
});

test('an empty but valid registry writes an empty list', async () => {
  const srv = await registryServer({});
  const outPath = join(dir(), 'registry.json');
  try { await snapshot({ socketPath: srv.socketPath, outPath }); } finally { await srv.close(); }
  assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), { agents: [] });
});

test('write is atomic: temp file renamed, none left, old file replaced whole', () => {
  const d = dir();
  const path = join(d, 'registry.json');
  writeFileSync(path, 'old');
  writeAtomic(path, { agents: [] });
  assert.deepEqual(readdirSync(d), ['registry.json']);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { agents: [] });
});

test('paths come from arguments or environment', async () => {
  const srv = await registryServer({ a: { status: 'online' } });
  const out = join(dir(), 'o.json');
  try {
    assert.equal(await main([], { GHUB_AGENT_REGISTRY_SOCKET: srv.socketPath, GHUB_AGENT_REGISTRY: out }), 0);
  } finally { await srv.close(); }
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).agents.length, 1);
  assert.equal(await main([], {}), 1);
});
