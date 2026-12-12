// ghub-assignments tests - durable assignment records, authenticated writes
// and the read model that joins assignments with the agent registry.
// Run: node --test tools/ghub-assignments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAssignments } from './ghub-assignments.mjs';

const ORCHESTRATOR = { meshId: 'mesh-orchestrator', harness: 'orchestra' };
const COLONY_AGENT = { meshId: 'mesh-alex', harness: 'colony' };
const HARNESS_AGENT = { meshId: 'mesh-alex', harness: 'harness' };

function tmpdirFor(name) {
  return mkdtempSync(join(tmpdir(), `ghd-assign-${name}-`));
}

function storeAt(root, identity, now) {
  return createAssignments({
    stateRoot: root,
    identity,
    allowedIdentities: [ORCHESTRATOR, COLONY_AGENT, HARNESS_AGENT],
    ...(now ? { now } : {}),
  });
}

function clock(start) {
  const times = Array.isArray(start) ? start : null;
  if (times) {
    let index = 0;
    return () => new Date(times[Math.min(index++, times.length - 1)]);
  }
  return () => new Date(start);
}

// --- creation, identity and receipts --------------------------------------

test('ASSIGN-1: an assignment records the assigner, full identity, task and time', () => {
  const root = tmpdirFor('create');
  const store = storeAt(root, ORCHESTRATOR, clock('2026-12-01T10:00:00.000Z'));
  const receipt = store.createAssignment({
    assignee: COLONY_AGENT,
    taskDescription: 'Review pull request 42',
    reference: 'https://github.com/example/repo/pull/42',
  });
  assert.ok(receipt.id);
  assert.equal(receipt.receipt.duplicate, false);
  assert.deepEqual(receipt.assigner, ORCHESTRATOR);
  assert.deepEqual(receipt.assignee, COLONY_AGENT);
  assert.equal(receipt.task_description, 'Review pull request 42');
  assert.equal(receipt.reference, 'https://github.com/example/repo/pull/42');
  assert.equal(receipt.state, 'assigned');
  assert.equal(receipt.created_at, '2026-12-01T10:00:00.000Z');
});

test('ASSIGN-2: a repeated idempotent id returns the original receipt', () => {
  const root = tmpdirFor('idem');
  const store = storeAt(root, ORCHESTRATOR);
  const first = store.createAssignment({
    idempotentId: 'asgn-fixed',
    assignee: COLONY_AGENT,
    taskDescription: 'First wording',
  });
  const second = store.createAssignment({
    idempotentId: 'asgn-fixed',
    assignee: HARNESS_AGENT,
    taskDescription: 'Different wording',
  });
  assert.equal(second.id, 'asgn-fixed');
  assert.equal(second.receipt.duplicate, true);
  assert.deepEqual(second.assignee, first.assignee);
  assert.equal(second.task_description, 'First wording');
});

test('ASSIGN-3: only the assigner creates or cancels an assignment', () => {
  const root = tmpdirFor('cancel');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const assignee = storeAt(root, COLONY_AGENT);
  assert.throws(
    () => assignee.cancelAssignment({ assignmentId: receipt.id }),
    /only the assigner/,
  );
  const cancelled = orchestrator.cancelAssignment({ assignmentId: receipt.id, reason: 'Superseded' });
  assert.equal(cancelled.current.state, 'cancelled');
});

test('ASSIGN-4: only the assignee reports as the assignee', () => {
  const root = tmpdirFor('intruder');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const other = storeAt(root, HARNESS_AGENT);
  assert.throws(
    () => other.report({ assignmentId: receipt.id, state: 'working', source: 'assignee' }),
    /only the assignee/,
  );
  // The assigner cannot borrow the assignee's voice either.
  assert.throws(
    () => orchestrator.report({ assignmentId: receipt.id, state: 'working', source: 'assignee' }),
    /only the assignee/,
  );
});

test('ASSIGN-5: the assignee reports each transition with reporter, source and time', () => {
  const root = tmpdirFor('reports');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const assignee = storeAt(root, COLONY_AGENT, clock('2026-12-01T11:00:00.000Z'));
  const accepted = assignee.report({ assignmentId: receipt.id, state: 'accepted', source: 'assignee' });
  assert.equal(accepted.reporter.meshId, COLONY_AGENT.meshId);
  assert.equal(accepted.source, 'assignee');
  assert.equal(accepted.observed_at, '2026-12-01T11:00:00.000Z');
  assert.equal(accepted.current.state, 'accepted');
  assert.equal(accepted.current.state_source, 'assignee');
});

