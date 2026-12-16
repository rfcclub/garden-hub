// Teardown for a spawned child process tree plus its temporary directory.
//
// The browser E2E check starts headless Chrome with a throwaway `--user-data-dir`
// and removes it in a `finally`. Signalling only the Chrome parent is not enough:
// helper processes (renderer, GPU, crashpad handler) can outlive it and keep
// writing into the profile directory, so a single `rmSync(..., {recursive:true})`
// races with them and throws ENOTEMPTY. Signal the whole process group, wait for
// it to empty, and only then remove the directory, with bounded retries as a belt.
import { rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

function isGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    // EPERM means the group exists but belongs to someone else; treat as alive.
    return err.code === 'EPERM';
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

// Resolve true once `predicate()` is truthy, false when the deadline passes
// first. The predicate states what the caller is waiting *for* ("the tree is
// empty"), so the deadline is what a caller acts on: a waiter that reports
// success while the condition is still false turns the escalation below into a
// no-op, which is exactly the race this module exists to close.
async function waitUntil(predicate, deadlineMs, pollMs = 25) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await delay(pollMs);
  }
}

/**
 * Stop a spawned child and everything it started, then remove `dir`.
 *
 * The child must be spawned with `detached: true` for the group signal to reach
 * its helpers; without that option only the direct pid is signalled and the
 * caller keeps the old, racy behaviour.
 *
 * @param {{ proc?: import('node:child_process').ChildProcess|null, dir: string,
 *           detached?: boolean, graceMs?: number, rmRetries?: number,
 *           retryDelay?: number }} options
 * @returns {Promise<{signalled: 'none'|'term'|'kill', removed: boolean}>}
 */
export async function teardownChildTree({
  proc = null,
  dir,
  detached = true,
  graceMs = 3000,
  rmRetries = 10,
  retryDelay = 50,
} = {}) {
  const pid = proc?.pid;
  const alive = () => (detached ? isGroupAlive(pid) : isPidAlive(pid));
  const signal = (sig) => (detached ? signalGroup(pid, sig) : signalPid(pid, sig));

  let signalled = 'none';
  if (pid && alive()) {
    signal('SIGTERM');
    signalled = 'term';
    if (!(await waitUntil(() => alive() === false, graceMs))) {
      signal('SIGKILL');
      signalled = 'kill';
      await waitUntil(() => alive() === false, graceMs);
    }
  }

  // Reap the child's exit event so node does not keep it as a live handle.
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  let removed = false;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: rmRetries, retryDelay });
    removed = true;
  } catch {
    removed = false;
  }
  return { signalled, removed };
}
