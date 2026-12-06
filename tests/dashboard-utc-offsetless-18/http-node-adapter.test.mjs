import { expect, test } from 'vitest';
import { AssertionError } from 'node:assert';
import { checkHttpTestResult, runHttpCases } from './http-node-adapter.mjs';

test('a real unmatched node:test selection fails despite the synthetic file pass', () => {
  expect(() => runHttpCases(['DASH-NONEXISTENT-18: this test does not exist']))
    .toThrow('TAP subtest names do not match the expected cases');
});

test('rejects a nonzero exit, a signal and a child process error', () => {
  const expected = ['case'];
  expect(() => checkHttpTestResult({ status: 1, signal: null, stdout: '', stderr: '' }, expected)).toThrow();
  expect(() => checkHttpTestResult({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }, expected)).toThrow();
  expect(() => checkHttpTestResult({ status: null, signal: null, error: new Error('timeout') }, expected)).toThrow();
});

test('rejects missing, extra, skipped, TODO and failing TAP cases', () => {
  const make = (lines) => ({ status: 0, signal: null, stdout: `${lines}\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`, stderr: '' });
  expect(() => checkHttpTestResult(make('# Subtest: other\nok 1 - other'), ['case'])).toThrow();
  expect(() => checkHttpTestResult(make('# Subtest: case\nok 1 - case\n# Subtest: extra\nok 2 - extra'), ['case'])).toThrow();
  expect(() => checkHttpTestResult(make('# Subtest: case\nok 1 - case # SKIP reason'), ['case'])).toThrow();
  expect(() => checkHttpTestResult(make('# Subtest: case\nok 1 - case # TODO reason'), ['case'])).toThrow();
  expect(() => checkHttpTestResult(make('# Subtest: case\nnot ok 1 - case'), ['case'])).toThrow();
});

test('accepts exactly the two expected passing names and totals', () => {
  const tap = '# Subtest: a\nok 1 - a\n# Subtest: b\nok 2 - b\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  expect(checkHttpTestResult({ status: 0, signal: null, stdout: tap, stderr: '' }, ['a', 'b'])).toBe(2);
  expect(() => checkHttpTestResult({ status: 0, signal: null, stdout: tap, stderr: '' }, ['a', 'c'])).toThrow();
});

function thrownBy(fn) {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught;
}

function nodeTap(rows) {
  let tap = 'TAP version 13\n';
  rows.forEach(({ name, fail = false, kind = 'assertion' }, index) => {
    tap += `# Subtest: ${name}\n${fail ? 'not ok' : 'ok'} ${index + 1} - ${name}\n`;
    if (fail) {
      tap += `  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  code: '${kind === 'assertion' ? 'ERR_ASSERTION' : 'ERR_MODULE_NOT_FOUND'}'\n  name: '${kind === 'assertion' ? 'AssertionError' : 'Error'}'\n  ...\n`;
    }
  });
  const failed = rows.filter((row) => row.fail).length;
  tap += `1..${rows.length}\n# tests ${rows.length}\n# suites 0\n# pass ${rows.length - failed}\n# fail ${failed}\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  return { status: failed ? 1 : 0, signal: null, stdout: tap, stderr: '' };
}

test('unmatched real Node selection is a normal error, not assertion RED', () => {
  const error = thrownBy(() => runHttpCases(['DASH-NONEXISTENT-18: this test does not exist']));
  expect(error).not.toBeInstanceOf(AssertionError);
  expect(error.message).toContain('TAP subtest names do not match');
  expect(error.message).toContain('node stdout');
});

test('process, non-assertion setup and malformed TAP failures are normal errors with their output', () => {
  const expected = ['a'];
  const good = nodeTap([{ name: 'a' }]);
  const cases = [
    { ...good, status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
    { ...good, status: null, error: Object.assign(new Error('missing child'), { code: 'ENOENT' }) },
    { ...good, status: null, signal: 'SIGKILL' },
    { ...good, status: 1, stdout: '', stderr: 'Error [ERR_MODULE_NOT_FOUND]: missing import' },
    { ...good, status: 1, stderr: 'process exit contradicts the passing TAP' },
    { ...good, stdout: good.stdout.replace('# pass 1', '# pass 0') },
    { ...good, stdout: good.stdout.replace('ok 1 - a', 'ok 1 - a # SKIP reason') },
    { ...good, stdout: good.stdout.replace('ok 1 - a', 'ok 1 - a # TODO reason') },
    { ...good, stdout: good.stdout.replace('ok 1 - a', 'not ok 1 - a') },
    { ...good, stdout: `${good.stdout}# Subtest: extra\nok 2 - extra\n` },
    { ...good, stdout: good.stdout.replace('# Subtest: a', '# Subtest: wrong') },
    nodeTap([{ name: 'a', fail: true, kind: 'runtime' }]),
  ];
  for (const result of cases) {
    const error = thrownBy(() => checkHttpTestResult(result, expected));
    expect(error).not.toBeInstanceOf(AssertionError);
    expect(error.message).toContain(result.stdout);
    expect(error.message).toContain(result.stderr);
  }
});

test('synthetic TAP for one or two selected assertion failures reports assertion RED', () => {
  for (const rows of [
    [{ name: 'a', fail: true }],
    [{ name: 'a' }, { name: 'b', fail: true }],
    [{ name: 'a', fail: true }, { name: 'b' }],
    [{ name: 'a', fail: true }, { name: 'b', fail: true }],
  ]) {
    const result = nodeTap(rows);
    const error = thrownBy(() => checkHttpTestResult(result, rows.map((row) => row.name)));
    expect(error).toBeInstanceOf(AssertionError);
    expect(error.message).toContain(result.stdout);
    expect(error.message).toContain(result.stderr);
  }
});

test('ambiguous or mixed assertion and non-assertion setup failures never become assertion RED', () => {
  const both = nodeTap([{ name: 'a', fail: true }, { name: 'b', fail: true, kind: 'runtime' }]);
  const mismatch = nodeTap([{ name: 'a', fail: true }, { name: 'wrong', fail: true }]);
  const duplicate = nodeTap([{ name: 'a', fail: true }, { name: 'a', fail: true }]);
  const alteredTotals = { ...both, stdout: both.stdout.replace('# fail 2', '# fail 1') };
  const badOrdering = { ...both, stdout: both.stdout.replace('not ok 2 - b', 'not ok 1 - b') };
  for (const result of [both, mismatch, duplicate, alteredTotals, badOrdering]) {
    const error = thrownBy(() => checkHttpTestResult(result, ['a', 'b']));
    expect(error).not.toBeInstanceOf(AssertionError);
    expect(error.message).toContain(result.stdout);
  }
});
