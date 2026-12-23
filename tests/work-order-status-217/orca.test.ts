import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('missing and failed query are unavailable, empty is zero', () => {
  expect(() => runNodeCase('tools/ghub-work-order-status.test.mjs', 'missing and failed query are unavailable, empty is zero')).not.toThrow();
});

test('current attempts require an execution start and a strictly unexpired lease', () => {
  expect(() => runNodeCase('tools/ghub-work-order-status.test.mjs', 'current attempts require an execution start and a strictly unexpired lease')).not.toThrow();
});

test('invalid lease expiry is redacted and yields unknown liveness without hiding other rows', () => {
  expect(() => runNodeCase('tools/ghub-work-order-status-validation.test.mjs', 'invalid lease expiry is redacted and yields unknown liveness without hiding other rows')).not.toThrow();
});
