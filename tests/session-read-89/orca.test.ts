import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca selects this adapter; the actual behavior assertion is the Node test.
function runCase(name: string) {
  const file = fileURLToPath(new URL('../../tools/ghub-sessions.test.mjs', import.meta.url));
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
test('partial read preserves rows', () => runCase('SESSION-143: partial adapter reads retain rows without certifying coverage'));
test('wrapped partial read', () => runCase('SESSION-144: wrapped partial reads preserve coverage and rows'));
test('four adapter identities', () => runCase('SESSION-145: identical local IDs survive composition across four adapters'));
test('nested coverage', () => runCase('SESSION-146: composition preserves nested coverage without overriding another adapter'));
