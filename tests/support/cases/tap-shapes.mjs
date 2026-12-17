// Fixtures for `tests/support/node-case-validation.test.mjs`.
//
// Each case here makes Node's TAP reporter emit one shape the Orca bridge in
// `../node-case.mjs` has to classify, so the validation test reads captures
// from the running Node version instead of hand-written TAP that could drift
// from what Node actually prints.
//
// This file is not named `*.test.mjs` and is not in the `npm test` list, so the
// suite never runs it on its own: the validation test spawns it with
// `--test-name-pattern` and inspects the summary.
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- exactly one failed assertion: RED ------------------------------------

test('flat-assertion', () => {
  assert.equal(1, 2);
});

test('parent-asserts-before-a-slow-child-finishes', async (t) => {
  // The child is still running when the parent fails, so Node cancels it: it is
  // reported `not ok` but counted under `# cancelled`.
  t.test('slow-child', () => sleep(300));
  await sleep(25);
  assert.equal(1, 2);
});

test('parent-rolls-up-one-failing-child', async (t) => {
  t.test('passing-child', () => assert.equal(1, 1));
  await t.test('failing-child', () => assert.equal(1, 2));
});

describe('suite-rolls-up-one-failing-child', () => {
  test('failing-child', () => assert.equal(1, 2));
});

test('parent-passes-with-its-child', async (t) => {
  await t.test('passing-child', () => assert.equal(1, 1));
});

// --- a non-zero outcome that is not one failed assertion: infrastructure ---

test('cancelled-child-is-the-only-failure', async (t) => {
  // The parent fails, but the cancellation is the only failed subtest and a
  // cancellation says nothing about the behaviour the case asserts.
  t.test('slow-child', () => sleep(300));
  await sleep(25);
  throw new Error('the parent failed without an assertion');
});

test('child-times-out', { timeout: 40 }, async (t) => {
  await t.test('slow-child', () => sleep(300));
});

test('throws-a-plain-error', () => {
  throw new Error('not an assertion');
});

describe('hook-fails', () => {
  // A failed hook is attached to the case but says nothing about the behaviour
  // the case asserts.
  before(() => {
    throw new Error('hook boom');
  });
  test('case-with-a-failing-hook', () => assert.equal(1, 1));
});

test('two-children-fail', async (t) => {
  await Promise.all([
    t.test('first-failing-child', () => assert.equal(1, 2)),
    t.test('second-failing-child', () => assert.equal(1, 2)),
  ]);
});

test('an-aborted-child-is-counted-as-a-failure', async (t) => {
  // An aborted subtest is the one cancellation Node counts under `# fail`, not
  // `# cancelled`, so it must not be read as an assertion failure either.
  const controller = new AbortController();
  t.test('aborted-child', { signal: controller.signal }, () => sleep(300));
  await sleep(25);
  controller.abort();
  assert.equal(1, 2);
});
