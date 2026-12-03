import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca invokes Vitest; the dashboard regressions use node:test. Run the
// existing named Node test and validate its TAP summary instead of treating a
// coverage mapping as evidence that the underlying test ran.
function runNodeCase(file: string, prefix: string) {
  const path = fileURLToPath(new URL(`../../tools/${file}`, import.meta.url));
  const run = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', `^${prefix}:`, path,
  ], { encoding: 'utf8', timeout: 10000 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# Subtest: ${prefix}:`);
  expect(output).toContain(`ok 1 - ${prefix}:`);
  for (const line of ['# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']) {
    expect(output).toContain(`${line}\n`);
  }
  expect(output).not.toMatch(/^not ok /m);
}

const backend = (prefix: string) => runNodeCase('ghub-dashboard.test.mjs', prefix);
const client = (prefix: string) => runNodeCase('ghub-dashboard-client.test.mjs', prefix);

test('missing classification rule', () => backend('QUEUE-2-01'));
test('allowlist casing', () => backend('QUEUE-2-03'));
test('unavailable database', () => backend('QUEUE-2-01'));
test('old source', () => backend('QUEUE-2-02'));
test('no synchronization proof', () => backend('QUEUE-2-02'));
test('matching row after unrelated rows', () => backend('QUEUE-2-04'));
test('more matching rows than the cap', () => backend('QUEUE-2-05'));
test('distinct rows sharing an issue', () => backend('QUEUE-2-07'));
test('insert between pages', () => backend('QUEUE-2-06'));
test('more than one hundred rows', () => backend('QUEUE-2-06'));
test('changed source', () => client('QUEUE-UI-1'));
test('unmount', () => client('QUEUE-UI-2'));
test('nonresponsive source', () => { client('QUEUE-TIMEOUT-1'); client('QUEUE-TIMEOUT-2'); });
test('unsafe stored content', () => { backend('QUEUE-2-03'); client('QUEUE-UI-4'); client('QUEUE-UI-14'); });
test('a missing Node test is an infrastructure failure', () => {
  expect(() => backend('QUEUE-2-DOES-NOT-EXIST')).toThrow();
});
