import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('WORKLOAD-6: current attempts expose separate work and review execution counts', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-workload.test.mjs', 'WORKLOAD-6: current attempts expose separate work and review execution counts')).not.toThrow();
});

test('WORKLOAD-7: absent attempt view retains legacy orders without execution counts', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-workload.test.mjs', 'WORKLOAD-7: absent attempt view retains legacy orders without execution counts')).not.toThrow();
});

test('Floor displays verified execution separately from reservations and stale attempts', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'Floor displays verified execution separately from reservations and stale attempts')).not.toThrow();
});
