// ghub-service tests use temporary homes and a fake launchctl for install.
// No test installs, unloads, or otherwise contacts a real launchd service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, 'service', 'ghub-service.sh');
const REPO = dirname(__dirname);
const LABEL = 'com.anima.garden-hub-dashboard';
const DEFAULT_PORT = '47820';

// The uninstall fixture has its own HOME and launchctl. It cannot control a
// real launchd job; the marker models whether the fake job remains loaded.
function makeUninstallFixture({ bootoutStatus = 0, bootoutUnloads = false, loaded = true, missingLaunchctl = false, printStatus = '', printError = '', laterPrintStatus = '', laterPrintError = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghub-uninstall-test-'));
  const home = join(root, 'home');
  const agentDir = join(home, 'Library', 'LaunchAgents');
  const agent = join(agentDir, `${LABEL}.plist`);
  const bin = join(root, 'bin');
  const marker = join(root, 'job-loaded');
  const bootoutSeen = join(root, 'bootout-seen');
  const log = join(root, 'launchctl.log');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'curl'), '#!/bin/bash\nexit 7\n');
  chmodSync(join(bin, 'curl'), 0o755);
  writeFileSync(agent, 'operator plist\n');
  if (loaded) writeFileSync(marker, 'loaded\n');
  if (!missingLaunchctl) {
    const fake = join(bin, 'launchctl');
    writeFileSync(fake, [
      '#!/bin/bash',
      'printf "%s\\n" "$*" >> "$GHUB_TEST_LAUNCHCTL_LOG"',
      'case "$1" in',
      '  bootout)',
      '    if [ "$GHUB_TEST_BOOTOUT_STATUS" -eq 0 ] || [ "$GHUB_TEST_BOOTOUT_UNLOADS" -eq 1 ]; then',
      '      /bin/rm -f "$GHUB_TEST_JOB_MARKER"; fi',
      '    # Signal that a bootout has been attempted, so the reads after it can',
      '    # model a job state that changed between the query and the unload.',
      '    : > "$GHUB_TEST_BOOTOUT_SEEN"',
      '    exit "$GHUB_TEST_BOOTOUT_STATUS" ;;',
      '  print)',
      '    if [ -f "$GHUB_TEST_BOOTOUT_SEEN" ] && [ -n "$GHUB_TEST_LATER_PRINT_STATUS" ]; then',
      '      if [ -n "$GHUB_TEST_LATER_PRINT_ERROR" ]; then',
      '        printf "%s\\n" "$GHUB_TEST_LATER_PRINT_ERROR" >&2',
      '      fi',
      '      exit "$GHUB_TEST_LATER_PRINT_STATUS"',
      '    fi',
      '    if [ -n "$GHUB_TEST_PRINT_STATUS" ]; then printf "%s\\n" "$GHUB_TEST_PRINT_ERROR" >&2; exit "$GHUB_TEST_PRINT_STATUS"; fi',
      '    [ -f "$GHUB_TEST_JOB_MARKER" ] && exit 0',
      '    printf "Bad request.\\nCould not find service \\\"%s\\\" in domain for user gui: %s\\n" "${2##*/}" "$GHUB_TEST_UID" >&2',
      '    exit 113 ;;',
      '  *) exit 64 ;;',
      'esac',
      '',
    ].join('\n'));
    chmodSync(fake, 0o755);
  } else {
    // An isolated PATH containing id and rm, but no launchctl (including system ones).
    symlinkSync('/usr/bin/id', join(bin, 'id'));
    symlinkSync('/bin/rm', join(bin, 'rm'));
  }
  const env = {
    ...process.env,
    HOME: home,
    PATH: missingLaunchctl ? bin : `${bin}${delimiter}${process.env.PATH || ''}`,
    GHUB_TEST_LAUNCHCTL_LOG: log,
    GHUB_TEST_JOB_MARKER: marker,
    GHUB_TEST_BOOTOUT_STATUS: String(bootoutStatus),
    GHUB_TEST_BOOTOUT_UNLOADS: bootoutUnloads ? '1' : '0',
    GHUB_TEST_BOOTOUT_SEEN: bootoutSeen,
    GHUB_TEST_LATER_PRINT_STATUS: String(laterPrintStatus),
    GHUB_TEST_LATER_PRINT_ERROR: laterPrintError,
    GHUB_TEST_PRINT_STATUS: String(printStatus),
    GHUB_TEST_PRINT_ERROR: printError,
    GHUB_TEST_UID: String(process.getuid()),
  };
  return {
    root, agent, marker, log,
    uninstall: () => spawnSync('/bin/bash', [SCRIPT, 'uninstall'], { env, encoding: 'utf8' }),
    status: () => spawnSync('/bin/bash', [SCRIPT, 'status'], { env, encoding: 'utf8' }),
    print: () => spawnSync(join(bin, 'launchctl'), ['print', `gui/test/${LABEL}`], { env, encoding: 'utf8' }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

for (const [name, options, expected] of [
  ['loaded', { loaded: true }, 'loaded'],
  ['confirmed absent', { loaded: false }, 'not loaded'],
  ['permission denied', { printStatus: 13, printError: 'Permission denied' }, 'unknown'],
  ['ambiguous 113', { printStatus: 113, printError: 'Bad request.' }, 'unknown'],
  ['missing domain', { printStatus: 112, printError: 'Could not find domain' }, 'unknown'],
  ['missing launchctl', { missingLaunchctl: true }, 'unknown'],
]) {
  test(`SVC-STATUS-11: ${name} is reported as ${expected}`, () => {
    const f = makeUninstallFixture(options);
    try {
      const result = f.status();
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`job: ${expected} (${LABEL})`), result.stdout);
      if (expected === 'unknown') assert.doesNotMatch(result.stdout, /job: not loaded/);
    } finally { f.cleanup(); }
  });
}

test('SVC-UNINSTALL-1: failed bootout with a loaded job keeps the plist and fails', () => {
  const f = makeUninstallFixture({ bootoutStatus: 3 });
  try {
    assert.equal(f.print().status, 0, 'fake launchctl reports the job loaded before uninstall');
    const result = f.uninstall();
    assert.equal(f.print().status, 0, 'fake launchctl reports the job loaded after uninstall');
    assert.ok(existsSync(f.marker), 'the fake job remains loaded');
    assert.notEqual(result.status, 0, 'uninstall must report the failed bootout');
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
    const calls = readFileSync(f.log, 'utf8').trim().split('\n');
    const target = `gui/${process.getuid()}/${LABEL}`;
    assert.ok(calls.includes(`print ${target}`), 'uninstall must query the correct job');
    assert.ok(calls.includes(`bootout ${target}`), 'uninstall must unload the correct job');
    assert.doesNotMatch(result.stdout, /removed/);
    assert.match(result.stderr, /bootout/i);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-2: successful bootout removes the plist', () => {
  const f = makeUninstallFixture();
  try {
    const result = f.uninstall();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.marker), false);
    assert.equal(existsSync(f.agent), false);
    assert.match(result.stdout, /removed/);
    const target = `gui/${process.getuid()}/${LABEL}`;
    assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n'), [`print ${target}`, `print ${target}`, `bootout ${target}`]);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-3: unknown bootout failure keeps the plist and fails', () => {
  const f = makeUninstallFixture({ bootoutStatus: 71 });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
    assert.doesNotMatch(result.stdout, /removed/);
    assert.match(result.stderr, /bootout/i);
  } finally { f.cleanup(); }
});

// Item 4 of #37: the job state can change between `launchctl print` and
// `launchctl bootout`. If the job disappeared in that window, bootout fails
// with "no such process" even though the end state the operator asked for is
// already true. Re-read the state instead of reporting a failure that did not
// happen; only a job that is still there keeps the plist.
test('SVC-UNINSTALL-9: a job that vanished before bootout is confirmed absent, not a failure', () => {
  const f = makeUninstallFixture({ bootoutStatus: 3, bootoutUnloads: true });
  try {
    const result = f.uninstall();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.marker), false, 'the fake job is gone');
    assert.equal(existsSync(f.agent), false, 'a confirmed-absent job leaves no plist');
    assert.match(result.stdout, /removed/);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-10: a bootout that fails while the job remains still keeps the plist', () => {
  const f = makeUninstallFixture({ bootoutStatus: 3, bootoutUnloads: false });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'a job that is still loaded is not removed');
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
    assert.doesNotMatch(result.stdout, /removed/);
    assert.match(result.stderr, /bootout/i);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-11: an unreadable second read is not treated as absence', () => {
  const f = makeUninstallFixture({ bootoutStatus: 3, laterPrintStatus: 13, laterPrintError: 'Permission denied' });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'an unreadable state is not evidence of absence');
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
    assert.doesNotMatch(result.stdout, /removed/);
    assert.match(result.stderr, /bootout/i);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-4: a confirmed absent job removes the plist without bootout', () => {
  const f = makeUninstallFixture({ bootoutStatus: 113, loaded: false });
  try {
    const result = f.uninstall();
    assert.equal(existsSync(f.marker), false);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.agent), false);
    assert.match(result.stdout, /removed/);
    assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n'), [`print gui/${process.getuid()}/${LABEL}`]);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-5: missing launchctl keeps the plist and fails', () => {
  const f = makeUninstallFixture({ missingLaunchctl: true });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
    assert.doesNotMatch(result.stdout, /removed/);
    assert.match(result.stderr, /launchctl/i);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-6: successful bootout with no plist reports not installed', () => {
  const f = makeUninstallFixture();
  try {
    rmSync(f.agent);
    const result = f.uninstall();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.agent), false);
    assert.match(result.stdout, /not installed/);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-7: failed bootout does not claim a missing plist exists', () => {
  const f = makeUninstallFixture({ bootoutStatus: 3 });
  try {
    rmSync(f.agent);
    const result = f.uninstall();
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(f.agent), false);
    assert.match(result.stderr, /plist not removed/);
    assert.doesNotMatch(result.stdout, /not installed|removed/);
  } finally { f.cleanup(); }
});

