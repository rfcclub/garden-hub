// The concurrency finding on #37 item 2 / PR #51: the stale-takeover path at
// 7f160ee was rmdir-then-mkdir with nothing serialising reclaimers, so two
// racers could both judge the lock stale and both act on that judgement.
//
// WHAT THIS FILE CAN AND CANNOT PROVE, measured rather than assumed.
// On this host the old script does not overlap in this fixture: it fails
// closed. The second racer's `rm` then `rmdir` lands after the first has
// written its pid, so the rmdir finds a non-empty directory and the run dies
// with "cannot clear the stale lock ... remove it by hand". Measured at
// 7f160ee: 0 of 5 runs produced two intervals, so the overlap assertion below
// is satisfied by the old script as well. It is not by itself evidence of the
// original defect; the process-level measurement recorded in the pull request
// is, and it is not reproduced by this file.
//
// The property that does separate the two scripts is the state the machine is
// left in. Measured, two racers on one stale lock, 6 runs each:
//   7f160ee : 4 of 6 required manual repair ("remove it by hand"),
//             2 of 6 refused cleanly with "another ... run is in progress"
//   patched : 6 of 6 refused cleanly, 0 of 6 required manual repair
// SVC-LOCK-9 asserts that property and is red on the old script. One round
// detects it roughly two times in three, so it runs several rounds and fails
// if any round demands manual repair.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, 'service', 'ghub-service.sh');
const LABEL = 'com.anima.garden-hub-dashboard';

// A holder that is definitely dead, so every racer judges the lock stale at once.
const DEAD_PID = '2147483646';

function makeRaceFixture({ holdMs = 300 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghub-lock-race-'));
  const home = join(root, 'home');
  const repoTools = join(root, 'repo', 'tools');
  const bin = join(root, 'bin');
  const agentDir = join(home, 'Library', 'LaunchAgents');
  const log = join(root, 'launchctl.log');
  mkdirSync(repoTools, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  cpSync(join(__dirname, 'service'), join(repoTools, 'service'), { recursive: true });
  writeFileSync(join(repoTools, 'ghub-dashboard.mjs'), '// test stub\n');
  // A slow filesystem is exactly the condition under which a check-then-act
  // race bites, so the takeover's own `rmdir` is made to take 80 ms. Without
  // this the window is microseconds wide and the defect shows only sometimes,
  // which would make these tests a coin toss rather than a check.
  const slowRmdir = join(bin, 'rmdir');
  writeFileSync(slowRmdir, '#!/bin/bash\nsleep 0.08\nexec /bin/rmdir "$@"\n');
  chmodSync(slowRmdir, 0o755);
  // bootstrap sleeps: the call stands in for the protected work, so overlap of
  // two bootstrap calls is overlap of two protected sections.
  const launchctl = join(bin, 'launchctl');
  writeFileSync(launchctl, [
    '#!/bin/bash',
    'if [ "$1" = bootstrap ]; then',
    '  s=$(date +%s%N)',
    `  sleep ${(holdMs / 1000).toFixed(3)}`,
    '  e=$(date +%s%N)',
    '  printf "%s %s %s\\n" "$s" "$e" "$$" >> "$GHUB_TEST_LAUNCHCTL_LOG"',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(launchctl, 0o755);
  const lock = join(agentDir, '.ghub-service.lock');
  // The installer now installs or refuses GHUB_WORK_DB and a token file, so a
  // caller's deployment settings must not decide what this fixture renders: an
  // exported GHUB_WORK_DB made every racer fail before it could take the lock.
  const base = { ...process.env };
  delete base.GHUB_WORK_DB;
  delete base.GHUB_DASHBOARD_TOKEN_FILE;
  delete base.GHUB_DASHBOARD_TOKEN;
  const env = {
    ...base,
    HOME: home,
    PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
    GHUB_DASHBOARD_PORT: '47821',
    GHUB_WORK_DB: '',
    GHUB_DASHBOARD_TOKEN_FILE: '',
    GHUB_DASHBOARD_TOKEN: '',
    GHUB_TEST_LAUNCHCTL_LOG: log,
  };
  return {
    root, lock, log, env,
    seedStaleLock: () => {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), `${DEAD_PID}\n`);
    },
    run: () => spawn('/bin/bash', [SCRIPT, 'install'], { env }),
    intervals: () => {
      let text = '';
      try { text = readFileSync(log, 'utf8'); } catch { return []; }
      return text.trim().split('\n').filter(Boolean)
        .map((l) => l.split(' ').map(Number))
        .sort((a, b) => a[0] - b[0]);
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function collect(child) {
  return new Promise((resolve) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ status, err }));
  });
}

function overlaps(iv) {
  const out = [];
  for (let i = 1; i < iv.length; i += 1) {
    if (iv[i][0] < iv[i - 1][1]) out.push({ prev: iv[i - 1], next: iv[i] });
  }
  return out;
}

test('SVC-LOCK-6: two racers on one stale lock never overlap in the protected section', async () => {
  const f = makeRaceFixture();
  try {
    f.seedStaleLock();
    const results = await Promise.all([collect(f.run()), collect(f.run())]);
    const iv = f.intervals();
    assert.ok(iv.length >= 1, `at least one run must reach launchctl; stderr: ${results.map((r) => r.err).join(' | ')}`);
    assert.ok(results.some((r) => r.status === 0),
      `at least one racer must take the stale lock; stderr: ${results.map((r) => r.err).join(' | ')}`);
    assert.deepEqual(overlaps(iv), [], 'no two protected sections may overlap');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-7: six racers on one stale lock never overlap in the protected section', async () => {
  const f = makeRaceFixture({ holdMs: 150 });
  try {
    f.seedStaleLock();
    await Promise.all(Array.from({ length: 6 }, () => collect(f.run())));
    const iv = f.intervals();
    assert.ok(iv.length >= 1, 'at least one run must reach launchctl');
    assert.deepEqual(overlaps(iv), [], 'no two of six protected sections may overlap');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-8: a takeover leaves no lock, reclaim token or grave behind', async () => {
  const f = makeRaceFixture();
  try {
    f.seedStaleLock();
    const result = await collect(f.run());
    assert.equal(result.status, 0, result.err);
    const leftovers = readdirSync(dirname(f.lock)).filter((n) => n.includes('.ghub-service.lock'));
    assert.deepEqual(leftovers, [], `no lock artifacts may survive a run: ${leftovers.join(', ')}`);
  } finally { f.cleanup(); }
});

const REPAIR = 'remove it by hand';

test('SVC-LOCK-9: repeated contention on a stale lock never demands manual repair', async () => {
  const rounds = 5;
  const needing = [];
  for (let i = 0; i < rounds; i += 1) {
    const f = makeRaceFixture();
    try {
      f.seedStaleLock();
      const results = await Promise.all([collect(f.run()), collect(f.run())]);
      assert.ok(results.some((r) => r.status === 0),
        `round ${i}: at least one racer must take the lock; ${results.map((r) => r.err).join(' | ')}`);
      if (results.some((r) => r.err.includes(REPAIR))) needing.push(i);
    } finally { f.cleanup(); }
  }
  assert.deepEqual(needing, [],
    `a racer must never leave a lock that only a human can clear (rounds ${needing.join(', ')} of ${rounds})`);
});
