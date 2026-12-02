import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const regressionFile = fileURLToPath(new URL('./stdio-regression.node.mjs', import.meta.url));

function runRegressions(pattern: string, expectedTests: number) {
  const run = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', pattern, regressionFile,
  ], { encoding: 'utf8', timeout: 5000 });
  const output = run.stdout + run.stderr;
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# tests ${expectedTests}\n`);
  expect(output).toContain(`# pass ${expectedTests}\n`);
}

test('malformed initialize is isolated from its neighbors', () => {
  runRegressions('^MCP-005:', 1);
});

test('batch handler failures preserve order and notification silence', () => {
  runRegressions('^MCP-00[67]:', 2);
});

test('single handler failures preserve the transport', () => {
  runRegressions('^MCP-008 ', 2);
});
