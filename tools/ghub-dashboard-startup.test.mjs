// ghub-dashboard startup tests - the entry point, spawned as a real process.
// Run: node --test tools/ghub-dashboard-startup.test.mjs
//
// Every other dashboard test imports `createDashboardServer`; none of them runs
// the module as a program, so the `if (main)` block that reads the port, rejects
// a bad one, reports a listener that cannot bind, and prints the bound URL was
// untested. These tests spawn `tools/ghub-dashboard.mjs` with an isolated
// environment and a port the OS hands out, so they never take 47820 and never
// depend on another test's leftovers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('./ghub-dashboard.mjs', import.meta.url));
const GRACE_MS = 2_000;

/**
 * An environment that carries nothing the dashboard reads except what each case sets:
 * PATH is needed to start the interpreter, HOME points at an empty temporary directory.
 */
function isolatedEnv(extra) {
  return { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), 'ghub-startup-')), ...extra };
}

/** Resolve with the promise's value, or reject after `ms`, always clearing the timer. */
function withDeadline(promise, ms, describe) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${describe()}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Spawn the entry point and collect its output and exit status.
 * `stop()` sends SIGTERM, escalates to SIGKILL after a grace period, and resolves
 * once the child has been reaped, so no test can leave a server behind.
 */
function runEntry(env, { onStdout, args = [ENTRY], graceMs = GRACE_MS } = {}) {
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let reaped = false;
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      reaped = true;
      resolve({ code, signal, reaped: true });
    });
    // A child that cannot be started never emits 'exit': settle `exited` with the cause
    // instead of crashing the runner with an unhandled 'error' event or timing out.
    child.on('error', (error) => {
      reaped = true;
      resolve({ code: null, signal: null, error, reaped: true });
    });
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (onStdout) onStdout(stdout);
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let escalation;
  return {
    pid: child.pid,
    exited,
    async stop() {
      if (!reaped) {
        child.kill('SIGTERM');
        escalation = setTimeout(() => {
          if (!reaped) child.kill('SIGKILL');
        }, graceMs);
      }
      try {
        return await withDeadline(
          exited,
          Math.max(graceMs * 3, 5_000),
          () => 'the child did not exit after SIGTERM/SIGKILL',
        );
      } finally {
        clearTimeout(escalation);
      }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

/**
 * Assert that a child terminated cleanly on SIGTERM (not SIGKILL escalation)
 * and has been reaped by the OS (no live PID remains).
 *
 * No signal handler is installed in `ghub-dashboard.mjs`, so SIGTERM ends the
 * process instead of letting it return a status. `stop()` waits for that exit
 * and escalates to SIGKILL only if the child ignores SIGTERM, so the winning
 * signal names the outcome: SIGTERM means the server stopped on its own,
 * SIGKILL means it had to be killed.
 */
function assertStoppedBySigterm(stopped, pid) {
  assert.equal(stopped.error, undefined, `unexpected spawn error: ${stopped.error?.message}`);
  assert.equal(stopped.code, null, `expected signal termination (code === null), got ${JSON.stringify(stopped)}`);
  assert.equal(
    stopped.signal,
    'SIGTERM',
    `expected termination by SIGTERM, got signal ${stopped.signal} (${JSON.stringify(stopped)})`,
  );
  assert.equal(stopped.reaped, true, `expected child to be reaped, got ${JSON.stringify(stopped)}`);
  assert.ok(Number.isInteger(pid) && pid > 0, `expected a valid child pid, got ${pid}`);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('a port outside the valid range is reported and exits 1 without listening', async () => {
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '99999' });
  const run = runEntry(env);
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1);
    assert.match(run.stderr, /invalid port/);
    assert.equal(run.stdout, '', 'a rejected port must not print a listening URL');
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

test('a loopback port that is already taken is reported and exits 1', async () => {
  const blocker = createServer();
  const port = await new Promise((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port));
  });
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: String(port) });
  const run = runEntry(env);
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1);
    assert.match(run.stderr, /could not start on loopback/);
    assert.equal(run.stdout, '', 'a failed bind must not print a listening URL');
  } finally {
    await run.stop();
    await new Promise((resolve) => blocker.close(resolve));
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

test('port 0 prints the port the OS bound, keeps serving, and SIGTERM ends it', async () => {
  let resolveUrl;
  const url = new Promise((resolve) => { resolveUrl = resolve; });
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
  const run = runEntry(env, {
    onStdout(text) {
      const found = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(text);
      if (found) resolveUrl(found[0]);
    },
  });
  try {
    const printed = await withDeadline(url, 10_000, () => `no URL printed; stdout=${JSON.stringify(run.stdout)} stderr=${JSON.stringify(run.stderr)}`);
    assert.match(printed, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const port = Number(printed.slice('http://127.0.0.1:'.length, -1));
    assert.ok(port > 0 && port <= 65535, `expected a bound port, got ${port}`);

    // A foreground server: printing its URL must not mean it has already exited.
    // Wait a real interval (the race is decided by the timer, never by an
    // already-settled promise), then require that the child has not exited.
    const stillRunning = await Promise.race([
      run.exited.then((result) => (result.error ? `spawn failed: ${result.error.message}` : 'exited')),
      new Promise((resolve) => setTimeout(() => resolve('running'), 750)),
    ]);
    assert.equal(stillRunning, 'running', `the server did not stay up after printing its URL: ${stillRunning}`);

    // A live process is not a listening server: a program that only prints a URL and
    // waits would pass the check above. Ask the printed address for the health route.
    const response = await fetch(`${printed}api/events`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200, 'the printed URL must answer /api/events with HTTP 200');
    await response.body?.cancel();

    const stopped = await run.stop();
    assertStoppedBySigterm(stopped, run.pid);
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

test('stop assertion rejects a child that ignores SIGTERM and is escalated to SIGKILL', async () => {
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const env = isolatedEnv({});
  const run = runEntry(env, {
    args: ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
    graceMs: 250,
    onStdout(text) {
      if (text.includes('ready')) resolveReady();
    },
  });
  try {
    await withDeadline(ready, 5_000, () => `child did not print ready; stdout=${JSON.stringify(run.stdout)} stderr=${JSON.stringify(run.stderr)}`);
    const stopped = await run.stop();
    assert.equal(stopped.signal, 'SIGKILL');
    assert.equal(stopped.reaped, true);
    assert.throws(() => process.kill(run.pid, 0), { code: 'ESRCH' });
    assert.throws(
      () => assertStoppedBySigterm(stopped, run.pid),
      /expected termination by SIGTERM, got signal SIGKILL/,
    );
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

// A first run commonly fails on the configuration file. An uncaught throw would
// bury the cause in a module stack trace, so the entry point must name it in one
// documented line and exit 1 without printing a URL or (for an invalid regular
// expression) echoing any configured value.
test('a configuration file that cannot be read is reported and exits 1', async () => {
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
  const missing = join(env.HOME, 'absent.json');
  const run = runEntry({ ...env, GHUB_DASHBOARD_CONFIG: missing });
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1);
    assert.match(run.stderr, /^Garden Hub dashboard: the configuration file cannot be read\n/m);
    assert.equal(run.stdout, '', 'a configuration failure must not print a listening URL');
    assert.doesNotMatch(run.stderr, /\n\s+at /, 'the cause must not be reported as a stack trace');
    assert.equal(run.stderr.includes(missing), false, 'the path must not be echoed');
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

test('a configuration file that is not valid JSON or has an invalid entry is reported and exits 1', async () => {
  const cases = [
    { name: 'not JSON', body: '{bad json', pattern: /^Garden Hub dashboard: the configuration file is not valid JSON\n/m },
    { name: 'wrong type', body: JSON.stringify({ agents: 'agent-1' }), pattern: /^Garden Hub dashboard: the configuration file is invalid: agents must be an array of strings\n/m },
    { name: 'bad pattern', body: JSON.stringify({ blockedReasons: ['[unclosed'] }), pattern: /^Garden Hub dashboard: the configuration file is invalid: blockedReasons pattern is not a valid regular expression\n/m },
    { name: 'bad repository', body: JSON.stringify({ repositories: ['not-a-repository'] }), pattern: /^Garden Hub dashboard: the configuration file is invalid: repositories entries must look like "owner\/name"\n/m },
  ];
  for (const testCase of cases) {
    const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
    const path = join(env.HOME, 'dashboard.json');
    writeFileSync(path, testCase.body);
    const run = runEntry({ ...env, GHUB_DASHBOARD_CONFIG: path });
    try {
      const { code } = await withDeadline(run.exited, 10_000, () => `${testCase.name}: the child did not exit`);
      assert.equal(code, 1, testCase.name);
      assert.match(run.stderr, testCase.pattern, testCase.name);
      assert.equal(run.stdout, '', `${testCase.name}: no listening URL may be printed`);
      assert.doesNotMatch(run.stderr, /\n\s+at /, `${testCase.name}: no stack trace`);
      assert.equal(run.stderr.includes('[unclosed'), false, `${testCase.name}: a configured value must not be echoed`);
      assert.equal(run.stderr.includes('not-a-repository'), false, `${testCase.name}: a configured value must not be echoed`);
    } finally {
      await run.stop();
      rmSync(env.HOME, { recursive: true, force: true });
    }
  }
});

// The production peer (#86): the operator names a harness, and the entry point
// starts it once, so a harness that cannot start must fail like any other
// start-up problem — one line, no URL, no stack trace, exit 1 — instead of
// looking like a transient command fault over HTTP later.

test('a transport harness that cannot start is reported and exits 1 without a URL', async () => {
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
  const run = runEntry({ ...env, GHUB_TRANSPORT_HARNESS_CMD: '/nonexistent-harness-for-test --acp' });
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1);
    assert.match(run.stderr, /^Garden Hub dashboard: the transport harness could not start\n/m);
    assert.equal(run.stdout, '', 'a harness failure must not print a listening URL');
    assert.doesNotMatch(run.stderr, /\n\s+at /, 'the cause must not be reported as a stack trace');
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

test('a malformed transport harness command line is reported without echoing it', async () => {
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
  const run = runEntry({
    ...env,
    GHUB_TRANSPORT_HARNESS_CMD: 'hs "--secret-not-to-echo',
  });
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1);
    assert.match(run.stderr, /^Garden Hub dashboard: the transport harness command is invalid\n/m);
    assert.equal(run.stdout, '', 'an invalid command must not print a listening URL');
    assert.equal(run.stderr.includes('secret-not-to-echo'), false, 'the command line must not be echoed');
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

/**
 * Whether the harness at `script` is still running, judged by its own evidence:
 * the script appends a heartbeat to a file on an interval, and a child that was
 * stopped stops appending. The process table is not consulted — `ps` is not
 * available in every sandbox this suite runs in — so the file is the witness.
 */
function heartbeatWrites(marker) {
  try {
    return readFileSync(marker, 'utf8').length;
  } catch {
    return 0;
  }
}

// A start-up failure that is neither a configuration error nor an invalid
// command reaches the `else` branch and is re-thrown, so the process leaves
// with the module stack trace. `createHarnessTransport` has already spawned the
// child by then: the harness must be stopped before the error escapes, or a
// child started for a server that was never built outlives the failure.
test('a start-up failure after the harness started does not leave the child behind', async () => {
  const env = isolatedEnv({ GHUB_DASHBOARD_PORT: '0' });
  const script = join(env.HOME, 'idle-harness.mjs');
  const marker = join(env.HOME, 'harness-heartbeat');
  // A harness that reports its own liveness: if it outlives the failed start it
  // keeps appending, so a stopped child is visible as a file that stops growing.
  writeFileSync(script, `
import { appendFileSync } from 'node:fs';
const marker = process.argv[2];
appendFileSync(marker, 'x');
setInterval(() => appendFileSync(marker, 'x'), 20);
process.stdin.resume();
`.trim(), 'utf8');
  const run = runEntry({
    ...env,
    GHUB_TRANSPORT_HARNESS_CMD: `"${process.execPath}" "${script}" "${marker}"`,
    // An enabled command type outside the known set is rejected by the
    // transport host, which is neither a DashboardConfigError nor an
    // invalid-command: exactly the re-thrown case.
    GHUB_TRANSPORT_COMMANDS: 'not-a-command-type',
  });
  try {
    const { code } = await withDeadline(run.exited, 10_000, () => 'the child did not exit');
    assert.equal(code, 1, 'a re-thrown start-up failure exits 1');
    assert.equal(run.stdout, '', 'a failed start must not print a listening URL');
    // The failed start stops the child, so its heartbeats stop. Give a
    // surviving child long enough to add several more, then require none.
    const settled = heartbeatWrites(marker);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      heartbeatWrites(marker),
      settled,
      'the harness child must not outlive the failed start',
    );
  } finally {
    await run.stop();
    rmSync(env.HOME, { recursive: true, force: true });
  }
});
