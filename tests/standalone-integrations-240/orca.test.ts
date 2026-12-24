import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';

test('STANDALONE-240-1 custom and disabled approval labels preserve GitHub project data', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-slice2.test.mjs', 'STANDALONE-240-1 custom and disabled approval labels preserve GitHub project data')).not.toThrow();
});

test('STANDALONE-240-2 custom intent path and disabled lookup preserve review context', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-slice2-review.test.mjs', 'STANDALONE-240-2 custom intent path and disabled lookup preserve review context')).not.toThrow();
});

test('STANDALONE-240-3 absent integrations hide lanes and approvals but retain repositories and agents', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'STANDALONE-240-3 absent integrations hide lanes and approvals but retain repositories and agents')).not.toThrow();
});

test('STANDALONE-240-4 custom intent reaches the fixed-origin HTTPS transport', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-github-transport.test.mjs', 'STANDALONE-240-4 custom intent reaches the fixed-origin HTTPS transport')).not.toThrow();
});
