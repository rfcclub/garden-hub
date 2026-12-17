import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca invokes Vitest; the installer regressions use node:test. Run the
// existing named Node case and validate its TAP summary instead of treating a
// coverage mapping as evidence that the underlying test ran.
function runNodeCases(prefix: string) {
  const path = fileURLToPath(new URL('../../tools/ghub-service.test.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', `^${prefix}:`, path,
  ], { encoding: 'utf8', timeout: 60000 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  expect(run.error, output).toBeUndefined();
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# Subtest: ${prefix}:`);
  expect(output).toMatch(new RegExp(`^ok \\d+ - ${prefix}:`, 'm'));
  for (const line of ['# fail 0', '# cancelled 0', '# skipped 0']) {
    expect(output).toContain(`${line}\n`);
  }
  expect(output).not.toMatch(/^not ok /m);
  return output;
}

// The unset render and the "no secret installed" case are the same run as the
// configured ones; each scenario names the case that actually proves it.
const cases: Record<string, string> = {
  'SVC-CONFIG-1': 'installer-accepts-the-work-database-and-an-access-token-unset-configuration-renders-the-previous-plist',
  'SVC-CONFIG-2': 'installer-accepts-the-work-database-and-an-access-token-configured-work-database',
  'SVC-CONFIG-3': 'installer-accepts-the-work-database-and-an-access-token-configured-token-file',
  'SVC-CONFIG-4': 'installer-accepts-the-work-database-and-an-access-token-path-values-are-xml-escaped',
  'SVC-CONFIG-5': 'a-configured-path-is-used-or-refused-never-defaulted-unusable-work-database',
  'SVC-CONFIG-6': 'a-configured-path-is-used-or-refused-never-defaulted-unusable-token-file',
  'SVC-CONFIG-7': 'a-configured-path-is-used-or-refused-never-defaulted-configured-install-proceeds',
};

for (const [prefix, scenario] of Object.entries(cases)) {
  test(scenario, () => { runNodeCases(prefix); });
}

test('the-token-itself-never-enters-the-plist-raw-token-in-the-environment', () => {
  // SVC-CONFIG-3 and SVC-CONFIG-5 assert the token value is absent; the raw
  // token in the environment is the refusal that keeps it out of the plist.
  expect(runNodeCases('SVC-CONFIG-5')).toContain('must not be installed into the plist');
});

test('the-token-itself-never-enters-the-plist-installed-plist-has-no-secret', () => {
  expect(runNodeCases('SVC-CONFIG-7')).toContain('the installed plist must not hold the token');
});
