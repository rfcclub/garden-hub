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

test('independent reads', () => runCase('ghub-reasonix-live.test.mjs', 'reads status and inbox independently and preserves partial observations'));
test('safe configuration', () => runCase('ghub-reasonix-live.test.mjs', 'requires explicit safe configuration and a host client'));
test('schema failure', () => runCase('ghub-reasonix-live.test.mjs', 'invalid schema marks reads incomplete while retaining independent evidence'));
test('bounded payloads', () => runCase('ghub-reasonix-bounds.test.mjs', 'bounds 1001 inbox items and 101 decisions'));
test('partial projection', () => runCase('ghub-reasonix-integration-blocker.test.mjs', 'partial adapter read retains the row and reports failure'));
