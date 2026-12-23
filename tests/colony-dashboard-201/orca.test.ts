import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('COLONY-201-1: default floor and separate progress', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'COLONY-201-1: default floor and separate progress')).not.toThrow();
});
test('COLONY-201-2: verified execution and stable cards', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'COLONY-201-2: verified execution and stable cards')).not.toThrow();
});
test('COLONY-201-3: partial repository counts', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'COLONY-201-3: partial repository counts')).not.toThrow();
});
test('COLONY-201-4: conflicting attempt and missing agent evidence stay unknown', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'COLONY-201-4: conflicting attempt and missing agent evidence stay unknown')).not.toThrow();
});