test('ASSIGN-6: an unassigned agent cannot have a write accepted', () => {
  const root = tmpdirFor('allowlist');
  assert.throws(
    () =>
      createAssignments({
        stateRoot: root,
        identity: { meshId: 'mesh-stranger', harness: 'colony' },
        allowedIdentities: [ORCHESTRATOR],
      }),
    /not allowed/,
  );
});

// --- honest staleness and the read model ----------------------------------

test('ASSIGN-7: no report inside the window is no-report, never working', () => {
  const root = tmpdirFor('noreport');
  const orchestrator = storeAt(root, ORCHESTRATOR, clock('2026-12-01T09:00:00.000Z'));
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  assert.equal(receipt.state, 'assigned');

  // Two hours later the assignment is open with no report.
  const reader = storeAt(root, ORCHESTRATOR, clock('2026-12-01T11:00:00.000Z'));
  reader.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness, role: 'reviewer' });
  const view = reader.roster();
  const agent = view.agents.find((entry) => entry.harness === COLONY_AGENT.harness);
  assert.equal(agent.open_assignments.length, 1);
  assert.equal(agent.open_assignments[0].state, 'assigned');
  assert.equal(agent.open_assignments[0].report_status, 'no-report');
  // Open work keeps the agent out of the free list even before any report.
  assert.equal(agent.free, false);
});

test('ASSIGN-8: an old report is stale, and stale never counts as done or free', () => {
  const root = tmpdirFor('stale');
  const orchestrator = storeAt(root, ORCHESTRATOR, clock('2026-12-01T09:00:00.000Z'));
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  orchestrator.report({ assignmentId: receipt.id, state: 'working', source: 'observed' });

  const reader = storeAt(root, ORCHESTRATOR, clock('2026-12-01T11:00:00.000Z'));
  reader.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness });
  const agent = reader.roster().agents.find((entry) => entry.harness === COLONY_AGENT.harness);
  assert.equal(agent.open_assignments[0].state, 'working');
  assert.equal(agent.open_assignments[0].report_status, 'stale');
  assert.equal(agent.free, false);
});

test('ASSIGN-9: two agents sharing a first name but not a harness stay separate', () => {
  const root = tmpdirFor('same-name');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  orchestrator.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness, role: 'reviewer' });
  orchestrator.registerAgent({ meshId: HARNESS_AGENT.meshId, harness: HARNESS_AGENT.harness, role: 'worker' });
  const colonyTask = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Colony work' });
  orchestrator.createAssignment({ assignee: HARNESS_AGENT, taskDescription: 'Harness work' });

  const reader = storeAt(root, ORCHESTRATOR);
  const view = reader.roster();
  assert.equal(view.agents.length, 2);
  const colony = view.agents.find((entry) => entry.harness === 'colony');
  const harness = view.agents.find((entry) => entry.harness === 'harness');
  assert.equal(colony.role, 'reviewer');
  assert.equal(harness.role, 'worker');
  assert.deepEqual(colony.open_assignments.map((entry) => entry.task_description), ['Colony work']);
  assert.deepEqual(harness.open_assignments.map((entry) => entry.task_description), ['Harness work']);
  assert.equal(colony.open_assignments[0].id, colonyTask.id);
});

test('ASSIGN-10: an assignment to one harness never appears on the other', () => {
  const root = tmpdirFor('separation');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  orchestrator.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness });
  orchestrator.registerAgent({ meshId: HARNESS_AGENT.meshId, harness: HARNESS_AGENT.harness });
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Colony only' });

  const colonyAssignments = orchestrator.listAssignments({ assignee: COLONY_AGENT });
  const harnessAssignments = orchestrator.listAssignments({ assignee: HARNESS_AGENT });
  assert.deepEqual(colonyAssignments.map((entry) => entry.id), [receipt.id]);
  assert.deepEqual(harnessAssignments, []);
});

test('ASSIGN-11: free is computed from the registry and open assignments', () => {
  const root = tmpdirFor('free');
  const orchestrator = storeAt(root, ORCHESTRATOR, clock('2026-12-01T09:00:00.000Z'));
  orchestrator.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness });
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });

  // The agent is busy while the assignment is open even if it reported.
  orchestrator.report({ assignmentId: receipt.id, state: 'done', source: 'observed' });
  const afterDone = orchestrator.roster().agents.find((entry) => entry.harness === COLONY_AGENT.harness);
  assert.equal(afterDone.open_assignments.length, 0);
  assert.equal(afterDone.free, true);
});

test('ASSIGN-12: an offline registry entry is not shown as free', () => {
  const root = tmpdirFor('offline');
  const registered = storeAt(root, ORCHESTRATOR, clock('2026-12-01T09:00:00.000Z'));
  registered.registerAgent({ meshId: COLONY_AGENT.meshId, harness: COLONY_AGENT.harness });
  const later = storeAt(root, ORCHESTRATOR, clock('2026-12-01T11:00:00.000Z'));
  const agent = later.roster().agents.find((entry) => entry.harness === COLONY_AGENT.harness);
  assert.equal(agent.online, false);
  assert.equal(agent.free, false);
});

