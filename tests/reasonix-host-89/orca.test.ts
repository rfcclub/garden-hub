import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

function runCase(file: string, name: string) {
  const path = fileURLToPath(new URL(`../../tools/${file}`, import.meta.url));
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern', `^${name}$`, path], { encoding: 'utf8', timeout: 30000 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  expect(run.error, output).toBeUndefined();
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# Subtest: ${name}\n`);
  expect(output).toContain(`ok 1 - ${name}\n`);
  for (const line of ['# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0']) expect(output).toContain(`${line}\n`);
  expect(output).not.toMatch(/^not ok /m);
}
test('explicit-runtime', () => runCase('ghub-dashboard.test.mjs', 'DASH-RX-1: local runtime retains partial rows and uses separate credentials'));
test('invalid-configuration', () => runCase('ghub-dashboard.test.mjs', 'DASH-RX-2: invalid runtime configuration fails before listening'));
