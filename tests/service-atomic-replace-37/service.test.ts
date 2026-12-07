// The service's real assertions use node:test. This adapter lets the Orca
// Vitest reporter execute those same assertions for each standard scenario.
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';

const scenarios: Array<[string, string, number]> = [
  ['replace-the-plist-without-an-incomplete-state-a-write-fails-partway', '^SVC-ATOMIC-1:', 2],
  ['replace-the-plist-without-an-incomplete-state-a-fresh-install-fails-partway', '^SVC-ATOMIC-2:', 1],
  ['replace-the-plist-without-an-incomplete-state-a-replacement-succeeds', '^SVC-ATOMIC-3:', 1],
  ['serialise-cooperating-runs-another-run-holds-the-lock', '^SVC-LOCK-[14]:', 2],
  ['serialise-cooperating-runs-a-lock-was-left-by-a-dead-process', '^SVC-LOCK-[28]:', 2],
  ['serialise-cooperating-runs-a-child-inherits-the-lock-descriptor', '^SVC-LOCK-9:', 1],
  ['serialise-cooperating-runs-two-contenders-start-together', '^SVC-LOCK-7:', 1],
  ['serialise-cooperating-runs-uninstall-on-a-fresh-home', '^SVC-LOCK-6:', 1],
  ['serialise-cooperating-runs-platform-detection-fails', '^SVC-LOCK-10:', 1],
  ['serialise-cooperating-runs-the-command-finishes-or-is-refused', '^SVC-LOCK-3:', 1],
  ['detect-an-absent-job-by-meaning-not-by-exact-wording-the-absence-message-is-worded-differently', '^SVC-ABSENT-(1|6):', 2],
  ['detect-an-absent-job-by-meaning-not-by-exact-wording-the-message-names-another-domain', '^SVC-ABSENT-2:', 1],
  ['detect-an-absent-job-by-meaning-not-by-exact-wording-the-message-names-another-job', '^SVC-ABSENT-3:', 1],
  ['detect-an-absent-job-by-meaning-not-by-exact-wording-conflicting-output-names-the-target-on-a-separate-line', '^SVC-ABSENT-4:', 3],
  ['detect-an-absent-job-by-meaning-not-by-exact-wording-the-status-is-not-113', '^SVC-ABSENT-5:', 1],
];

test.each(scenarios)('[%s] executes the service assertions', (_id, pattern, minimumPassed) => {
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, 'tools/ghub-service.test.mjs',
  ], { encoding: 'utf8', timeout: 30000 });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error) throw new Error(`Unable to run node:test: ${result.error.message}`);
  const tests = /^# tests (\d+)$/m.exec(output);
  if (!tests || Number(tests[1]) < minimumPassed) {
    throw new Error(`The selected node:test assertions were not executed:\n${output}`);
  }
  expect(result.status, output).toBe(0);
  const passes = /^# pass (\d+)$/m.exec(output);
  expect(passes, output).not.toBeNull();
  expect(Number(passes?.[1]), output).toBeGreaterThanOrEqual(minimumPassed);
}, 40000);
