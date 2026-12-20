import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// Orca selects this adapter; the actual behavior assertion is the Node test.
function runCase(name: string) {
  const file = fileURLToPath(new URL('../../tools/ghub-owner-relay.test.mjs', import.meta.url));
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
test('ordinary message without a token stays unverified', () => runCase('ordinary message without a token has unverified owner attribution'));
test('a caller cannot turn forged proof or its own claim into owner attribution', () => runCase('a caller cannot turn forged proof or its own claim into owner attribution'));
test('a sender cannot add owner verification by setting message fields', () => runCase('a sender cannot add owner verification by setting message fields'));
test('owner assertion binds the displayed command and is consumed once', () => runCase('owner assertion binds the displayed command and is consumed once'));
test('receiver proof covers every field and a replay fails after restart', () => runCase('receiver proof covers every field and a replay fails after restart'));
test('online verification through MCP rejects a lost or stale confirmation', () => runCase('online verification through MCP rejects a lost or stale confirmation'));
test('two processes racing to redeem a token have one winner', () => runCase('two processes racing to redeem a token have one winner'));
test('protected owner view displays exact pending details and requires a verified deployment policy', () => runCase('protected owner view displays exact pending details and requires a verified deployment policy'));
test('missing deployment evidence disables issuance even with a valid assertion', () => runCase('missing deployment evidence disables issuance even with a valid assertion'));
test('receiver requires an independently resolved matching operation', () => runCase('receiver requires an independently resolved matching operation'));
test('failed confirmation stays unverified', () => runCase('offline timeout and failed ledger writes never confirm attribution'), 15000);
test('first enrollment has one winner', () => runCase('first enrollment admits one authorized process and rejects impostors'), 15000);
test('owner cancellation yields no token', () => runCase('owner cancellation or a failed prompt yields no assertion and no token'));
test('unavailable credential policy never issues', () => runCase('an unavailable or non-affirmative credential policy never confirms or issues'));
test('action downgrade is rejected', () => runCase('a token cannot be downgraded or redirected to a weaker action'));
test('failure diagnostics are redacted', () => runCase('failure paths return no detail and print no secrets'));