for (const [name, printStatus, printError] of [
  ['ambiguous 113', 113, 'Bad request.'],
  ['missing domain', 112, 'Could not find domain'],
  ['wrong label', 113, `Bad request.\nCould not find service "other" in domain for user gui: ${process.getuid()}`],
  ['wrong uid', 113, `Bad request.\nCould not find service "${LABEL}" in domain for user gui: 999999999`],
]) {
  test(`SVC-UNINSTALL-8: ${name} does not establish job absence`, () => {
    const f = makeUninstallFixture({ printStatus, printError });
    try {
      const result = f.uninstall();
      assert.notEqual(result.status, 0);
      assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
      assert.doesNotMatch(result.stdout, /removed/);
      assert.match(result.stderr, /launchctl/i);
      assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m);
    } finally { f.cleanup(); }
  });
}

// A caller's own deployment settings must not decide what a test renders: the
// renderer now installs or refuses GHUB_WORK_DB, a token file and a raw token.
function cleanEnvironment() {
  const env = { ...process.env };
  delete env.GHUB_DASHBOARD_PORT;
  delete env.GHUB_WORK_DB;
  delete env.GHUB_DASHBOARD_TOKEN_FILE;
  delete env.GHUB_DASHBOARD_TOKEN;
  return env;
}

function runPrint({ env = {}, command = 'print' } = {}) {
  const childEnv = cleanEnvironment();
  return spawnSync('/bin/bash', [SCRIPT, command], {
    env: { ...childEnv, ...env },
    encoding: 'utf8',
  });
}

