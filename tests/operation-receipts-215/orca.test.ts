import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('OP-215-1 confirmed PR creation reports bounded activity', () => {
  expect(() => runNodeCase('tools/ghub-mcp.test.mjs', 'OP-215-1 confirmed PR creation reports bounded activity')).not.toThrow();
});
test('OP-215-2 guarded merge reports only matching repository evidence', () => {
  expect(() => runNodeCase('tools/ghub-mcp.test.mjs', 'OP-215-2 guarded merge reports only matching repository evidence')).not.toThrow();
});
test('OP-215-3 sidecar rejection preserves successful create; failed create reports nothing', () => {
  expect(() => runNodeCase('tools/ghub-mcp.test.mjs', 'OP-215-3 sidecar rejection preserves successful create; failed create reports nothing')).not.toThrow();
});
