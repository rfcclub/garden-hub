import { AssertionError } from 'node:assert';
import { spawnSync } from 'node:child_process';

function infrastructureError(result, message) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? '');
  const stderr = typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? '');
  return new Error(`${message}\n--- node stdout ---\n${stdout}\n--- node stderr ---\n${stderr}`);
}

function checkNames(result, names) {
  if (!Array.isArray(names) || names.length === 0 || names.some((name) => typeof name !== 'string' || !name || /[\r\n]/.test(name)) || new Set(names).size !== names.length) {
    throw infrastructureError(result, 'Distinct, non-empty single-line test names are required');
  }
}

function exactCounts(result, tap, field, expected) {
  const values = [...tap.matchAll(new RegExp(`^# ${field} (\\d+)$`, 'gm'))];
  if (values.length !== 1 || Number(values[0][1]) !== expected) {
    throw infrastructureError(result, `Missing, ambiguous or unexpected TAP ${field} total`);
  }
}

// This adapter is test-only: a successful child exit by itself is not proof
// that Node actually ran the named test. In particular, no matching case can
// still produce a passing synthetic file subtest in the TAP totals.
export function checkHttpTestResult(result, expectedNames) {
  checkNames(result, expectedNames);
  if (!result || result.error || result.signal !== null || typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string' || ![0, 1].includes(result.status)) {
    throw infrastructureError(result, 'The node:test child could not complete normally');
  }
  const tap = result.stdout;
  if (/^(?:ok|not ok)\s+\d+\s+-.*#\s*(?:SKIP|TODO)\b/im.test(tap)) {
    throw infrastructureError(result, 'TAP contains a skipped or TODO test');
  }
  const subtests = [...tap.matchAll(/^# Subtest: (.+)$/gm)];
  const outcomes = [...tap.matchAll(/^(ok|not ok) (\d+) - (.+)$/gm)];
  const selected = new Set(expectedNames);
  if (subtests.length !== selected.size || outcomes.length !== selected.size ||
      new Set(subtests.map((match) => match[1])).size !== selected.size ||
      subtests.some((match) => !selected.has(match[1]))) {
    throw infrastructureError(result, 'TAP subtest names do not match the expected cases');
  }
  const failed = [];
  for (let i = 0; i < subtests.length; i += 1) {
    const start = subtests[i].index;
    const end = subtests[i + 1]?.index ?? tap.length;
    const outcome = outcomes[i];
    if (outcome.index <= start || outcome.index >= end || outcome[2] !== String(i + 1) || outcome[3] !== subtests[i][1]) {
      throw infrastructureError(result, 'TAP results are ambiguous or do not match their named subtests');
    }
    if (outcome[1] === 'not ok') failed.push({ outcome, end });
  }
  if ((result.status === 0 && failed.length !== 0) || (result.status === 1 && failed.length === 0)) {
    throw infrastructureError(result, 'TAP results do not match the child exit');
  }
  for (const [field, count] of [['tests', selected.size], ['pass', selected.size - failed.length], ['fail', failed.length], ['cancelled', 0], ['skipped', 0], ['todo', 0]]) {
    exactCounts(result, tap, field, count);
  }
  if (failed.length === 0) return selected.size;

  for (const { outcome, end } of failed) {
    const section = tap.slice(outcome.index, end);
    const diagnostic = section.match(/^not ok \d+ - .+\r?\n  ---\r?\n([\s\S]*?)^  \.\.\.\r?$/m);
    const fields = ["type: 'test'", "failureType: 'testCodeFailure'", "code: 'ERR_ASSERTION'", "name: 'AssertionError'"];
    if (!diagnostic || fields.some((field) => diagnostic[1].split('\n').filter((line) => line.trimEnd() === `  ${field}`).length !== 1)) {
      throw infrastructureError(result, 'A failed Node case is not a uniquely identified assertion failure');
    }
  }
  // TAP cannot distinguish an assertion in fixture setup from one about the
  // intended behavior: reviewers still need to inspect the retained output.
  throw new AssertionError({ message: `The named Node subtest(s) failed assertions:\n--- node stdout ---\n${tap}\n--- node stderr ---\n${result.stderr}` });
}

export function runHttpCases(expectedNames) {
  checkNames(null, expectedNames);
  const escaped = expectedNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', `--test-name-pattern=^(${escaped.join('|')})$`,
    'tools/ghub-dashboard.test.mjs',
  ], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
  return checkHttpTestResult(result, expectedNames);
}
