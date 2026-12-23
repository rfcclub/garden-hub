import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('ARTBOARD-1: repository links and verified orbiting agents', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'ARTBOARD-1: repository links and verified orbiting agents')).not.toThrow();
});
test('ARTBOARD-2: worklane contains CLI and reviewer assignments are grouped by identity', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'ARTBOARD-2: worklane contains CLI and reviewer assignments are grouped by identity')).not.toThrow();
});

test('ARTBOARD-5: review stack is compact and a reviewer moves between lanes on a fast refresh', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'ARTBOARD-5: review stack is compact and a reviewer moves between lanes on a fast refresh')).not.toThrow();
});

test('ARTBOARD-6: work queue is compact and worker identities retain assigned orders', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'ARTBOARD-6: work queue is compact and worker identities retain assigned orders')).not.toThrow();
});
