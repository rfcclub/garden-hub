import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcileScheduled } from './ghub-scheduled-reconcile.mjs';

// A pending scheduled slot as an adapter would record it before submitting.
function pending(overrides = {}) {
  return {
    conversationId: 'conv-1',
    command: 'digest',
    clientMessageId: 'client-abc',
    text: 'run the nightly digest',
    recordedAt: '2026-05-01T12:00:00.000Z',
    ...overrides,
  };
}

// Thread history the adapter can read back: entries the channel already shows.
function history(entries, { complete = true, available = true } = {}) {
  return { available, complete, entries };
}

function entry(clientMessageId, text) {
  return { clientMessageId, text };
}

function snapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

test('REC-001: an identical history entry alone is content seen, not origin', () => {
  const slot = pending();
  const before = snapshot(slot);
  const decision = reconcileScheduled(slot, {
    history: history([entry('client-abc', 'run the nightly digest')]),
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'content-match-only');
  assert.equal(decision.contentSeen, true);
  assert.equal(decision.origin, null);
  assert.equal(decision.evidence.matchingEntries, 1);
  assert.deepEqual(slot, before, 'reconciliation must not mutate the pending slot');
});

test('REC-002: different text under the same client id cannot confirm, and blocks the slot', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([entry('client-abc', 'some other input')]),
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'client-id-collision');
  assert.equal(decision.contentSeen, false);
  assert.equal(decision.origin, null);
  assert.equal(decision.evidence.conflictingEntries, 1);
  assert.equal(decision.resend, false);
});

test('REC-003: a matching entry beside a conflicting one under the same id is still a collision', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([
      entry('client-abc', 'run the nightly digest'),
      entry('client-abc', 'delete the archive'),
    ]),
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'client-id-collision');
  assert.equal(decision.contentSeen, true, 'the matching entry is reported, not used');
  assert.equal(decision.origin, null);
  assert.equal(decision.evidence.matchingEntries, 1);
  assert.equal(decision.evidence.conflictingEntries, 1);
  assert.equal(decision.resend, false);
});

test('REC-004: a collision is not promoted even when a server observation matches', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([entry('client-abc', 'delete the archive')]),
    serverObservation: { authenticated: true, clientMessageId: 'client-abc', text: 'run the nightly digest' },
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'client-id-collision');
  assert.equal(decision.evidence.serverMatched, true, 'the observation is surfaced, not used');
  assert.equal(decision.origin, null);
});

test('REC-005: an authenticated server observation for the same id and text is the positive control', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([]),
    serverObservation: { authenticated: true, clientMessageId: 'client-abc', text: 'run the nightly digest' },
  });

  assert.equal(decision.resolution, 'observed');
  assert.equal(decision.reason, 'server-observation-matched');
  assert.equal(decision.origin, 'server');
  assert.equal(decision.contentSeen, false, 'history never saw it; the server did');
});

test('REC-006: a server observation with different text under the id is a mismatch, not a confirmation', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([]),
    serverObservation: { authenticated: true, clientMessageId: 'client-abc', text: 'something else' },
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'server-observation-mismatch');
  assert.equal(decision.origin, null);
});

test('REC-007: an unauthenticated or malformed observation is not a positive control', () => {
  const cases = [
    { clientMessageId: 'client-abc', text: 'run the nightly digest' },
    { authenticated: false, clientMessageId: 'client-abc', text: 'run the nightly digest' },
    { authenticated: true, text: 'run the nightly digest' },
    { authenticated: true, clientMessageId: 'client-abc' },
    'not-an-object',
  ];

  for (const serverObservation of cases) {
    const decision = reconcileScheduled(pending(), { history: history([]), serverObservation });
    assert.equal(decision.resolution, 'uncertain', JSON.stringify(serverObservation));
    assert.equal(decision.origin, null, JSON.stringify(serverObservation));
    assert.notEqual(decision.reason, 'server-observation-matched');
    assert.equal(decision.resend, false);
  }
});