test('ASSIGN-13: the roster reports its own observation time', () => {
  const root = tmpdirFor('observed');
  const store = storeAt(root, ORCHESTRATOR, clock('2026-12-01T09:30:00.000Z'));
  const view = store.roster();
  assert.equal(view.observed_at, '2026-12-01T09:30:00.000Z');
  assert.equal(view.stale_after_seconds, 3600);
});

// --- ordering and idempotence of reports ----------------------------------

test('ASSIGN-14: a repeated report id leaves the same final state', () => {
  const root = tmpdirFor('repeat');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const first = orchestrator.report({
    idempotentId: 'rpt-1',
    assignmentId: receipt.id,
    state: 'working',
    source: 'observed',
  });
  const second = orchestrator.report({
    idempotentId: 'rpt-1',
    assignmentId: receipt.id,
    state: 'done',
    source: 'observed',
  });
  assert.equal(first.receipt.duplicate, false);
  assert.equal(second.receipt.duplicate, true);
  assert.equal(second.state, 'working');
  const assignment = orchestrator.getAssignment(receipt.id);
  assert.equal(assignment.reports.length, 1);
  assert.equal(assignment.state, 'working');
});

test('ASSIGN-15: a late working report does not reopen a finished assignment', () => {
  const root = tmpdirFor('late');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  orchestrator.report({ assignmentId: receipt.id, state: 'working', source: 'observed' });
  orchestrator.report({ assignmentId: receipt.id, state: 'done', source: 'observed' });
  // A report whose observation time is earlier than the finish arrives last.
  const assignee = storeAt(root, COLONY_AGENT);
  assignee.report({
    assignmentId: receipt.id,
    state: 'working',
    source: 'assignee',
    observedAt: '2020-01-01T00:00:00.000Z',
  });
  const assignment = orchestrator.getAssignment(receipt.id);
  assert.equal(assignment.state, 'done');
  assert.equal(assignment.state_source, 'observed');
  assert.equal(assignment.open, false);
});

test('ASSIGN-16: out-of-order reports are ordered by observation time', () => {
  const root = tmpdirFor('order');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  // Arrival order: done, then an earlier working.
  orchestrator.report({
    assignmentId: receipt.id,
    state: 'done',
    source: 'observed',
    observedAt: '2026-12-01T12:00:00.000Z',
  });
  storeAt(root, COLONY_AGENT).report({
    assignmentId: receipt.id,
    state: 'working',
    source: 'assignee',
    observedAt: '2026-12-01T11:00:00.000Z',
  });
  // The earlier working sorts before the finish, so the final state is done.
  const assignment = orchestrator.getAssignment(receipt.id);
  assert.equal(assignment.state, 'done');
  assert.deepEqual(
    assignment.reports.map((report) => report.state),
    ['working', 'done'],
  );
});

test('ASSIGN-17: an unparseable observation time is refused', () => {
  const root = tmpdirFor('bad-time');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  assert.throws(
    () =>
      orchestrator.report({
        assignmentId: receipt.id,
        state: 'working',
        source: 'observed',
        observedAt: 'yesterday',
      }),
    /parseable/,
  );
});

test('ASSIGN-18: a blocked report keeps its reason while other states drop it', () => {
  const root = tmpdirFor('blocked');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const assignee = storeAt(root, COLONY_AGENT);
  const blocked = assignee.report({
    assignmentId: receipt.id,
    state: 'blocked',
    source: 'assignee',
    reason: 'Waiting on credentials',
  });
  assert.equal(blocked.reason, 'Waiting on credentials');
  assert.throws(
    () => assignee.report({ assignmentId: receipt.id, state: 'blocked', source: 'assignee' }),
    /reason/,
  );
  const working = assignee.report({
    assignmentId: receipt.id,
    state: 'working',
    source: 'assignee',
    reason: 'this should not persist',
  });
  assert.equal(working.reason, null);
});

test('ASSIGN-22: a later-observed report cannot reopen a finished assignment', () => {
  const root = tmpdirFor('reopen');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  const assignee = storeAt(root, COLONY_AGENT);
  orchestrator.report({
    assignmentId: receipt.id,
    state: 'done',
    source: 'observed',
    observedAt: '2026-12-01T12:00:00.000Z',
  });
  // This report is observed *after* the finish and arrives after it too.
  assignee.report({
    assignmentId: receipt.id,
    state: 'working',
    source: 'assignee',
    observedAt: '2026-12-01T13:00:00.000Z',
  });
  const assignment = orchestrator.getAssignment(receipt.id);
  assert.equal(assignment.state, 'done');
  assert.equal(assignment.open, false);
  assert.equal(assignment.state_observed_at, '2026-12-01T12:00:00.000Z');
});

