import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('atomic replacement refreshes sessions', () => {
  expect(() => runNodeCase('tools/ghub-log-tail.test.mjs', 'ROT-216: atomic replacement refreshes sessions')).not.toThrow();
});
