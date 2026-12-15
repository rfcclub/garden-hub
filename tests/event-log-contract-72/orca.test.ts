import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca invokes Vitest; the event-log regressions use node:test. Run the named
// Node case and validate its TAP summary instead of treating a coverage mapping
// as evidence that the underlying test ran. A failing case in RED or GREEN
// fails this assertion: the summary is checked, not only the exit status.
function runNodeCase(id: string) {
  const path = fileURLToPath(new URL('../../tools/ghub-log-contract.test.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', `^${id}:`, path,
  ], { encoding: 'utf8', timeout: 30000 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  expect(run.status, output).toBe(0);
  expect(output).toContain(`# Subtest: ${id}:`);
  expect(output).toContain(`ok 1 - ${id}:`);
  for (const line of ['# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']) {
    expect(output).toContain(`${line}\n`);
  }
  expect(output).not.toMatch(/^not ok /m);
}

test('a line at the ceiling is accepted and one byte more is rejected', () => runNodeCase('EVL-001'));
test('a multi-byte payload reaches the ceiling by bytes', () => runNodeCase('EVL-002'));
test('the newline delimiter is outside the ceiling', () => runNodeCase('EVL-003'));
test('append rejects an over-limit event and writes no bytes', () => runNodeCase('EVL-004'));
test('pre-flight and append agree across a mutation', () => runNodeCase('EVL-005'));
test('the rejection message never carries the payload', () => runNodeCase('EVL-006'));
test('three read paths agree on a mixed store', () => runNodeCase('EVL-007'));
test('the CLI tail reports the count instead of printing unvalidated lines', () => runNodeCase('EVL-008'));
test('a dropped record in the range is reported with its reason', () => runNodeCase('EVL-009'));
test('unfinished trailing write and oversized record stay distinguishable', () => runNodeCase('EVL-010'));
test('a record that spans a page boundary is counted once', () => runNodeCase('EVL-011'));
test('a page cut short is not indistinguishable from an empty range', () => runNodeCase('EVL-012'));
test('the events endpoint reports the loss it scanned', () => runNodeCase('EVL-013'));
test('the total bound stops the detailed read and says so', () => runNodeCase('EVL-014'));
test('a per-record oversize is not reported as a total-bound truncation', () => runNodeCase('EVL-015'));
test('the source file is unchanged after a read', () => runNodeCase('EVL-016'));
test('a session whose only record was dropped has no row', () => runNodeCase('EVL-017'));
test('a dropped line with no validatable session id is not turned into a row', () => runNodeCase('EVL-018'));
test('readEvents no longer returns records the bounded readers reject', () => runNodeCase('EVL-019'));
test('a bound smaller than one record still marks the read incomplete', () => runNodeCase('EVL-020'));
test('the detailed reader does not follow a link or read a non-regular file', () => runNodeCase('EVL-021'));
test('the paged reader does not follow a link or read a non-regular file', () => runNodeCase('EVL-022'));
test('a missing Node case is an infrastructure failure', () => {
  expect(() => runNodeCase('EVL-DOES-NOT-EXIST')).toThrow();
});
