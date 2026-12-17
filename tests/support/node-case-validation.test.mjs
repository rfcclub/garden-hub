// Validation coverage for the Orca bridge in `node-case.mjs`.
//
// The bridge exists to read Node's TAP, so these cases spawn real Node test
// runs against `cases/tap-shapes.mjs` and classify the result the same way the
// vitest wrappers do. Hand-written TAP would only pin this author's belief
// about Node's output; a real capture fails when Node changes what it prints.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runRaw, checkNodeResult } from './node-case.mjs';

const FIXTURE = 'tests/support/cases/tap-shapes.mjs';

function classify(name) {
  try {
    return { verdict: 'red', value: checkNodeResult(runRaw(FIXTURE, name), name) };
  } catch (error) {
    return { verdict: error instanceof assert.AssertionError ? 'red' : 'infrastructure', error };
  }
}

function expectRed(name) {
  const { verdict, value, error } = classify(name);
  assert.equal(verdict, 'red', `expected RED for ${name}, got ${error?.message}`);
  assert.equal(value, undefined, 'RED throws rather than returning a count');
}

function expectInfrastructure(name) {
  const { verdict, error } = classify(name);
  assert.equal(verdict, 'infrastructure', `expected infrastructure for ${name}`);
  assert.match(error.message, /not a uniquely identified assertion failure/);
}

function expectGreen(name) {
  assert.equal(checkNodeResult(runRaw(FIXTURE, name), name), 1);
}

describe('the Orca bridge reads Node TAP, not child exit codes', () => {
  test('one failed assertion is RED', () => {
    expectRed('flat-assertion');
  });

  test('an assertion that cancels a slow child is still RED', () => {
    // Node reports the cancelled child as `not ok` but counts it as cancelled,
    // so counting `not ok` lines would read two failures where there is one.
    expectRed('parent-asserts-before-a-slow-child-finishes');
  });

  test('a parent that rolls up one failing child is RED', () => {
    expectRed('parent-rolls-up-one-failing-child');
  });

  test('a suite that rolls up one failing child is RED', () => {
    expectRed('suite-rolls-up-one-failing-child');
  });

  test('a case whose subtests all pass is GREEN', () => {
    expectGreen('parent-passes-with-its-child');
  });

  test('a cancellation that is the only failed subtest is infrastructure', () => {
    expectInfrastructure('cancelled-child-is-the-only-failure');
  });

  test('a timeout, which Node counts as cancelled, is infrastructure', () => {
    expectInfrastructure('child-times-out');
  });

  test('a thrown non-assertion error is infrastructure', () => {
    expectInfrastructure('throws-a-plain-error');
  });

  test('a failed hook is infrastructure', () => {
    expectInfrastructure('hook-fails');
  });

  test('two failed assertions are infrastructure, not a choice', () => {
    expectInfrastructure('two-children-fail');
  });

  test('an aborted child is infrastructure, and counts under # fail', () => {
    // Node counts an aborted subtest under `# fail` while giving it no
    // `failureType` at all, so only the assertion fields distinguish it.
    expectInfrastructure('an-aborted-child-is-counted-as-a-failure');
  });
});

// The cases above read real captures, so they can only pin what the reporter of
// the Node running this test prints today. A result line without a preceding
// `# Subtest:` header is the one shape a real capture cannot produce on every
// version the gate might use, so it is pinned here with hand-written TAP: a
// wrapper that rewrites the stream, or a reporter that stops printing start
// lines, must still be classified by its result line rather than reported as
// "TAP result line does not match an open subtest".
describe('a result line without a subtest header is still a test', () => {
  const headerless = (lines, totals) => ({
    status: totals.fail > 0 ? 1 : 0,
    signal: null,
    stderr: '',
    stdout: ['TAP version 13', ...lines, '1..1', '# tests 1', '# suites 0',
      `# pass ${totals.pass}`, `# fail ${totals.fail}`, '# cancelled 0',
      '# skipped 0', '# todo 0', ''].join('\n'),
  });

  test('a headerless passing leaf is GREEN', () => {
    const result = headerless(['ok 1 - headerless-leaf'], { pass: 1, fail: 0 });
    assert.equal(checkNodeResult(result, 'headerless-leaf'), 1);
  });

  test('a headerless failed assertion is RED', () => {
    const result = headerless([
      'not ok 1 - headerless-leaf',
      '  ---',
      "  failureType: 'testCodeFailure'",
      "  code: 'ERR_ASSERTION'",
      "  name: 'AssertionError'",
      '  ...',
    ], { pass: 0, fail: 1 });
    assert.throws(() => checkNodeResult(result, 'headerless-leaf'), assert.AssertionError);
  });

  test('sibling result lines at one indent stay children of their parent', () => {
    // Two headerless siblings: the second must not be read as a second root,
    // which would clear the stack and orphan the tree.
    const result = {
      status: 0,
      signal: null,
      stderr: '',
      stdout: [
        'TAP version 13',
        '# Subtest: parent',
        '    ok 1 - first-child',
        '    ok 2 - second-child',
        'ok 3 - parent',
        '1..3', '# tests 3', '# suites 1', '# pass 3', '# fail 0',
        '# cancelled 0', '# skipped 0', '# todo 0', '',
      ].join('\n'),
    };
    assert.equal(checkNodeResult(result, 'parent'), 1);
  });
});
