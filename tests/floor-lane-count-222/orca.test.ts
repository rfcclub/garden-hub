import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';
test('LANE-222: Track counts only open verified orders and discloses withheld coverage', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'LANE-222: Track counts only open verified orders and discloses withheld coverage')).not.toThrow();
});