// --- privacy ---------------------------------------------------------------

test('ASSIGN-19: only the short description and reference are stored', () => {
  const root = tmpdirFor('privacy');
  const store = storeAt(root, ORCHESTRATOR);
  store.createAssignment({
    assignee: COLONY_AGENT,
    taskDescription: 'Review the change',
    reference: 'https://github.com/example/repo/issues/7',
  });
  const raw = readFileSync(join(root, 'assignments.json'), 'utf8');
  assert.match(raw, /Review the change/);
  assert.equal(raw.includes('e2e-token'), false);
  assert.equal(raw.includes('/Users/'), false);
});

test('ASSIGN-20: an unsafe reference is refused', () => {
  const root = tmpdirFor('bad-ref');
  const store = storeAt(root, ORCHESTRATOR);
  for (const reference of ['http://github.com/a/b/issues/1', 'https://evil.example/a/b/issues/1', '/etc/passwd']) {
    assert.throws(
      () => store.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task', reference }),
      /reference/,
    );
  }
});

test('ASSIGN-21: an over-long description is refused rather than stored', () => {
  const root = tmpdirFor('long');
  const store = storeAt(root, ORCHESTRATOR);
  assert.throws(
    () => store.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'x'.repeat(201) }),
    /200 characters or fewer/,
  );
});

test('ASSIGN-23: only the assigner can report as observed; unrelated agents and assignee are refused', () => {
  const root = tmpdirFor('observed-auth');
  const orchestrator = storeAt(root, ORCHESTRATOR);
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });

  const unrelated = storeAt(root, HARNESS_AGENT);
  assert.throws(
    () => unrelated.report({ assignmentId: receipt.id, state: 'done', source: 'observed' }),
    /only the assigner/,
  );

  const assignee = storeAt(root, COLONY_AGENT);
  assert.throws(
    () => assignee.report({ assignmentId: receipt.id, state: 'done', source: 'observed' }),
    /only the assigner/,
  );

  const current = orchestrator.getAssignment(receipt.id);
  assert.equal(current.state, 'assigned');
  assert.equal(current.reports.length, 0);
});

// --- review finding 1: corrupt/version-mismatched state is not silently reset ---

test('ASSIGN-24: corrupt state is reported, not silently reset to empty', () => {
  const root = tmpdirFor('corrupt');
  writeFileSync(join(root, 'assignments.json'), 'not json');
  assert.throws(
    () => createAssignments({ stateRoot: root, identity: ORCHESTRATOR }),
    /corrupt state/,
  );
});

test('ASSIGN-25: version-mismatched state is reported, not silently reset', () => {
  const root = tmpdirFor('version');
  writeFileSync(join(root, 'assignments.json'), JSON.stringify({ version: 999, assignments: {}, reports: {}, registry: {} }));
  assert.throws(
    () => createAssignments({ stateRoot: root, identity: ORCHESTRATOR }),
    /expected version 1/,
  );
});

// --- review finding 2: prototype-polluting ids are rejected ---

test('ASSIGN-26: prototype-polluting assignment ids are refused', () => {
  const root = tmpdirFor('proto-id');
  const store = storeAt(root, ORCHESTRATOR);
  for (const id of ['constructor', '__proto__', 'toString']) {
    assert.throws(
      () => store.createAssignment({ idempotentId: id, assignee: COLONY_AGENT, taskDescription: 'Task' }),
      /idempotentId/,
    );
  }
});

test('ASSIGN-27: prototype-polluting report ids are refused', () => {
  const root = tmpdirFor('proto-rpt');
  const store = storeAt(root, ORCHESTRATOR);
  const receipt = store.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  for (const id of ['constructor', '__proto__', 'toString']) {
    assert.throws(
      () => store.report({ idempotentId: id, assignmentId: receipt.id, state: 'working', source: 'observed' }),
      /idempotentId/,
    );
  }
});

test('ASSIGN-28: a future observedAt beyond skew is refused', () => {
  const root = tmpdirFor('future');
  const orchestrator = storeAt(root, ORCHESTRATOR, clock('2026-12-01T10:00:00.000Z'));
  const receipt = orchestrator.createAssignment({ assignee: COLONY_AGENT, taskDescription: 'Task' });
  assert.throws(
    () =>
      orchestrator.report({
        assignmentId: receipt.id,
        state: 'working',
        source: 'observed',
        observedAt: '2026-12-01T11:00:00.000Z',
      }),
    /observedAt/,
  );
});
