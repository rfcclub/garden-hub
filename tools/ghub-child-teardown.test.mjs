// Teardown of a spawned child tree must be deterministic, not flaky.
//
// rfcclub/garden-hub#91: the browser E2E check signalled only the Chrome parent
// and then immediately removed the profile directory. Chrome's helpers live in
// the parent's process group; when they outlive the parent they keep writing
// into the profile dir, so the remove races them and throws ENOTEMPTY.
//
// These tests use a stub child whose grandchild keeps writing into the
// directory, so the race is forced on every run instead of waiting for the real
// flake to appear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { teardownChildTree } from './ghub-child-teardown.mjs';

// The stub parent spawns a grandchild that writes into <dir>/churn forever, then
// reports the grandchild's pid on stdout and idles. The caller spawns the stub
// with `detached: true`, so parent and grandchild share one process group.
const CHILD_SCRIPT = `
const { spawn } = require('node:child_process');
const dir = process.argv[1];
const writer = spawn(process.execPath, ['-e', \`
  const { writeFileSync, mkdirSync } = require('node:fs');
  const { join } = require('node:path');
  const dir = process.argv[1];
  let n = 0;
  setInterval(() => {
    try {
      mkdirSync(join(dir, 'churn'), { recursive: true });
      writeFileSync(join(dir, 'churn', 'entry-' + (n++) + '.tmp'), 'x'.repeat(64));
    } catch {}
  }, 5);
  process.stdout.write(String(process.pid));
\`, dir], { stdio: ['ignore', 'pipe', 'ignore'] });
writer.stdout.setEncoding('utf8');
writer.stdout.on('data', (chunk) => { process.stdout.write('grandchild=' + chunk.trim() + '\\n'); });
setInterval(() => {}, 1000);
`;

function alive(pid, group = false) {
  try {
    process.kill(group ? -pid : pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function churnEntries(dir) {
  try {
    return existsSync(join(dir, 'churn')) ? 1 : 0;
  } catch {
    return 0;
  }
}

async function startStub(dir) {
  const proc = spawn(process.execPath, ['-e', CHILD_SCRIPT, dir], {
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
  });
  const grandchildPid = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stub child never reported its grandchild')), 10_000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      const match = /grandchild=(\d+)/.exec(chunk);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  // Wait until the grandchild has actually created the churn directory.
  for (let i = 0; i < 200 && churnEntries(dir) === 0; i++) await delay(10);
  return { proc, grandchildPid };
}

function cleanup(proc, dir) {
  try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* best effort */ }
}

test('TEARDOWN-1: group teardown leaves no child of the tree alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-teardown-'));
  const { proc, grandchildPid } = await startStub(dir);
  try {
    assert.ok(churnEntries(dir) === 1, 'grandchild writer never started');
    assert.ok(alive(grandchildPid), 'grandchild should be running before teardown');

    const result = await teardownChildTree({ proc, dir });

    assert.equal(result.signalled, 'term', 'graceful term should have been enough');
    assert.equal(alive(proc.pid), false, 'child parent survived teardown');
    // This is the assertion the old teardown fails: the grandchild is not the
    // direct child, so signalling only the parent leaves it running.
    assert.equal(alive(grandchildPid), false, 'grandchild survived teardown');
    assert.equal(existsSync(dir), false, 'directory was not removed');
    assert.equal(result.removed, true);
  } finally {
    cleanup(proc, dir);
  }
});

test('TEARDOWN-2: teardown without a child still removes the directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-teardown-'));
  writeFileSync(join(dir, 'sentinel'), 'x');

  const result = await teardownChildTree({ proc: null, dir });

  assert.equal(result.signalled, 'none');
  assert.equal(result.removed, true);
  assert.equal(existsSync(dir), false);
});

test('TEARDOWN-3: a late writer inside the retry window does not defeat removal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-teardown-'));
  // Churn the directory for ~80ms, then stop. The bounded retry window is what
  // lets the removal land; a single unconditional rmSync can throw ENOTEMPTY.
  const churn = spawn(process.execPath, ['-e', `
    const { writeFileSync, mkdirSync } = require('node:fs');
    const { join } = require('node:path');
    const dir = process.argv[1];
    const until = Date.now() + 80;
    let n = 0;
    while (Date.now() < until) {
      mkdirSync(join(dir, 'churn'), { recursive: true });
      writeFileSync(join(dir, 'churn', 'e-' + (n++) + '.tmp'), 'x');
    }
  `, dir], { stdio: 'ignore' });
  await new Promise((resolve) => churn.once('exit', resolve));

  const result = await teardownChildTree({ proc: null, dir, rmRetries: 20, retryDelay: 100 });

  assert.equal(result.removed, true);
  assert.equal(existsSync(dir), false);
});

test('TEARDOWN-4: a non-detached child is signalled by pid, not by group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-teardown-'));
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const result = await teardownChildTree({ proc, dir, detached: false });
    assert.equal(result.signalled, 'term');
    assert.equal(alive(proc.pid), false);
    assert.equal(result.removed, true);
    assert.equal(existsSync(dir), false);
  } finally {
    cleanup(proc, dir);
  }
});

test('TEARDOWN-5: a group that ignores SIGTERM is escalated to SIGKILL, not reported as gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghub-teardown-'));
  // Both the parent and its grandchild hold SIGTERM off, so the graceful path
  // cannot empty the group: only an escalation ends it. With a waiter whose
  // success and failure are swapped, the grace wait returns immediately, the
  // SIGKILL branch never runs, and the teardown reports 'term' while the group
  // is still alive — which is the bug this test exists to catch.
  const script = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const writer = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    process.stdout.write('grandchild=' + writer.pid + '\\n');
    setInterval(() => {}, 1000);
  `;
  const proc = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const grandchildPid = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stub child never reported its grandchild')), 10_000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      const match = /grandchild=(\d+)/.exec(chunk);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  try {
    const result = await teardownChildTree({ proc, dir, graceMs: 400 });

    assert.equal(result.signalled, 'kill', 'a group that outlives the grace period must be escalated');
    assert.equal(alive(proc.pid, true), false, 'the process group survived teardown');
    assert.equal(alive(grandchildPid), false, 'the grandchild survived teardown');
    assert.equal(result.removed, true);
    assert.equal(existsSync(dir), false);
  } finally {
    cleanup(proc, dir);
  }
});