function printPlist(env) {
  const result = runPrint({ env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '', 'print must not write to stderr');
  return result.stdout;
}

test('SVC-001: print emits a well-formed plist with the required keys', () => {
  const plist = printPlist();

  // Shape: the XML declaration, the property-list doctype, one top-level dict.
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  assert.match(plist, /<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">/);
  assert.ok(plist.includes('<plist version="1.0">'));
  assert.ok(plist.includes('<dict>') && plist.includes('</dict>'));
  assert.ok(plist.trimEnd().endsWith('</plist>'));

  for (const key of [
    'Label',
    'ProgramArguments',
    'RunAtLoad',
    'KeepAlive',
    'ThrottleInterval',
    'StandardOutPath',
    'StandardErrorPath',
  ]) {
    assert.ok(plist.includes(`<key>${key}</key>`), `missing key ${key}`);
  }

  assert.ok(plist.includes(`<string>${LABEL}</string>`), 'label is missing');
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
});

test('SVC-002: print uses absolute node and repository paths, not a PATH lookup', () => {
  const plist = printPlist();

  const node = printPlist();
  assert.ok(node.includes('<string>/'), 'program arguments must be absolute');

  // Every string inside ProgramArguments is an absolute path or a flag.
  const args = [...plist.split('<key>ProgramArguments</key>')[1].split('</array>')[0].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  assert.ok(args.length >= 2, 'expected node plus the dashboard entry point');
  for (const arg of args) {
    assert.ok(arg.startsWith('/'), `program argument is not absolute: ${arg}`);
  }

  assert.ok(args[1].endsWith('/tools/ghub-dashboard.mjs'), `unexpected entry point: ${args[1]}`);
  assert.equal(dirname(dirname(args[1])), REPO, 'entry point must live in this checkout');

  // No bare command name and no shell PATH assignment anywhere in the plist.
  assert.ok(!plist.includes('<key>PATH</key>'), 'the agent must not depend on a PATH');
  assert.ok(!/<\/string>\s*node\s*<\/string>/.test(plist), 'node must be absolute');
});

test('SVC-003: print binds only the dashboard port from GHUB_DASHBOARD_PORT', () => {
  const fallback = printPlist();
  assert.match(
    fallback,
    new RegExp(`<key>GHUB_DASHBOARD_PORT</key>\\s*<string>${DEFAULT_PORT}</string>`),
    'the dashboard default port must be filled in',
  );

  const overridden = printPlist({ GHUB_DASHBOARD_PORT: '51234' });
  assert.match(overridden, /<key>GHUB_DASHBOARD_PORT<\/key>\s*<string>51234<\/string>/);
  assert.ok(!overridden.includes(DEFAULT_PORT), 'an explicit port must replace the default');

  // The only port-looking value in the plist is the dashboard port.
  const stringPorts = [...overridden.matchAll(/<string>\s*([0-9]{1,5})\s*<\/string>/g)].map((match) => match[1]);
  const embeddedPorts = [...overridden.matchAll(/[:=]([0-9]{1,5})(?=\D|$)/g)].map((match) => match[1]);
  const ports = [...new Set([...stringPorts, ...embeddedPorts])];

  // Loopback only: nothing asks the dashboard to listen elsewhere.
  assert.ok(!/GHUB_DASHBOARD_HOST|GHUB_DASHBOARD_BIND|0\.0\.0\.0/.test(overridden));
  assert.deepEqual(ports, ['51234'], `unexpected extra port values: ${ports.join(',')}`);
});

test('SVC-004: print sets the event directory and leaves the work database unset', () => {
  const plist = printPlist();

  const events = plist.match(/<key>GHUB_EVENTS_DIR<\/key>\s*<string>([^<]*)<\/string>/);
  assert.ok(events, 'GHUB_EVENTS_DIR is missing');
  assert.equal(events[1], join(REPO, 'events'));

  // No database path: the dashboard resolves GHUB_WORK_DB itself.
  assert.ok(!plist.includes('GHUB_WORK_DB'), 'GHUB_WORK_DB must stay unset');
});

test('SVC-005: print writes a log under ~/Library/Logs/anima and no secret', () => {
  const plist = printPlist();
  const log = `${process.env.HOME}/Library/Logs/anima/garden-hub-dashboard.log`;

  assert.match(plist, new RegExp(`<key>StandardOutPath</key>\\s*<string>${log.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
  assert.match(plist, new RegExp(`<key>StandardErrorPath</key>\\s*<string>${log.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));

  for (const needle of ['GHUB_TOKEN', 'GITHUB_TOKEN', 'SECRET', 'PASSWORD', 'API_KEY']) {
    assert.ok(!plist.toUpperCase().includes(needle), `plist must not mention ${needle}`);
  }
});

test('SVC-006: print fails with a clear message when node cannot be resolved', () => {
  const result = runPrint({ env: { PATH: '' } });

  assert.notEqual(result.status, 0, 'an empty PATH must not produce a plist');
  assert.equal(result.stdout, '', 'nothing may be printed on failure');
  assert.match(result.stderr, /node/i);
  assert.match(result.stderr, /PATH/);
});

test('SVC-007: print fails closed when HOME is not set', () => {
  const env = { ...process.env };
  delete env.HOME;
  const result = spawnSync('/bin/bash', [SCRIPT, 'print'], { env, encoding: 'utf8' });

  assert.notEqual(result.status, 0, 'a missing HOME must not produce a plist');
  assert.equal(result.stdout, '', 'nothing may be printed on failure');
  assert.match(result.stderr, /HOME/);
});

test('SVC-008: print keeps sed metacharacters in the checkout path literal', () => {
  // Render the service from a copy living in a directory whose name contains
  // `&` and `|`, both special to a sed substitution. The plist is XML, so `&`
  // arrives as the `&amp;` entity, which plist readers decode back to `&`.
  const parent = mkdtempSync(join(tmpdir(), 'ghub-service-'));
  try {
    const repo = join(parent, 'gh amp&pipe|checkout<xml>');
    cpSync(join(__dirname, 'service'), join(repo, 'tools', 'service'), { recursive: true });
    const script = join(repo, 'tools', 'service', 'ghub-service.sh');

    const result = spawnSync('/bin/bash', [script, 'print'], {
      env: cleanEnvironment(),
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('@'), 'placeholders must all be filled in');

    const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert.ok(
      result.stdout.includes(`<string>${xml(repo)}/tools/ghub-dashboard.mjs</string>`),
      'the entry point must resolve inside the checkout, not keep the placeholder',
    );
    assert.ok(result.stdout.includes(`<string>${xml(repo)}/events</string>`));
    assert.ok(result.stdout.includes(`<string>${xml(repo)}</string>`));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('SVC-009: install, uninstall and status fail closed when HOME is not set', () => {
  for (const command of ['install', 'uninstall', 'status']) {
    const env = { ...process.env };
    delete env.HOME;
    const result = spawnSync('/bin/bash', [SCRIPT, command], { env, encoding: 'utf8' });

    assert.notEqual(result.status, 0, `${command} must not run without a home directory`);
    assert.equal(result.stdout, '', `${command} must print nothing on failure`);
    assert.match(result.stderr, /HOME/, `${command} must say why it refused`);
  }
});

test('SVC-010: status probes the port recorded in the installed plist', () => {
  // A temp HOME with a plist for a non-default port. `status` reads that file
  // and prints the URL it probed; it never writes and never loads anything.
  const home = mkdtempSync(join(tmpdir(), 'ghub-service-home-'));
  try {
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        '<dict>',
        '  <key>EnvironmentVariables</key>',
        '  <dict>',
        '    <key>GHUB_DASHBOARD_PORT</key>',
        '    <string>51234</string>',
        '  </dict>',
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
    );

    const result = spawnSync('/bin/bash', [SCRIPT, 'status'], {
      env: { ...process.env, HOME: home, GHUB_DASHBOARD_PORT: '47821' },
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /127\.0\.0\.1:51234\//, 'status must use the installed port');
    assert.ok(
      !result.stdout.includes(':47821') && !result.stdout.includes(':47820'),
      'status must use neither the ambient nor the default port',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Slice 1 of the owner console (#73): a deployed service is configured with the
// work database and an access token instead of leaving both unset. The token is
// never written to the plist, which launchd installs mode 0644: the plist names
// a 0600 token file and the dashboard reads the secret at start-up.
function makeConfigFixture({ workDb = true, token } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghub-service-config-'));
  const env = {};
  if (workDb) {
    const db = join(root, 'works.db');
    writeFileSync(db, '');
    env.GHUB_WORK_DB = db;
  }
  if (token !== undefined) {
    const tokenFile = join(root, 'dashboard.token');
    writeFileSync(tokenFile, token);
    chmodSync(tokenFile, 0o600);
    env.GHUB_DASHBOARD_TOKEN_FILE = tokenFile;
  }
  return { root, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function plistEntry(plist, key) {
  const match = plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  return match ? match[1] : null;
}

test('SVC-CONFIG-1: an unconfigured print still omits the work database and token file', () => {
  const plist = printPlist();
  assert.equal(plistEntry(plist, 'GHUB_WORK_DB'), null, 'GHUB_WORK_DB must stay unset');
  assert.equal(plistEntry(plist, 'GHUB_DASHBOARD_TOKEN_FILE'), null, 'the token file must stay unset');
  assert.ok(!plist.includes('@WORK_DB_ENTRY@') && !plist.includes('@TOKEN_FILE_ENTRY@'),
    'every placeholder must be filled in');
});

test('SVC-CONFIG-2: print carries the work database path the operator configured', () => {
  const f = makeConfigFixture();
  try {
    const plist = printPlist(f.env);
    assert.equal(plistEntry(plist, 'GHUB_WORK_DB'), f.env.GHUB_WORK_DB);
    assert.equal(plistEntry(plist, 'GHUB_EVENTS_DIR'), join(REPO, 'events'), 'the event log stays configured');
    assert.equal(plistEntry(plist, 'GHUB_DASHBOARD_TOKEN_FILE'), null, 'no token file was configured');
  } finally { f.cleanup(); }
});

test('SVC-CONFIG-3: print names the token file and never carries the token itself', () => {
  const secret = 'tok-config-3-abcdefghijklmnop';
  const f = makeConfigFixture({ token: `${secret}\n` });
  try {
    const plist = printPlist(f.env);
    assert.equal(plistEntry(plist, 'GHUB_DASHBOARD_TOKEN_FILE'), f.env.GHUB_DASHBOARD_TOKEN_FILE);
    assert.ok(!plist.includes(secret), 'the token must never be written into the plist');
    assert.ok(!plist.includes('GHUB_DASHBOARD_TOKEN\n') && !plist.includes('<key>GHUB_DASHBOARD_TOKEN</key>'),
      'the raw token variable must not be installed');
  } finally { f.cleanup(); }
});

test('SVC-CONFIG-4: print escapes a configured path like every other plist value', () => {
  const f = makeConfigFixture();
  try {
    const db = join(f.root, 'work & <db>.sqlite');
    writeFileSync(db, '');
    const plist = printPlist({ ...f.env, GHUB_WORK_DB: db });
    const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert.equal(plistEntry(plist, 'GHUB_WORK_DB'), xml(db));
  } finally { f.cleanup(); }
});

for (const [name, mutate] of [
  ['a relative work database', (f) => ({ ...f.env, GHUB_WORK_DB: 'relative/works.db' })],
  ['a missing work database', (f) => ({ ...f.env, GHUB_WORK_DB: join(f.root, 'absent.db') })],
  ['a work database that is a directory', (f) => ({ ...f.env, GHUB_WORK_DB: f.root })],
  ['a relative token file', (f) => ({ ...f.env, GHUB_DASHBOARD_TOKEN_FILE: 'dashboard.token' })],
  ['a missing token file', (f) => ({ ...f.env, GHUB_DASHBOARD_TOKEN_FILE: join(f.root, 'absent.token') })],
  ['a token file that is a directory', (f) => ({ ...f.env, GHUB_DASHBOARD_TOKEN_FILE: f.root })],
  ['a readable token file', (f) => {
    const file = join(f.root, 'world-readable.token');
    writeFileSync(file, 'secret\n');
    chmodSync(file, 0o644);
    return { ...f.env, GHUB_DASHBOARD_TOKEN_FILE: file };
  }],
  ['an empty token file', (f) => {
    const file = join(f.root, 'empty.token');
    writeFileSync(file, '');
    chmodSync(file, 0o600);
    return { ...f.env, GHUB_DASHBOARD_TOKEN_FILE: file };
  }],
  ['a token file with internal whitespace', (f) => {
    const file = join(f.root, 'spaced.token');
    writeFileSync(file, 'two words\n');
    chmodSync(file, 0o600);
    return { ...f.env, GHUB_DASHBOARD_TOKEN_FILE: file };
  }],
  // MAX_TOKEN_FILE_BYTES in the dashboard (4096): a file one byte larger is
  // accepted by the installer and then refused at start-up, so `print` must
  // refuse it too and never install an agent that cannot start.
  ['a token file larger than the dashboard accepts', (f) => {
    const file = join(f.root, 'oversized.token');
    writeFileSync(file, `${'a'.repeat(4097)}\n`);
    chmodSync(file, 0o600);
    return { ...f.env, GHUB_DASHBOARD_TOKEN_FILE: file };
  }],
  ['the raw token in the environment', (f) => ({ ...f.env, GHUB_DASHBOARD_TOKEN: 'tok-in-env-abcdefghijklmnop' })],
]) {
  test(`SVC-CONFIG-5: print refuses ${name}`, () => {
    const f = makeConfigFixture();
    try {
      const result = runPrint({ env: mutate(f) });
      assert.notEqual(result.status, 0, `${name} must not produce a plist`);
      assert.equal(result.stdout, '', 'nothing may be printed when the configuration is refused');
      assert.match(result.stderr, /ghub-service:/);
      assert.ok(!result.stderr.includes('tok-in-env-abcdefghijklmnop') &&
        !result.stderr.includes('two words'), 'a refusal must not echo a secret');
    } finally { f.cleanup(); }
  });
}

test('SVC-CONFIG-6: print refuses a token file that is a symbolic link', () => {
  const f = makeConfigFixture();
  try {
    const target = join(f.root, 'real.token');
    writeFileSync(target, 'secret\n');
    chmodSync(target, 0o600);
    const link = join(f.root, 'linked.token');
    symlinkSync(target, link);
    const result = runPrint({ env: { ...f.env, GHUB_DASHBOARD_TOKEN_FILE: link } });
    assert.notEqual(result.status, 0, 'a token file reached through a link is refused');
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /symbolic link/i);
  } finally { f.cleanup(); }
});

test('SVC-CONFIG-7: install writes the configured work database and token file', () => {
  const secret = 'tok-config-7-abcdefghijklmnop';
  const config = makeConfigFixture({ token: `${secret}\n` });
  const f = makeInstallFixture({ extraEnv: config.env });
  try {
    const result = f.install();
    assert.equal(result.status, 0, result.stderr);
    const plist = readFileSync(f.agent, 'utf8');
    assert.equal(plistEntry(plist, 'GHUB_WORK_DB'), config.env.GHUB_WORK_DB);
    assert.equal(plistEntry(plist, 'GHUB_DASHBOARD_TOKEN_FILE'), config.env.GHUB_DASHBOARD_TOKEN_FILE);
    assert.ok(!plist.includes(secret), 'the installed plist must not hold the token');
    const calls = readFileSync(f.log, 'utf8').trim().split('\n');
    assert.equal(calls.filter((line) => line.startsWith('bootstrap ')).length, 1, 'exactly one bootstrap');
  } finally {
    f.cleanup();
    config.cleanup();
  }
});

// These tests use a copied script, a fake HOME and a fake launchctl. The
// dashboard stub only satisfies the entry-point check; it is never executed.
function makeInstallFixture({ race = false, raceLink = 'symbolic', bootstrapStatus = 0, bootstrapSwap = '', extraEnv = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghub-service-test-'));
  const home = join(root, 'home');
  const repoTools = join(root, 'repo', 'tools');
  const bin = join(root, 'bin');
  const agentDir = join(home, 'Library', 'LaunchAgents');
  const agent = join(agentDir, `${LABEL}.plist`);
  const log = join(root, 'launchctl.log');
  const marker = join(root, 'race-marker');
  const victim = join(root, 'victim');
  const aside = join(root, 'aside');
  const temp = join(root, 'temp');
  mkdirSync(repoTools, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(temp, { recursive: true });
  cpSync(join(__dirname, 'service'), join(repoTools, 'service'), { recursive: true });
  writeFileSync(join(repoTools, 'ghub-dashboard.mjs'), '// test stub\n');
  const launchctl = join(bin, 'launchctl');
  writeFileSync(launchctl, [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$GHUB_TEST_LAUNCHCTL_LOG"',
    'if [ "$1" = bootstrap ]; then',
    '  if [ -n "$GHUB_TEST_BOOTSTRAP_SWAP" ]; then',
    '    case "$GHUB_TEST_BOOTSTRAP_SWAP" in inplace|mode) ;; *) /bin/mv "$GHUB_TEST_AGENT" "$GHUB_TEST_ASIDE" ;; esac',
    '    case "$GHUB_TEST_BOOTSTRAP_SWAP" in',
    '      symbolic) /bin/ln -s "$GHUB_TEST_VICTIM" "$GHUB_TEST_AGENT" ;;',
    '      hard) /bin/ln "$GHUB_TEST_VICTIM" "$GHUB_TEST_AGENT" ;;',
    '      regular) printf "unrelated replacement\\n" > "$GHUB_TEST_AGENT" ;;',
    '      inplace) printf "unrelated in-place edit\\n" > "$GHUB_TEST_AGENT" ;;',
    '      mode) /bin/chmod 600 "$GHUB_TEST_AGENT" ;;',
    '    esac',
    '  fi',
    '  exit "$GHUB_TEST_BOOTSTRAP_STATUS"',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(launchctl, 0o755);
  if (race) {
    const node = join(bin, 'node');
    writeFileSync(node, [
      '#!/bin/bash',
      'if [ "${1:-}" = "-e" ]; then',
      raceLink === 'hard'
        ? '  ln "$GHUB_TEST_VICTIM" "$GHUB_TEST_AGENT"'
        : raceLink === 'regular'
          ? '  printf "injected regular plist\\n" > "$GHUB_TEST_AGENT"; chmod 600 "$GHUB_TEST_AGENT"'
          : '  ln -s "$GHUB_TEST_VICTIM" "$GHUB_TEST_AGENT"',
      '  printf "injected\\n" > "$GHUB_TEST_RACE_MARKER"',
      'fi',
      'exec "$GHUB_TEST_REAL_NODE" "$@"',
      '',
    ].join('\n'));
    chmodSync(node, 0o755);
  }
  // A caller's service configuration must not leak into a fixture install:
  // the installer now installs or refuses GHUB_WORK_DB, a token file and a raw
  // token, so each test names exactly what it exercises through extraEnv.
  const base = { ...process.env };
  delete base.GHUB_WORK_DB;
  delete base.GHUB_DASHBOARD_TOKEN_FILE;
  delete base.GHUB_DASHBOARD_TOKEN;
  const env = {
    ...base,
    HOME: home,
    PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
    GHUB_DASHBOARD_PORT: DEFAULT_PORT,
    // A caller's deployment settings must not leak into an isolated fixture.
    GHUB_WORK_DB: '',
    GHUB_DASHBOARD_TOKEN_FILE: '',
    GHUB_DASHBOARD_TOKEN: '',
    GHUB_TEST_LAUNCHCTL_LOG: log,
    GHUB_TEST_AGENT: agent,
    GHUB_TEST_VICTIM: victim,
    GHUB_TEST_RACE_MARKER: marker,
    GHUB_TEST_REAL_NODE: process.execPath,
    GHUB_TEST_BOOTSTRAP_STATUS: String(bootstrapStatus),
    GHUB_TEST_BOOTSTRAP_SWAP: bootstrapSwap,
    GHUB_TEST_ASIDE: aside,
    TMPDIR: temp,
    ...extraEnv,
  };
  return {
    root, agent, log, marker, victim, aside, temp, env,
    install: (...args) => spawnSync('/bin/bash', [join(repoTools, 'service', 'ghub-service.sh'), 'install', ...args], { env, encoding: 'utf8' }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('SVC-BOOTSTRAP-1: a failed first bootstrap removes the new plist', () => {
  const f = makeInstallFixture({ bootstrapStatus: 7 });
  try {
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /launchctl bootstrap failed for/);
    assert.match(readFileSync(f.log, 'utf8'), /^bootstrap /m);
    assert.equal(existsSync(f.agent), false, 'a newly created plist must be removed');
    assert.equal(readdirSync(f.temp).length, 0, 'successful rollback needs no backup');
  } finally { f.cleanup(); }
});

test('SVC-BOOTSTRAP-2: failed forced bootstrap restores previous bytes and mode', () => {
  const f = makeInstallFixture({ bootstrapStatus: 7 });
  try {
    const original = Buffer.from([0, 255, 10, 65, 66]);
    writeFileSync(f.agent, original);
    chmodSync(f.agent, 0o600);
    const result = f.install('--force');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /launchctl bootstrap failed for/);
    assert.deepEqual(readFileSync(f.agent), original);
    assert.equal(statSync(f.agent).mode & 0o777, 0o600);
    assert.equal(readdirSync(f.temp).length, 0, 'successful rollback needs no backup');
  } finally { f.cleanup(); }
});

for (const kind of ['symbolic', 'hard', 'regular', 'inplace', 'mode']) {
  test(`SVC-BOOTSTRAP-3: a ${kind} path replacement is left untouched and backup retained`, () => {
    const f = makeInstallFixture({ bootstrapStatus: 7, bootstrapSwap: kind });
    try {
      const original = Buffer.from('old operator plist\n');
      writeFileSync(f.agent, original);
      writeFileSync(f.victim, 'unrelated victim\n');
      const result = f.install('--force');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /launchctl bootstrap failed for/);
      assert.match(result.stderr, /rollback failed/i);
      assert.equal(readFileSync(f.victim, 'utf8'), 'unrelated victim\n');
      if (kind === 'symbolic') assert.ok(lstatSync(f.agent).isSymbolicLink());
      else if (kind === 'hard') assert.equal(statSync(f.agent).ino, statSync(f.victim).ino);
      else if (kind === 'regular') assert.equal(readFileSync(f.agent, 'utf8'), 'unrelated replacement\n');
      else if (kind === 'inplace') assert.equal(readFileSync(f.agent, 'utf8'), 'unrelated in-place edit\n');
      else {
        assert.match(readFileSync(f.agent, 'utf8'), /^<\?xml/);
        assert.equal(statSync(f.agent).mode & 0o777, 0o600);
      }
      const backups = readdirSync(f.temp).filter((name) => name.startsWith('ghub-service-rollback.'));
      assert.equal(backups.length, 1, 'retain the private backup when rollback fails');
      const backup = join(f.temp, backups[0]);
      assert.equal(statSync(backup).mode & 0o777, 0o700);
      assert.deepEqual(readFileSync(join(backup, 'previous')), original);
      assert.equal(statSync(join(backup, 'previous')).mode & 0o777, 0o600);
      assert.ok(result.stderr.includes(backup), 'report where the backup was retained');
    } finally { f.cleanup(); }
  });
}

test('SVC-BOOTSTRAP-4: fresh install does not remove a replacement file', () => {
  const f = makeInstallFixture({ bootstrapStatus: 7, bootstrapSwap: 'regular' });
  try {
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /launchctl bootstrap failed for/);
    assert.match(result.stderr, /rollback failed/i);
    assert.equal(readFileSync(f.agent, 'utf8'), 'unrelated replacement\n');
    assert.equal(readdirSync(f.temp).filter((name) => name.startsWith('ghub-service-rollback.')).length, 1);
  } finally { f.cleanup(); }
});

test('SVC-BOOTSTRAP-4b: fresh install preserves an in-place edit', () => {
  const f = makeInstallFixture({ bootstrapStatus: 7, bootstrapSwap: 'inplace' });
  try {
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /launchctl bootstrap failed for/);
    assert.match(result.stderr, /rollback failed/i);
    assert.equal(readFileSync(f.agent, 'utf8'), 'unrelated in-place edit\n');
    assert.equal(readdirSync(f.temp).filter((name) => name.startsWith('ghub-service-rollback.')).length, 1);
  } finally { f.cleanup(); }
});

for (const failure of ['before', 'partial']) test(`SVC-BOOTSTRAP-5: ${failure} backup failure leaves original bytes and mode untouched`, () => {
  const f = makeInstallFixture({ bootstrapStatus: 7 });
  try {
    const original = Buffer.from([0, 255, 10, 65, 66]);
    writeFileSync(f.agent, original);
    chmodSync(f.agent, 0o600);
    const hook = join(f.root, 'fail-backup.cjs');
    writeFileSync(hook, `const fs = require('node:fs');\nconst write = fs.writeFileSync;\nfs.writeFileSync = function(path, ...args) { if (typeof path === 'string' && /ghub-service-rollback\\.[^/]+\\/previous$/.test(path)) { if (process.env.GHUB_TEST_PARTIAL_BACKUP === '1') write.call(this, path, Buffer.from('partial'), ...args.slice(1)); throw new Error('injected backup failure'); } return write.call(this, path, ...args); };\n`);
    f.env.NODE_OPTIONS = `--require=${hook}`;
    f.env.GHUB_TEST_PARTIAL_BACKUP = failure === 'partial' ? '1' : '0';
    const result = f.install('--force');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot safely write/);
    assert.deepEqual(readFileSync(f.agent), original);
    assert.equal(statSync(f.agent).mode & 0o777, 0o600);
    assert.equal(existsSync(f.log), false, 'launchctl must not run if the backup fails');
    assert.equal(readdirSync(f.temp).length, 0, 'partial backup is removed');
  } finally { f.cleanup(); }
});

// Before the rename-based replacement this case was the defect: a partial
// write left the installed plist truncated and the run had to retain a private
// preimage for the operator to restore by hand. The write can now only damage
// a temporary file, so the destination is already correct and no recovery
// copy is needed; SVC-ATOMIC-1 is the same failure with the stronger
// assertions (bytes, mode and inode of the destination).
test('SVC-BOOTSTRAP-6: partial write failure leaves the installed plist whole', () => {
  const f = makeInstallFixture({ bootstrapStatus: 7 });
  try {
    const original = Buffer.from([0, 255, 10, 65, 66]);
    writeFileSync(f.agent, original);
    chmodSync(f.agent, 0o600);
    const hook = join(f.root, 'partial-write.cjs');
    writeFileSync(hook, `const fs = require('node:fs');\nconst write = fs.writeSync;\nfs.writeSync = function(fd, data, ...args) { if (Buffer.isBuffer(data) && data.subarray(0, 5).toString() === '<?xml') { write.call(this, fd, data, 0, 10, 0); throw new Error('injected partial write'); } return write.call(this, fd, data, ...args); };\n`);
    f.env.NODE_OPTIONS = `--require=${hook}`;
    const result = f.install('--force');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot safely write/);
    assert.equal(existsSync(f.log), false, 'launchctl must not run after a partial write');
    assert.deepEqual(readFileSync(f.agent), original, 'the installed plist keeps every byte');
    assert.equal(statSync(f.agent).mode & 0o777, 0o600, 'the installed plist keeps its mode');
    assert.equal(readdirSync(f.temp).length, 0, 'no recovery copy is needed and none is retained');
    assert.deepEqual(readdirSync(dirname(f.agent)).filter((n) => n !== `${LABEL}.plist`), []);
  } finally { f.cleanup(); }
});

for (const kind of ['file', 'directory', 'dangling']) {
  for (const force of [false, true]) {
    test(`SVC-SYMLINK-1: refuse ${kind} link${force ? ' with --force' : ''}`, () => {
      const f = makeInstallFixture();
      try {
        if (kind === 'file') {
          writeFileSync(f.victim, 'victim must remain unchanged\n');
          chmodSync(f.victim, 0o600);
        } else if (kind === 'directory') {
          mkdirSync(f.victim);
          writeFileSync(join(f.victim, 'keep'), 'directory remains unchanged\n');
        }
        symlinkSync(f.victim, f.agent, kind === 'directory' ? 'dir' : 'file');
        const result = f.install(...(force ? ['--force'] : []));
        if (kind === 'file') {
          assert.equal(readFileSync(f.victim, 'utf8'), 'victim must remain unchanged\n', 'install must not overwrite the linked file');
          assert.equal(statSync(f.victim).mode & 0o777, 0o600, 'install must not chmod the linked file');
        } else if (kind === 'directory') {
          assert.equal(readFileSync(join(f.victim, 'keep'), 'utf8'), 'directory remains unchanged\n');
        } else {
          assert.equal(existsSync(f.victim), false, 'install must not create a dangling link target');
        }
        assert.notEqual(result.status, 0, 'installation must fail on a link');
        assert.ok(lstatSync(f.agent).isSymbolicLink());
        assert.equal(readlinkSync(f.agent), f.victim);
        assert.equal(existsSync(f.log), false, 'must not call launchctl');
      } finally {
        f.cleanup();
      }
    });
  }
}

test('SVC-SYMLINK-2: refuse a link inserted between the check and open', () => {
  const f = makeInstallFixture({ race: true });
  try {
    writeFileSync(f.victim, 'race victim remains unchanged\n');
    chmodSync(f.victim, 0o600);
    const result = f.install();
    assert.ok(existsSync(f.marker), 'the fake Node wrapper must inject the race');
    assert.notEqual(result.status, 0, 'a substituted link must fail closed');
    assert.ok(lstatSync(f.agent).isSymbolicLink());
    assert.equal(readFileSync(f.victim, 'utf8'), 'race victim remains unchanged\n');
    assert.equal(statSync(f.victim).mode & 0o777, 0o600);
    assert.equal(existsSync(f.log), false, 'must not call launchctl after a failed open');
  } finally {
    f.cleanup();
  }
});

test('SVC-FORCE-1: a different regular plist inserted before open needs --force', () => {
  const f = makeInstallFixture({ race: true, raceLink: 'regular' });
  try {
    const result = f.install();
    assert.ok(existsSync(f.marker), 'the fake Node wrapper must inject the race');
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.agent, 'utf8'), 'injected regular plist\n');
    assert.equal(statSync(f.agent).mode & 0o777, 0o600);
    assert.equal(existsSync(f.log), false, 'launchctl must not run');
    assert.equal(readdirSync(f.temp).length, 0, 'the unused private backup must be cleaned');
  } finally { f.cleanup(); }
});

test('SVC-FORCE-2: reinstalling identical bytes requires no --force', () => {
  const f = makeInstallFixture();
  try {
    const first = f.install();
    assert.equal(first.status, 0, first.stderr);
    const previous = readFileSync(f.agent);
    const second = f.install();
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(readFileSync(f.agent), previous);
    assert.equal(readFileSync(f.log, 'utf8').split('\n').filter(line => line.startsWith('bootstrap ')).length, 2);
    assert.equal(readdirSync(f.temp).length, 0);
  } finally { f.cleanup(); }
});

test('SVC-SYMLINK-3: normal and forced regular installs retain their behavior', () => {
  const f = makeInstallFixture();
  try {
    let result = f.install();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(lstatSync(f.agent).isFile());
    assert.equal(statSync(f.agent).mode & 0o777, 0o644);
    assert.match(readFileSync(f.agent, 'utf8'), /<plist version="1\.0">/);
    assert.equal(readFileSync(f.log, 'utf8').split('\n').filter(line => line.startsWith('bootstrap ')).length, 1);
    writeFileSync(f.agent, 'different regular plist\n');
    result = f.install();
    assert.notEqual(result.status, 0, 'a different regular plist requires --force');
    assert.equal(readFileSync(f.agent, 'utf8'), 'different regular plist\n');
    result = f.install('--force');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(lstatSync(f.agent).isFile());
    assert.equal(statSync(f.agent).mode & 0o777, 0o644);
    assert.match(readFileSync(f.agent, 'utf8'), /<plist version="1\.0">/);
    assert.equal(readFileSync(f.log, 'utf8').split('\n').filter(line => line.startsWith('bootstrap ')).length, 2);
  } finally {
    f.cleanup();
  }
});

// `die` inside a command substitution exits only the subshell, so an invalid
// GHUB_DASHBOARD_PORT killed `resolve_port` while `render` went on with an
// empty port and `install` loaded a plist that bound nothing.
for (const port of ['5123O', '99999', '0', '-1', 'abc']) {
  test(`SVC-PORT-1: install refuses GHUB_DASHBOARD_PORT=[${port}]`, () => {
    const f = makeInstallFixture({ extraEnv: { GHUB_DASHBOARD_PORT: port } });
    try {
      const result = f.install();
      assert.notEqual(result.status, 0, `install must fail for port=[${port}]`);
      assert.match(result.stderr, /GHUB_DASHBOARD_PORT/, 'install must say why it refused');
      assert.equal(existsSync(f.agent), false, 'no plist may be written');
      assert.equal(existsSync(f.log), false, 'launchctl must not be called');
    } finally {
      f.cleanup();
    }
  });
}

test('SVC-PORT-2: --force must not replace an operator plist when the port is invalid', () => {
  const f = makeInstallFixture({ extraEnv: { GHUB_DASHBOARD_PORT: '5123O' } });
  try {
    writeFileSync(f.agent, 'operator plist, hand-edited\n');
    chmodSync(f.agent, 0o600);
    const result = f.install('--force');
    assert.notEqual(result.status, 0, 'a failed render must abort before the write');
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist, hand-edited\n');
    assert.equal(statSync(f.agent).mode & 0o777, 0o600, 'mode must be preserved');
    assert.equal(existsSync(f.log), false, 'launchctl must not be called');
  } finally {
    f.cleanup();
  }
});

// A PATH holding exactly the utilities `install` invokes and no node. The
// earlier fixture spelled `"${bin}:/usr/bin:/bin"` to mean "node is absent",
// which is false on any host that ships node under a system path: install then
// found node and succeeded, and the test failed on valid product behaviour
// rather than on the absence it meant to create. The tools are symlinked from
// the host so the premise holds wherever the suite runs.
const INSTALL_PATH_TOOLS = ['awk', 'cat', 'grep', 'id', 'mkdir'];

function systemToolsPath(root) {
  const dir = join(root, 'system-tools');
  mkdirSync(dir, { recursive: true });
  for (const tool of INSTALL_PATH_TOOLS) {
    const found = (process.env.PATH || '')
      .split(delimiter)
      .filter(Boolean)
      .map((candidate) => join(candidate, tool))
      .find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
    assert.ok(found, `cannot locate ${tool} to build the isolated PATH`);
    symlinkSync(found, join(dir, tool));
  }
  // Prove the absence instead of assuming it: a host that exposes node through
  // one of these directories would otherwise weaken the test silently.
  const probe = spawnSync('/bin/bash', ['-c', 'command -v node'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}${delimiter}${join(root, 'bin')}` },
  });
  assert.notEqual(probe.status, 0, `the isolated PATH must not expose node: ${probe.stdout.trim()}`);
  return dir;
}

test('SVC-PORT-3: a missing node leaves no ~/Library behind', () => {
  // No fixture directory: the point is that install aborts before mkdir -p.
  const root = mkdtempSync(join(tmpdir(), 'ghub-service-node-'));
  try {
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const tools = join(root, 'repo', 'tools');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(tools, { recursive: true });
    cpSync(join(__dirname, 'service'), join(tools, 'service'), { recursive: true });
    writeFileSync(join(tools, 'ghub-dashboard.mjs'), '// test stub\n');
    writeFileSync(join(bin, 'launchctl'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$GHUB_TEST_LAUNCHCTL_LOG"\n');
    chmodSync(join(bin, 'launchctl'), 0o755);
    const systemTools = systemToolsPath(root);

    const result = spawnSync('/bin/bash', [join(tools, 'service', 'ghub-service.sh'), 'install'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}${delimiter}${systemTools}`,
        GHUB_TEST_LAUNCHCTL_LOG: join(root, 'launchctl.log'),
      },
    });

    assert.notEqual(result.status, 0, 'install must fail without node');
    assert.match(result.stderr, /node/i);
    assert.equal(existsSync(join(home, 'Library', 'LaunchAgents')), false, 'no LaunchAgents directory may be created');
    assert.equal(existsSync(join(root, 'launchctl.log')), false, 'launchctl must not be called');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


// A hard link at the destination shares its inode with another file, so
// O_NOFOLLOW does not stop a forced install from rewriting that file and
// forcing its mode to 0644. Refuse any destination with more than one link,
// whether it was there before the install or appeared after the pre-check.
for (const force of [false, true]) {
  test(`SVC-HARDLINK-1: refuse a hard-linked destination${force ? ' with --force' : ''}`, () => {
    const f = makeInstallFixture();
    try {
      writeFileSync(f.victim, 'unrelated file\n');
      chmodSync(f.victim, 0o600);
      linkSync(f.victim, f.agent);
      const result = force ? f.install('--force') : f.install();
      assert.notEqual(result.status, 0, 'install must refuse a hard-linked destination');
      assert.equal(readFileSync(f.victim, 'utf8'), 'unrelated file\n', 'the linked file must keep its contents');
      assert.equal(statSync(f.victim).mode & 0o777, 0o600, 'the linked file must keep its mode');
      assert.equal(existsSync(f.log), false, 'launchctl must not be called');
    } finally {
      f.cleanup();
    }
  });
}

test('SVC-HARDLINK-2: refuse a hard link inserted between the check and open', () => {
  const f = makeInstallFixture({ race: true, raceLink: 'hard' });
  try {
    writeFileSync(f.victim, 'unrelated file\n');
    chmodSync(f.victim, 0o600);
    const result = f.install();
    assert.equal(readFileSync(f.marker, 'utf8'), 'injected\n', 'the race hook must have run');
    assert.notEqual(result.status, 0, 'install must refuse the inserted hard link');
    assert.equal(readFileSync(f.victim, 'utf8'), 'unrelated file\n', 'the linked file must keep its contents');
    assert.equal(statSync(f.victim).mode & 0o777, 0o600, 'the linked file must keep its mode');
    assert.equal(existsSync(f.log), false, 'launchctl must not be called');
  } finally {
    f.cleanup();
  }
});

// The dashboard parses 09123 as 9123 while status probed 127.0.0.1:09123, so
// the two disagreed about the port. A port is written without leading zeros.
for (const port of ['09123', '00080', '065535']) {
  test(`SVC-PORT-4: print and install refuse a leading-zero port [${port}]`, () => {
    const printed = runPrint({ env: { GHUB_DASHBOARD_PORT: port } });
    assert.notEqual(printed.status, 0, `print must fail for port=[${port}]`);
    assert.match(printed.stderr, /GHUB_DASHBOARD_PORT/);
    const f = makeInstallFixture({ extraEnv: { GHUB_DASHBOARD_PORT: port } });
    try {
      const result = f.install();
      assert.notEqual(result.status, 0, `install must fail for port=[${port}]`);
      assert.match(result.stderr, /GHUB_DASHBOARD_PORT/);
      assert.equal(existsSync(f.agent), false, 'no plist may be written');
      assert.equal(existsSync(f.log), false, 'launchctl must not be called');
    } finally {
      f.cleanup();
    }
  });
}

// ---------------------------------------------------------------------------
// Item 1 of #37: the plist is replaced by renaming a fully written, synced
// temporary file over it, so an I/O error can no longer leave the destination
// truncated or half written. Item 2: cooperating invocations of this script
// take an exclusive lock, so the checks and the replacement are not split by
// another ghub-service run. Both are only visible through the filesystem, so
// the tests read the destination and the directory rather than the script.
const LOCK_NAME = '.ghub-service.lock';

for (const failure of ['partial', 'immediate']) {
  test(`SVC-ATOMIC-1: ${failure} write failure leaves the installed plist intact`, () => {
    const f = makeInstallFixture();
    try {
      const original = Buffer.from('operator plist before the failed install\n');
      writeFileSync(f.agent, original);
      chmodSync(f.agent, 0o600);
      const before = statSync(f.agent);
      const hook = join(f.root, 'partial-write.cjs');
      writeFileSync(hook, [
        "const fs = require('node:fs');",
        'const write = fs.writeSync;',
        'fs.writeSync = function(fd, data, ...args) {',
        "  if (Buffer.isBuffer(data) && data.toString('utf8', 0, 5) === '<?xml') {",
        "    if (process.env.GHUB_TEST_PARTIAL_WRITE === 'partial') write.call(this, fd, data, 0, 10, 0);",
        "    throw new Error('injected write failure');",
        '  }',
        '  return write.call(this, fd, data, ...args);',
        '};',
        '',
      ].join('\n'));
      f.env.NODE_OPTIONS = `--require=${hook}`;
      f.env.GHUB_TEST_PARTIAL_WRITE = failure === 'partial' ? 'partial' : 'none';
      const result = f.install('--force');
      assert.notEqual(result.status, 0, 'install must report the failed write');
      assert.match(result.stderr, /cannot safely write/);
      assert.deepEqual(readFileSync(f.agent), original, 'the destination must keep its old bytes');
      assert.equal(statSync(f.agent).mode & 0o777, 0o600, 'the destination must keep its mode');
      assert.equal(statSync(f.agent).ino, before.ino, 'the destination inode must be untouched');
      assert.equal(existsSync(f.log), false, 'launchctl must not run after a failed write');
      assert.deepEqual(readdirSync(dirname(f.agent)).filter((n) => n !== `${LABEL}.plist`), [], 'no temporary or backup file may be left beside the plist');
      assert.equal(readdirSync(f.temp).length, 0, 'the state directory must be cleaned up');
    } finally { f.cleanup(); }
  });
}

test('SVC-ATOMIC-2: a failed fresh install leaves no destination behind', () => {
  const f = makeInstallFixture();
  try {
    const hook = join(f.root, 'partial-write.cjs');
    writeFileSync(hook, [
      "const fs = require('node:fs');",
      'const write = fs.writeSync;',
      'fs.writeSync = function(fd, data, ...args) {',
      "  if (Buffer.isBuffer(data) && data.toString('utf8', 0, 5) === '<?xml') write.call(this, fd, data, 0, 10, 0);",
      '  throw new Error(\'injected write failure\');',
      '};',
      '',
    ].join('\n'));
    f.env.NODE_OPTIONS = `--require=${hook}`;
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot safely write/);
    assert.equal(existsSync(f.agent), false, 'a partial plist must never appear');
    assert.deepEqual(readdirSync(dirname(f.agent)), [], 'the agent directory must hold no leftovers');
    assert.equal(existsSync(f.log), false, 'launchctl must not run');
  } finally { f.cleanup(); }
});

test('SVC-ATOMIC-3: replacing a plist swaps the whole file in one step', () => {
  const f = makeInstallFixture();
  try {
    writeFileSync(f.agent, 'operator plist\n');
    chmodSync(f.agent, 0o600);
    const before = statSync(f.agent);
    const result = f.install('--force');
    assert.equal(result.status, 0, result.stderr);
    const after = statSync(f.agent);
    assert.notEqual(after.ino, before.ino, 'the destination must be replaced by rename, not rewritten in place');
    assert.equal(after.nlink, 1);
    assert.equal(after.size, Buffer.byteLength(readFileSync(f.agent)));
    assert.match(readFileSync(f.agent, 'utf8'), /^<\?xml/);
    assert.equal(after.mode & 0o777, 0o644);
    assert.deepEqual(readdirSync(dirname(f.agent)).filter((n) => n !== `${LABEL}.plist`), [], 'no temporary or backup file may outlive a successful install');
    assert.equal(readdirSync(f.temp).length, 0);
  } finally { f.cleanup(); }
});

test('SVC-ATOMIC-4: a failed previous-copy write aborts before replacing anything', () => {
  const f = makeInstallFixture();
  try {
    const original = Buffer.from('operator plist before the failed install\n');
    writeFileSync(f.agent, original);
    chmodSync(f.agent, 0o600);
    const hook = join(f.root, 'prev-write.cjs');
    writeFileSync(hook, [
      "const fs = require('node:fs');",
      'const write = fs.writeFileSync;',
      'fs.writeFileSync = function(p, ...rest) {',
      "  if (typeof p === 'string' && /ghub-service-rollback\\.[^/]+\\/previous$/.test(p)) throw new Error('injected previous-copy failure');",
      '  return write.call(this, p, ...rest);',
      '};',
      '',
    ].join('\n'));
    f.env.NODE_OPTIONS = `--require=${hook}`;
    const result = f.install('--force');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot safely write/);
    assert.deepEqual(readFileSync(f.agent), original);
    assert.deepEqual(readdirSync(dirname(f.agent)).filter((n) => n !== `${LABEL}.plist`), []);
    assert.equal(existsSync(f.log), false, 'launchctl must not run');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-1: a held lock makes install fail closed without touching the plist', () => {
  const f = makeInstallFixture();
  try {
    const lock = join(dirname(f.agent), LOCK_NAME);
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
    const result = f.install();
    assert.notEqual(result.status, 0, 'a second invocation must not proceed');
    assert.match(result.stderr, /another|in progress/i);
    assert.equal(existsSync(f.agent), false, 'no plist may be written');
    assert.equal(existsSync(f.log), false, 'launchctl must not be called');
    assert.ok(existsSync(lock), 'a held lock belongs to its holder, not to this run');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-2: a lock left by a dead process is taken over', () => {
  const f = makeInstallFixture();
  try {
    const lock = join(dirname(f.agent), LOCK_NAME);
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), '2147483646\n');
    const result = f.install();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(f.agent));
    assert.equal(existsSync(lock), false, 'the taken-over lock must be released');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-3: the lock is released after a successful and after a refused install', () => {
  const f = makeInstallFixture();
  try {
    let result = f.install();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(dirname(f.agent), LOCK_NAME)), false, 'a successful install must release the lock');
    result = f.install('--bogus-option');
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(dirname(f.agent), LOCK_NAME)), false, 'a refused install must release the lock');
  } finally { f.cleanup(); }
});

test('SVC-LOCK-4: uninstall honours a held lock', () => {
  const f = makeUninstallFixture();
  try {
    const lock = join(dirname(f.agent), LOCK_NAME);
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
    const result = f.uninstall();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /another|in progress/i);
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n', 'the plist must survive');
  } finally { f.cleanup(); }
});

// ---------------------------------------------------------------------------
// Item 3 of #37: the wording launchctl uses is not an API. What establishes
// that this job is absent is the exact status and a message that names this
// label in this uid's gui domain; the prefix and the spacing around it are not
// load-bearing, so an OS message change must not force a code patch.
test('SVC-ABSENT-1: an absence message with different wording is still evidence', () => {
  const uid = process.getuid();
  for (const message of [
    `Could not find service "${LABEL}" in domain for user gui: ${uid}`,
    `Bad request.\nCould not find service "${LABEL}" in domain for user gui: ${uid}\n`,
  ]) {
    const f = makeUninstallFixture({ printStatus: 113, printError: message });
    try {
      const status = f.status();
      assert.equal(status.status, 0, status.stderr);
      assert.ok(status.stdout.includes(`job: not loaded (${LABEL})`), status.stdout);
      const removed = f.uninstall();
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(existsSync(f.agent), false);
    } finally { f.cleanup(); }
  }
});

test('SVC-ABSENT-2: a message about another domain is not evidence', () => {
  const f = makeUninstallFixture({
    printStatus: 113,
    printError: `Could not find service "${LABEL}" in domain for user gui: 999999999`,
  });
  try {
    const status = f.status();
    assert.ok(status.stdout.includes(`job: unknown (${LABEL})`), status.stdout);
    const removed = f.uninstall();
    assert.notEqual(removed.status, 0);
    assert.equal(readFileSync(f.agent, 'utf8'), 'operator plist\n');
  } finally { f.cleanup(); }
});

test('SVC-ABSENT-3: a message naming another job is not evidence', () => {
  const uid = process.getuid();
  const f = makeUninstallFixture({
    printStatus: 113,
    printError: `Could not find service "${LABEL}-extra" in domain for user gui: ${uid}`,
  });
  try {
    const status = f.status();
    assert.ok(status.stdout.includes(`job: unknown (${LABEL})`), status.stdout);
  } finally { f.cleanup(); }
});

test('SVC-LOCK-5: a first install on a machine without the agent directory still works', () => {
  const f = makeInstallFixture();
  try {
    rmSync(join(f.root, 'home'), { recursive: true, force: true });
    const result = f.install();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(f.agent), 'the plist must be installed');
    assert.equal(existsSync(join(dirname(f.agent), LOCK_NAME)), false, 'the lock must not survive the run');
  } finally { f.cleanup(); }
});

// ---------------------------------------------------------------------------
// Issue #66: uninstall must not boot out or unlink a job/plist replaced
// between launchctl print and bootout/unlink. All tests use an isolated temp
// HOME and a fake launchctl; no real launchd service is ever contacted.
function formatLaunchctlPrint({
  uid = process.getuid(),
  label = LABEL,
  path,
  type = 'LaunchAgent',
  program = '/opt/homebrew/bin/node',
  args = ['/opt/homebrew/bin/node', '/repo-a/tools/ghub-dashboard.mjs'],
  workingDir = '/repo-a',
  stdoutPath = '/tmp/ghub-a.log',
  stderrPath = '/tmp/ghub-a.log',
  envVars = { GHUB_DASHBOARD_PORT: DEFAULT_PORT, GHUB_EVENTS_DIR: '/repo-a/events' },
  properties = 'keepalive | runstate | inferred program',
  activeCount = 1,
  state = 'running',
  runs = 1,
  pid = 12345,
  forks = 0,
  execs = 1,
  immediateReason = 'speculative',
  lastExitCode = '(never exited)',
} = {}) {
  const envLines = Object.entries(envVars).map(([k, v]) => `\t\t${k} => ${v}`).join('\n');
  const argLines = args.map((a) => `\t\t${a}`).join('\n');
  return [
    `gui/${uid}/${label} = {`,
    `\tactive count = ${activeCount}`,
    `\tpath = ${path}`,
    `\ttype = ${type}`,
    `\tstate = ${state}`,
    '',
    `\tprogram = ${program}`,
    `\targuments = {`,
    argLines,
    `\t}`,
    '',
    `\tworking directory = ${workingDir}`,
    '',
    `\tstdout path = ${stdoutPath}`,
    `\tstderr path = ${stderrPath}`,
    `\tenvironment = {`,
    envLines,
    `\t}`,
    '',
    `\tdomain = gui/${uid} [100003]`,
    `\truns = ${runs}`,
    `\tpid = ${pid}`,
    `\timmediate reason = ${immediateReason}`,
    `\tforks = ${forks}`,
    `\texecs = ${execs}`,
    `\tlast exit code = ${lastExitCode}`,
    '',
    `\tproperties = ${properties}`,
    '}',
    '',
  ].join('\n');
}

function makeUninstallRaceFixture({
  agentContent = 'original operator plist\n',
  print1Options = {},
  print2Options = null,
  print2Status = 0,
  print2Error = '',
  swapOnPrint2 = '',
  swapOnBootout = '',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghub-uninstall-race-'));
  const home = join(root, 'home');
  const agentDir = join(home, 'Library', 'LaunchAgents');
  const agent = join(agentDir, `${LABEL}.plist`);
  const bin = join(root, 'bin');
  const log = join(root, 'launchctl.log');
  const countFile = join(root, 'print-count');
  const print1File = join(root, 'print-1.txt');
  const print2File = join(root, 'print-2.txt');
  const victim = join(root, 'victim');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(agent, agentContent);
  writeFileSync(victim, 'victim must remain unchanged\n');

  const p1 = formatLaunchctlPrint({ path: agent, ...print1Options });
  const p2 = print2Status !== 0
    ? print2Error
    : formatLaunchctlPrint({ path: agent, ...(print2Options || print1Options) });
  writeFileSync(print1File, p1);
  writeFileSync(print2File, p2);

  const fake = join(bin, 'launchctl');
  writeFileSync(fake, [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$GHUB_TEST_LAUNCHCTL_LOG"',
    'case "$1" in',
    '  print)',
    '    count=0',
    '    [ -f "$GHUB_TEST_PRINT_COUNT" ] && count="$(cat "$GHUB_TEST_PRINT_COUNT")"',
    '    count=$((count + 1))',
    '    printf "%s\\n" "$count" > "$GHUB_TEST_PRINT_COUNT"',
    '    if [ "$count" -eq 1 ]; then',
    '      cat "$GHUB_TEST_PRINT_1"',
    '      exit 0',
    '    fi',
    '    if [ "$GHUB_TEST_SWAP_ON_PRINT2" = "regular" ]; then',
    '      tmp="${GHUB_TEST_AGENT}.replacement.$$"',
    '      printf "replacement plist before bootout\\n" > "$tmp"',
    '      /bin/mv "$tmp" "$GHUB_TEST_AGENT"',
    '    fi',
    '    if [ "$GHUB_TEST_PRINT_2_STATUS" -ne 0 ]; then',
    '      cat "$GHUB_TEST_PRINT_2" >&2',
    '      exit "$GHUB_TEST_PRINT_2_STATUS"',
    '    fi',
    '    cat "$GHUB_TEST_PRINT_2"',
    '    exit 0 ;;',
    '  bootout)',
    '    if [ "$GHUB_TEST_SWAP_ON_BOOTOUT" = "regular" ]; then',
    '      tmp="${GHUB_TEST_AGENT}.replacement.$$"',
    '      printf "replacement plist after bootout\\n" > "$tmp"',
    '      /bin/mv "$tmp" "$GHUB_TEST_AGENT"',
    '    elif [ "$GHUB_TEST_SWAP_ON_BOOTOUT" = "symlink" ]; then',
    '      /bin/rm -f "$GHUB_TEST_AGENT"',
    '      /bin/ln -s "$GHUB_TEST_VICTIM" "$GHUB_TEST_AGENT"',
    '    fi',
    '    exit 0 ;;',
    '  *) exit 64 ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(fake, 0o755);

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
    GHUB_TEST_LAUNCHCTL_LOG: log,
    GHUB_TEST_PRINT_COUNT: countFile,
    GHUB_TEST_PRINT_1: print1File,
    GHUB_TEST_PRINT_2: print2File,
    GHUB_TEST_PRINT_2_STATUS: String(print2Status),
    GHUB_TEST_SWAP_ON_PRINT2: swapOnPrint2,
    GHUB_TEST_SWAP_ON_BOOTOUT: swapOnBootout,
    GHUB_TEST_AGENT: agent,
    GHUB_TEST_VICTIM: victim,
  };
  return {
    root, agent, log, victim,
    uninstall: () => spawnSync('/bin/bash', [SCRIPT, 'uninstall'], { env, encoding: 'utf8' }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('SVC-UNINSTALL-RACE-1 (control): unchanged loaded job succeeds and removes the plist', () => {
  const f = makeUninstallRaceFixture();
  try {
    const result = f.uninstall();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.agent), false, 'unchanged plist should be removed');
    assert.match(result.stdout, /removed/);
    assert.match(readFileSync(f.log, 'utf8'), /^bootout /m);
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-1: job path swapped between print and bootout fails closed without bootout', () => {
  const f = makeUninstallRaceFixture({
    print2Options: { path: '/tmp/other-checkout/com.anima.garden-hub-dashboard.plist' },
  });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when the loaded job path changes');
    assert.match(result.stderr, /changed/i);
    assert.match(result.stderr, /verify.*manual|manual.*verif/i);
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m, 'bootout must never be called');
    assert.equal(readFileSync(f.agent, 'utf8'), 'original operator plist\n', 'plist must stay intact');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-1: job program/arguments swapped between print and bootout fails closed without bootout', () => {
  const f = makeUninstallRaceFixture({
    print2Options: {
      program: '/usr/local/bin/node',
      args: ['/usr/local/bin/node', '/repo-b/tools/ghub-dashboard.mjs'],
    },
  });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when program/arguments change');
    assert.match(result.stderr, /changed/i);
    assert.match(result.stderr, /verify.*manual|manual.*verif/i);
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m, 'bootout must never be called');
    assert.equal(readFileSync(f.agent, 'utf8'), 'original operator plist\n', 'plist must stay intact');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-2: on-disk plist replaced between print and bootout fails closed without bootout', () => {
  const f = makeUninstallRaceFixture({ swapOnPrint2: 'regular' });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when on-disk plist is replaced');
    assert.match(result.stderr, /changed/i);
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m, 'bootout must never be called');
    assert.equal(readFileSync(f.agent, 'utf8'), 'replacement plist before bootout\n', 'replacement plist must remain in place');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-3: job disappearing before bootout fails closed without bootout', () => {
  const uid = process.getuid();
  const f = makeUninstallRaceFixture({
    print2Status: 113,
    print2Error: `Bad request.\nCould not find service "${LABEL}" in domain for user gui: ${uid}\n`,
  });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when job disappears before bootout');
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m, 'bootout must never be called');
    assert.equal(readFileSync(f.agent, 'utf8'), 'original operator plist\n', 'plist must remain in place');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-3: print error on re-verification before bootout fails closed without bootout', () => {
  const f = makeUninstallRaceFixture({
    print2Status: 13,
    print2Error: 'Permission denied\n',
  });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when re-verification print fails');
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^bootout /m, 'bootout must never be called');
    assert.equal(readFileSync(f.agent, 'utf8'), 'original operator plist\n', 'plist must remain in place');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-4: on-disk plist replaced after bootout before unlink fails closed and keeps replacement', () => {
  const f = makeUninstallRaceFixture({ swapOnBootout: 'regular' });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when plist is replaced after bootout');
    assert.match(result.stderr, /changed/i);
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.equal(readFileSync(f.agent, 'utf8'), 'replacement plist after bootout\n', 'replacement plist must remain in place');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-4: on-disk plist swapped to symlink after bootout before unlink fails closed and keeps symlink', () => {
  const f = makeUninstallRaceFixture({ swapOnBootout: 'symlink' });
  try {
    const result = f.uninstall();
    assert.notEqual(result.status, 0, 'uninstall must fail closed when plist is swapped to symlink after bootout');
    assert.match(result.stderr, /changed/i);
    assert.match(result.stderr, /plist not removed/i);
    assert.doesNotMatch(result.stdout, /removed/);
    assert.ok(lstatSync(f.agent).isSymbolicLink(), 'symlink must remain in place');
    assert.equal(readlinkSync(f.agent), f.victim);
    assert.equal(readFileSync(f.victim, 'utf8'), 'victim must remain unchanged\n');
  } finally { f.cleanup(); }
});

test('SVC-UNINSTALL-RACE-5: volatile launchctl print fields changing still succeeds and removes the plist', () => {
  const f = makeUninstallRaceFixture({
    print1Options: {
      activeCount: 1,
      state: 'running',
      runs: 1,
      pid: 12345,
      forks: 0,
      execs: 1,
      immediateReason: 'speculative',
      lastExitCode: '(never exited)',
    },
    print2Options: {
      activeCount: 0,
      state: 'waiting',
      runs: 4,
      pid: 54321,
      forks: 2,
      execs: 4,
      immediateReason: 'ipc (mach)',
      lastExitCode: '0',
    },
  });
  try {
    const result = f.uninstall();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(f.agent), false, 'plist should be removed when only volatile fields changed');
    assert.match(result.stdout, /removed/);
    assert.match(readFileSync(f.log, 'utf8'), /^bootout /m);
  } finally { f.cleanup(); }
});