test('REC-008: unavailable history leaves the slot unresolved with no resend', () => {
  const cases = [
    undefined,
    null,
    { available: false, reason: 'read-failed' },
    { available: true, entries: 'not-an-array', complete: true },
    { available: true, entries: [null], complete: true },
    { available: true, entries: [{ text: 'run the nightly digest' }], complete: true },
    { available: true, entries: [entry('client-abc', 42)], complete: true },
  ];

  for (const value of cases) {
    const decision = reconcileScheduled(pending(), { history: value });
    assert.equal(decision.resolution, 'uncertain', JSON.stringify(value));
    assert.ok(
      ['history-unavailable', 'history-malformed'].includes(decision.reason),
      `${decision.reason} for ${JSON.stringify(value)}`,
    );
    assert.equal(decision.origin, null);
    assert.equal(decision.resend, false);
  }
});

test('REC-009: a complete history without the id is absent, not a licence to resend', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([entry('client-zzz', 'unrelated input')]),
  });

  assert.equal(decision.resolution, 'not-observed');
  assert.equal(decision.reason, 'absent-from-complete-history');
  assert.equal(decision.contentSeen, false);
  assert.equal(decision.origin, null);
  assert.equal(decision.resend, false, 'absence is never an automatic resend');
});

test('REC-010: an incomplete history cannot report absence', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([entry('client-zzz', 'unrelated input')], { complete: false }),
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'history-incomplete');
  assert.equal(decision.resend, false);
});

test('REC-011: several identical entries under one id are a symptom, not proof', () => {
  const decision = reconcileScheduled(pending(), {
    history: history([
      entry('client-abc', 'run the nightly digest'),
      entry('client-abc', 'run the nightly digest'),
    ]),
  });

  assert.equal(decision.resolution, 'uncertain');
  assert.equal(decision.reason, 'content-match-only');
  assert.equal(decision.evidence.matchingEntries, 2);
  assert.equal(decision.origin, null);
});

test('REC-012: a pending slot reloaded after a restart reconciles to the same outcome', () => {
  const recorded = pending();
  // What survives a restart is the persisted record, not the in-memory object.
  const reloaded = JSON.parse(readFile(recorded));
  const cases = [
    history([]),
    history([entry('client-abc', 'run the nightly digest')]),
    history([entry('client-abc', 'delete the archive')]),
    undefined,
  ];

  for (const value of cases) {
    const fresh = reconcileScheduled(recorded, { history: value });
    const after = reconcileScheduled(reloaded, { history: value });
    assert.deepEqual(after, fresh);
    assert.equal(after.slot, 'preserved');
    assert.equal(after.resend, false);
  }
});

test('REC-013: a pending record that cannot identify its input is a programming error', () => {
  const cases = [
    undefined,
    null,
    pending({ clientMessageId: '' }),
    pending({ clientMessageId: undefined }),
    pending({ text: undefined }),
    pending({ conversationId: '' }),
  ];

  for (const slot of cases) {
    assert.throws(() => reconcileScheduled(slot, { history: history([]) }), TypeError);
  }
});

test('REC-014: the decision names the evidence a caller may rely on', () => {
  const observed = reconcileScheduled(pending(), {
    history: history([entry('client-abc', 'run the nightly digest')]),
    serverObservation: { authenticated: true, clientMessageId: 'client-abc', text: 'run the nightly digest' },
  });

  assert.equal(observed.resolution, 'observed');
  assert.equal(observed.contentSeen, true);
  assert.equal(observed.origin, 'server');
  assert.equal(observed.slot, 'preserved', 'confirmation never removes the record by itself');
  assert.deepEqual(Object.keys(observed.evidence).sort(), [
    'conflictingEntries',
    'matchingEntries',
    'serverMatched',
  ]);
});

// The persisted form of a pending slot: JSON is what crosses a restart.
function readFile(value) {
  return JSON.stringify(value);
}
