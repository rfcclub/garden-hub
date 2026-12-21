import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca selects this adapter; the actual behavior assertion is the Node test.
function runCase(name: string) {
  const file = fileURLToPath(new URL('../../tools/ghub-dashboard-overview-ui.test.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', `^${name}$`, file,
  ], { encoding: 'utf8', timeout: 30000 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  expect(run.error, output).toBeUndefined();
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# Subtest: ${name}\n`);
  expect(output).toContain(`ok 1 - ${name}\n`);
  for (const line of ['# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0']) {
    expect(output).toContain(`${line}\n`);
  }
  expect(output).not.toMatch(/^not ok /m);
}

test('separate orders', () => {
  runCase('Floor separates current orders from finished work');
  runCase('Floor keeps long lanes compact without losing orders');
});
test('missing orders', () => runCase('Floor missing orders do not imply zero work'));
