#!/usr/bin/env node
// ghub-registry-snapshot - write the agent registry to the file the dashboard
// agent view reads (issue #178).
//
// Read-only towards the registry: one `GET /list` over its Unix socket, nothing
// else. The result is written as `{ "agents": [...] }` through a temp file and
// a rename. If the registry cannot be read, the previous file stays untouched
// and the exit code is non-zero: an empty list would be trusted as "no agents".
//
// Usage: node tools/ghub-registry-snapshot.mjs [--socket PATH] [--out PATH]
//   env: GHUB_AGENT_REGISTRY_SOCKET, GHUB_AGENT_REGISTRY (output path)

import { request } from 'node:http';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TIMEOUT_MS = 5000;
const MAX_BYTES = 4 * 1024 * 1024;

/** Agent name from a registry id: the part before the first `@`, `:` or `/`. */
export function agentNameFromId(id) {
  const name = String(id).split(/[@:/]/)[0].trim();
  return name || String(id);
}

/** Pure mapping of the registry `/list` object to dashboard records. */
export function mapRegistry(list, now = new Date()) {
  if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('malformed registry list');
  const stamp = now.toISOString();
  return Object.entries(list).map(([id, entry]) => {
    const e = entry && typeof entry === 'object' ? entry : {};
    const online = e.status === 'online';
    return {
      id,
      name: agentNameFromId(id),
      harness: typeof e.harness === 'string' ? e.harness : null,
      online,
      working_directory: typeof e.cwd === 'string' ? e.cwd : null,
      last_seen: online ? stamp : null,
    };
  });
}

/** GET /list over the Unix socket. Rejects on any failure. */
export function fetchRegistryList(socketPath) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/list', method: 'GET', headers: { accept: 'application/json' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new Error('response too large')); return; }
        chunks.push(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** Write `data` as JSON to `path` through a temp file in the same directory. */
export function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Snapshot once. Throws before touching `outPath` if the registry is unreadable. */
export async function snapshot({ socketPath, outPath, now = () => new Date(), fetchList = fetchRegistryList }) {
  if (!socketPath) throw new Error('registry socket path is required');
  if (!outPath) throw new Error('output path is required');
  const agents = mapRegistry(await fetchList(socketPath), now());
  writeAtomic(outPath, { agents });
  return agents.length;
}

function parseArgs(argv, env) {
  const opts = { socketPath: env.GHUB_AGENT_REGISTRY_SOCKET, outPath: env.GHUB_AGENT_REGISTRY };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--socket') opts.socketPath = argv[++i];
    else if (argv[i] === '--out') opts.outPath = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  try {
    const count = await snapshot(parseArgs(argv, env));
    console.log(`registry snapshot written: ${count} agents`);
    return 0;
  } catch (error) {
    console.error(`registry snapshot failed: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
