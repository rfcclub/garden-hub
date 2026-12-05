import { expect, test } from 'vitest';
import { AssertionError } from 'node:assert';
import { checkNodeResult, runNodeCase, runRaw } from './node-adapter.mjs';

const NAMES = {
  mixed: 'ROWID20 mixed safe and unsafe rowids are filtered before the page limit',
  empty: 'ROWID20 an all-unsafe database is available with an empty page',
  boundary: 'ROWID20 safe boundary rows with equal keys are reached once in order',
  undated: 'ROWID20 safe null timestamp rows follow dated rows without duplication',
  cursor: 'ROWID20 the previous numeric cursor format reaches the next safe rows',
  unreadable: 'ROWID20 an unreadable SQLite source remains unavailable',
  documented: 'ROWID20 the dashboard documentation discloses the inclusive rowid exclusion',
};

test('exclude-unsafe-rowids-before-page-selection-a-readable-mixed-source-stays-available', () => {
  expect(runNodeCase(NAMES.mixed)).toBe(1);
});
test('exclude-unsafe-rowids-before-page-selection-a-readable-source-contains-no-eligible-rows', () => {
  expect(runNodeCase(NAMES.empty)).toBe(1);
});
test('preserve-safe-keyset-paging-boundary-rows-and-equal-keys-remain-reachable', () => {
  expect(runNodeCase(NAMES.boundary)).toBe(1);
});
test('preserve-safe-keyset-paging-null-timestamp-rows-remain-reachable', () => {
  expect(runNodeCase(NAMES.undated)).toBe(1);
});
test('preserve-safe-keyset-paging-an-existing-safe-numeric-cursor-still-works', () => {
  expect(runNodeCase(NAMES.cursor)).toBe(1);
});
test('preserve-failure-reporting-for-unreadable-sources-the-database-is-unreadable', () => {
  expect(runNodeCase(NAMES.unreadable)).toBe(1);
});
test('state-the-exclusion-a-reader-checks-the-works-endpoint-documentation', () => {
  expect(runNodeCase(NAMES.documented)).toBe(1);
});

test('a real unmatched Node selection is rejected despite its successful child exit', () => {
  const missing = 'ROWID20 NO SUCH TEST';
  const result = runRaw(missing);
  expect(result.status).toBe(0);
  expect(result.signal).toBeNull();
  const error = thrownBy(() => checkNodeResult(result, missing));
  expect(error).not.toBeInstanceOf(AssertionError);
  expect(error.message).toContain('TAP subtest names do not match');
  expect(error.message).toContain(result.stdout);
});

function thrownBy(fn) {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught;
}

test('infrastructure, malformed, skipped and TODO results remain non-assertion errors', () => {
  const name = 'example';
  const tap = `# Subtest: ${name}\nok 1 - ${name}\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  const good = { status: 0, signal: null, stdout: tap, stderr: '' };
  expect(checkNodeResult(good, name)).toBe(1);
  const bad = [
    { ...good, error: Object.assign(new Error('spawn timeout'), { code: 'ETIMEDOUT' }) },
    { ...good, error: Object.assign(new Error('missing child'), { code: 'ENOENT' }) },
    { ...good, signal: 'SIGKILL' },
    { ...good, status: 1, stdout: '', stderr: 'Error [ERR_MODULE_NOT_FOUND]: missing import' },
    { ...good, status: 1, stdout: tap, stderr: 'child failed without a failed TAP subtest' },
    { ...good, stdout: tap.replace('# pass 1', '# pass 0') },
    { ...good, stdout: tap.replace('ok 1 - example', 'ok 1 - example # SKIP reason') },
    { ...good, stdout: tap.replace('ok 1 - example', 'ok 1 - example # TODO reason') },
    { ...good, stdout: tap.replace('ok 1 - example', 'not ok 1 - example') },
    { ...good, stdout: `${tap}# Subtest: extra\nok 2 - extra\n` },
    { ...good, stdout: tap.replace('# Subtest: example', '# Subtest: different') },
  ];
  for (const result of bad) {
    const error = thrownBy(() => checkNodeResult(result, name));
    expect(error).not.toBeInstanceOf(AssertionError);
    expect(error.message).toContain(result.stdout);
    expect(error.message).toContain(result.stderr);
  }
});

test('a uniquely named synthetic Node assertion TAP is propagated as assertion RED', () => {
  const name = 'example';
  const tap = `TAP version 13\n# Subtest: ${name}\nnot ok 1 - ${name}\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  error: |-\n    Expected values to be equal\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  const error = thrownBy(() => checkNodeResult({ status: 1, signal: null, stdout: tap, stderr: '' }, name));
  expect(error).toBeInstanceOf(AssertionError);
  expect(error.message).toContain(tap);
});

test('a different or ambiguous failing Node subtest cannot be assertion RED', () => {
  const name = 'example';
  const tap = `# Subtest: other\nnot ok 1 - other\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  ...\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  const error = thrownBy(() => checkNodeResult({ status: 1, signal: null, stdout: tap, stderr: '' }, name));
  expect(error).not.toBeInstanceOf(AssertionError);
  expect(error.message).toContain(tap);
});
