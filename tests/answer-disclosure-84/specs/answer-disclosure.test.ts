import { expect, test } from 'vitest';
import { runNodeCase } from '../../support/node-case.mjs';

// Orca executes vitest; the disclosure itself lives in `node:test`
// (tools/ghub-answer-disclosure.test.mjs). Each required scenario ID in this
// change gets one vitest assertion that selects the named Node case and
// validates its TAP summary, so a missing or renamed case is an infrastructure
// failure rather than a silent pass.
const FIXTURE = 'tools/ghub-answer-disclosure.test.mjs';
const CASES = {
  'host-derived-answer-capability-unsupported':
    'answer disclosure reports unsupported without a configured host, a token or an answer method',
  'host-derived-answer-capability-disabled':
    'answer disclosure reports available-but-disabled while the answer command is disabled',
  'host-derived-answer-capability-enabled':
    'answer disclosure reports available when the answer command is enabled',
  'authenticated-disclosure-unauthorized-read':
    'the capabilities route refuses a read without the correct bearer token',
  'session-and-dashboard-disclosure-static-list':
    'static unsupported capabilities do not assert answer',
};

for (const [id, name] of Object.entries(CASES)) {
  test(id, () => {
    expect(runNodeCase(FIXTURE, name)).toBe(1);
  });
}
