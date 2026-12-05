// Test-only adapter.  A Node child returning zero is not enough: Node can
// report a synthetic passing file subtest when no requested test matched.
import { AssertionError } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = fileURLToPath(new URL('./rowid.node.mjs', import.meta.url));

export function runRaw(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', `--test-name-pattern=^${escaped}$`, fixture,
  ], { cwd: root, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
}

function infrastructureError(result, message) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? '');
  const stderr = typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? '');
  return new Error(`${message}\n--- node stdout ---\n${stdout}\n--- node stderr ---\n${stderr}`);
}

function exactTotal(result, tap, field, expected) {
  const matches = [...tap.matchAll(new RegExp(`^# ${field} (\\d+)$`, 'gm'))];
  if (matches.length !== 1 || Number(matches[0][1]) !== expected) {
    throw infrastructureError(result, `Missing, ambiguous or unexpected TAP ${field} total`);
  }
}

export function checkNodeResult(result, name) {
  if (typeof name !== 'string' || !name || /[\r\n]/.test(name)) {
    throw infrastructureError(result, 'An exact single-line subtest name is required');
  }
  if (!result || result.error || result.signal !== null || typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string' || ![0, 1].includes(result.status)) {
    throw infrastructureError(result, 'The node:test child could not complete normally');
  }
  const tap = result.stdout;
  if (/^(?:ok|not ok)\s+\d+\s+-.*#\s*(?:SKIP|TODO)\b/im.test(tap)) {
    throw infrastructureError(result, 'TAP contains a skipped or TODO test');
  }
  const subtests = [...tap.matchAll(/^# Subtest: (.+)$/gm)].map((match) => match[1]);
  if (subtests.length !== 1 || subtests[0] !== name) {
    throw infrastructureError(result, 'TAP subtest names do not match the expected case');
  }
  const outcomes = [...tap.matchAll(/^(ok|not ok) (\d+) - (.+)$/gm)];
  const expectedOutcome = result.status === 0 ? 'ok' : 'not ok';
  if (outcomes.length !== 1 || outcomes[0][1] !== expectedOutcome || outcomes[0][2] !== '1' || outcomes[0][3] !== name) {
    throw infrastructureError(result, 'TAP result does not match the requested case and child exit');
  }
  for (const [field, count] of [['tests', 1], ['pass', result.status === 0 ? 1 : 0], ['fail', result.status === 0 ? 0 : 1], ['cancelled', 0], ['skipped', 0], ['todo', 0]]) {
    exactTotal(result, tap, field, count);
  }
  if (result.status === 0) return 1;

  const diagnostic = tap.match(/^not ok 1 - .+\r?\n  ---\r?\n([\s\S]*?)^  \.\.\.\r?$/m);
  const fields = ["type: 'test'", "failureType: 'testCodeFailure'", "code: 'ERR_ASSERTION'", "name: 'AssertionError'"];
  if (!diagnostic || fields.some((field) => diagnostic[1].split('\n').filter((line) => line.trimEnd() === `  ${field}`).length !== 1)) {
    throw infrastructureError(result, 'The failed Node case is not a uniquely identified assertion failure');
  }
  // An assertion in fixture setup still looks like an assertion in the test
  // body to TAP.  Inspect the retained output when classifying a real RED.
  throw new AssertionError({ message: `The named Node subtest failed an assertion:\n--- node stdout ---\n${tap}\n--- node stderr ---\n${result.stderr}` });
}

export function runNodeCase(name) {
  return checkNodeResult(runRaw(name), name);
}
