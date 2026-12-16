// ghub-answer-disclosure - capability disclosure for answer, interrupt,
// changes and terminal (issue #94). Run: node --test tools/ghub-answer-disclosure.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { unsupportedCapabilities } from './ghub-sessions.mjs';

// --- unsupportedCapabilities disclosure -------------------------------------

test('DISCLOSURE-1: unsupportedCapabilities lists the surfaces with no home', () => {
  const unsupported = unsupportedCapabilities();
  assert.deepEqual(unsupported.map(({ id }) => id).sort(), ['changes', 'interrupt', 'policy', 'start', 'terminal']);
  for (const entry of unsupported) {
    assert.equal(entry.status, 'unsupported');
    assert.equal(typeof entry.label, 'string');
    assert.ok(entry.label.length > 0);
  }
});
