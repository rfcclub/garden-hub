import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('MESH-251 send during sync', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-251: a send during a suspended sync keeps its conversation link')).not.toThrow();
});

test('MESH-251 overlapping syncs', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-251: overlapping syncs and a send during stage lookup preserve state')).not.toThrow();
});
