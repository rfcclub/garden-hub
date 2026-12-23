import { test, expect } from 'vitest';
import { runNodeCase } from '../support/node-case.mjs';
test('AGENTS-217-1: registry presence is independent of observed activity', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-1: registry presence is independent of observed activity')).not.toThrow();
});
test('AGENTS-217-3: malformed socket response is incomplete with independent source retained', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-3: malformed socket response is incomplete with independent source retained')).not.toThrow();
});
test('AGENTS-217-2: unauthorized requests cannot read the configured registry socket', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-2: unauthorized requests cannot read the configured registry socket')).not.toThrow();
});
test('AGENTS-217-4: Colony shows presence separately from activity', () => {
  expect(() => runNodeCase('tools/ghub-dashboard-overview-ui.test.mjs', 'AGENTS-217-4: Colony shows presence separately from activity')).not.toThrow();
});
test('AGENTS-217-5: live mesh reachability wins over conflicting runtime presence', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-5: live mesh reachability wins over conflicting runtime presence')).not.toThrow();
});
test('AGENTS-217-6: matching registration ids merge before explicit session history', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-6: matching registration ids merge before explicit session history')).not.toThrow();
});
test('AGENTS-217-7: the response limit retains online registrations before offline history', () => {
  expect(() => runNodeCase('tools/ghub-agents.test.mjs', 'AGENTS-217-7: the response limit retains online registrations before offline history')).not.toThrow();
});
