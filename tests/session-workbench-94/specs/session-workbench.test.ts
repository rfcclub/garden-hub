import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// The behaviour lives in node:test files, so each Orca id shells out to the
// named Node case and validates its TAP summary. A renamed or missing case is
// an infrastructure failure, not a silent pass — the same bridge
// event-log-contract-72 and ghub-mcp-stdio-error-isolation use.
function runNodeCase(file: string, id: string): void {
  const path = fileURLToPath(new URL(`../../../tools/${file}`, import.meta.url));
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

const HOST = 'ghub-transport-host.test.mjs';
const CHANGES = 'ghub-session-changes.test.mjs';
const POLICY = 'ghub-transport-policy.test.mjs';
const DISCLOSURE = 'ghub-answer-disclosure.test.mjs';

test('start work: refused with 503 naming the missing peer', () => runNodeCase(HOST, 'HOST-4'));
test('start work: start delegates to the adapter', () => runNodeCase(HOST, 'HOST-6'));
test('interrupt and resume: interrupt records a request', () => runNodeCase(HOST, 'HOST-5b'));
test('interrupt and resume: unknown resume is unknown', () => runNodeCase(HOST, 'HOST-8'));
test('interrupt and resume: missing id refused before the adapter', () => runNodeCase(HOST, 'HOST-9'));
test('changes view: changed workspace reports files', () => runNodeCase(CHANGES, 'CHANGES-1'));
test('changes view: unreadable workspace is unavailable', () => runNodeCase(CHANGES, 'CHANGES-3'));
test('changes view: bounded read reports withheld', () => runNodeCase(CHANGES, 'CHANGES-8'));
test('changes view: request cannot choose a directory', () => runNodeCase(CHANGES, 'CHANGES-14'));
test('terminal attach: reported unsupported with a reason', () => runNodeCase(DISCLOSURE, 'DISCLOSURE-1'));
test('policy: documented destructive command refused', () => runNodeCase(POLICY, 'POLICY-1'));
test('policy: ordinary instruction admitted', () => runNodeCase(POLICY, 'POLICY-3'));
test('policy: scope is the forwarded fields', () => runNodeCase(POLICY, 'POLICY-5'));
test('disclosure: host-derived surfaces follow configuration', () => runNodeCase(DISCLOSURE, 'DISCLOSURE-3'));
