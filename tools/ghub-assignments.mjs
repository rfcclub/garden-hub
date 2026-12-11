// ghub-assignments - durable record of work an assigner hands to an agent.
//
// This module records assignments; it never dispatches them. An identity is a
// full mesh id plus its harness, so two agents that share a first name (or the
// same mesh id on different harnesses) never merge. Every write is performed by
// a store instance bound to one authenticated identity and returns a receipt.
//
// The current state of an assignment is derived at read time from its reports
// ordered by observation time, so repeated or late reports leave the same final
// state and a finished assignment is never reopened by a late "working" report.
// No prompt, transcript, token, hostname or filesystem path is stored here: an
// assignment keeps a short task description and at most one reference URL.
//
// State is read from disk on every operation and written with one atomic
// rename. All file work is synchronous, so a read-modify-write cannot interleave
// with another operation inside the same process, and a second store bound to a
// different identity on the same state root sees the first one's writes.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE = 'assignments.json';
const STATE_VERSION = 1;
export const DEFAULT_STALE_SECONDS = 3600;
export const REPORT_STATES = ['accepted', 'working', 'blocked', 'waiting', 'done', 'failed'];
export const REPORT_SOURCES = ['assignee', 'observed', 'assigner'];
const INITIAL_STATE = 'assigned';
const OPEN_STATES = new Set([INITIAL_STATE, 'accepted', 'working', 'blocked', 'waiting']);
const FINISHED_STATES = new Set(['done', 'failed', 'cancelled']);
const REFERENCE_PATTERN =
  /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:issues|pull)\/[1-9][0-9]*$/;
const MAX_DESCRIPTION = 200;

function assertString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} must be a non-empty string`);
  }
}

// An id is stored in a Map, so it can never reach Object.prototype. Ids that
// name an inherited property are still refused: a receipt or a read that
// echoed such a key back through a plain object would be ambiguous.
function assertSafeId(value, name) {
  if (Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
    throw new Error(`${name} must not be an object-prototype key`);
  }
}

function writeJsonAtomically(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// The result of reading the state root: the parsed state, { missing: true }
// when there is no file yet, or { corrupt: true, error } when the file exists
// but cannot be trusted. The three cases are kept apart on purpose: a missing
// file is a fresh root, while a corrupt or version-mismatched one must make
// every read unavailable instead of looking like an empty, healthy store.
function readState(path) {
  if (!existsSync(path)) return { missing: true };
  try {
    const raw = readFileSync(path, 'utf8');
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') {
      return { corrupt: true, error: 'corrupt state: root is not an object' };
    }
    if (stored.version !== STATE_VERSION) {
      return { corrupt: true, error: `corrupt state: expected version ${STATE_VERSION}, got ${stored.version}` };
    }
    if (!stored.assignments || !stored.reports || !stored.registry) {
      return { corrupt: true, error: 'corrupt state: missing required top-level keys' };
    }
    return stored;
  } catch (error) {
    return { corrupt: true, error: `corrupt state: ${error.message}` };
  }
}

// An identity is always the pair; a bare mesh id would let a shared first name
// (or the same mesh id on another harness) be attributed to the wrong agent.
export function normalizeIdentity(value, field = 'identity') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object with meshId and harness`);
  }
  assertString(value.meshId, `${field}.meshId`);
  assertString(value.harness, `${field}.harness`);
  return { meshId: value.meshId.trim(), harness: value.harness.trim() };
}

function identityKey(identity) {
  return `${identity.meshId}\u0000${identity.harness}`;
}

export function sameIdentity(left, right) {
  return identityKey(left) === identityKey(right);
}

// An observation time is accepted only as a parseable instant. A caller that
// sends an unparseable value is refused rather than silently timed as now,
// because a wrong observation time would reorder honest reports.
function validateObservedAt(value, now) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error('observedAt must be a parseable ISO-8601 timestamp');
  }
  const observedMs = Date.parse(value);
  const nowMs = now.getTime();
  // Reject observation times that are significantly in the future. A small
  // positive skew keeps honest reports from a slightly-fast clock while
  // preventing a caller from backfilling a future time that would keep the
  // roster stale=false far beyond the window.
  if (observedMs > nowMs + 5000) {
    throw new Error('observedAt must not be in the future');
  }
}

function instant(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Fold reports ordered by observation time into the current state. A finished
// state is sticky, so a report that arrives late never reopens the assignment.
function deriveState(assignment, reports) {
  let state = INITIAL_STATE;
  let last = { state, source: 'assigner', observed_at: assignment.created_at, reason: null };
  let count = 0;
  for (const report of reports) {
    if (FINISHED_STATES.has(state)) break;
    count += 1;
    state = report.state;
    last = {
      state: report.state,
      source: report.source,
      observed_at: report.observed_at,
      reason: report.reason ?? null,
    };
  }
  return { state, last, count, terminal: FINISHED_STATES.has(state) };
}

export function createAssignments({
  stateRoot,
  identity,
  allowedIdentities,
  now = () => new Date(),
  staleAfterSeconds = DEFAULT_STALE_SECONDS,
} = {}) {
  if (!stateRoot) throw new Error('stateRoot is required');
  const actor = normalizeIdentity(identity, 'identity');
  if (!Number.isSafeInteger(staleAfterSeconds) || staleAfterSeconds <= 0) {
    throw new Error('staleAfterSeconds must be a positive whole number');
  }
  const allowlist = allowedIdentities === undefined
    ? [actor]
    : allowedIdentities.map((entry) => normalizeIdentity(entry, 'allowedIdentities entry'));
  if (!allowlist.some((entry) => sameIdentity(entry, actor))) {
    throw new Error('identity is not allowed to write');
  }

  const statePath = join(stateRoot, STATE_FILE);
  ensureDir(stateRoot);

  // Read the state root once up front: a corrupt or version-mismatched file
  // must fail the store instead of being silently replaced by an empty one,
  // which would make every read look like an empty, healthy store.
  load();

  function load() {
    const stored = readState(statePath);
    if (stored && !stored.corrupt && !stored.missing) {
      return {
        ...stored,
        assignments: new Map(Object.entries(stored.assignments || {})),
        reports: new Map(Object.entries(stored.reports || {})),
        registry: new Map(Object.entries(stored.registry || {})),
        sequences: new Map(Object.entries(stored.sequences || {})),
      };
    }
    if (stored && stored.missing) {
      const initial = {
        version: STATE_VERSION,
        assignments: new Map(),
        reports: new Map(),
        registry: new Map(),
        sequences: new Map(),
      };
      writeJsonAtomically(statePath, toPlain(initial));
      return initial;
    }
    throw new Error(stored?.error || 'corrupt state');
  }

  function save(state) {
    writeJsonAtomically(statePath, toPlain(state));
  }

  function toPlain(state) {
    return {
      version: state.version,
      assignments: Object.fromEntries(state.assignments),
      reports: Object.fromEntries(state.reports),
      registry: Object.fromEntries(state.registry),
      sequences: Object.fromEntries(state.sequences),
    };
  }

  function requireAssignment(state, assignmentId, permission) {
    assertString(assignmentId, 'assignmentId');
    const assignment = state.assignments.get(assignmentId);
    if (!assignment) throw new Error('assignment was not found');
    if (permission === 'assigner' && !sameIdentity(assignment.assigner, actor)) {
      throw new Error('only the assigner can write this assignment');
    }
    if (permission === 'assignee' && !sameIdentity(assignment.assignee, actor)) {
      throw new Error('only the assignee can report this assignment');
    }
    return assignment;
  }

  function orderedReports(state, assignmentId) {
    return Array.from(state.reports.values())
      .filter((report) => report.assignment_id === assignmentId)
      .sort(
        (left, right) =>
          (instant(left.observed_at) ?? Infinity) - (instant(right.observed_at) ?? Infinity) ||
          left.sequence - right.sequence,
      );
  }

  function view(state, assignment) {
    const derived = deriveState(assignment, orderedReports(state, assignment.id));
    return {
      id: assignment.id,
      assigner: { ...assignment.assigner },
      assignee: { ...assignment.assignee },
      task_description: assignment.task_description,
      reference: assignment.reference,
      created_at: assignment.created_at,
      state: derived.state,
      state_source: derived.last.source,
      state_observed_at: derived.last.observed_at,
      state_reason: derived.last.reason,
      report_count: derived.count,
      open: OPEN_STATES.has(derived.state),
    };
  }

  function createAssignment({ idempotentId, assignee, taskDescription, reference } = {}) {
    const target = normalizeIdentity(assignee, 'assignee');
    assertString(taskDescription, 'taskDescription');
    const description = taskDescription.trim();
    if (description.length > MAX_DESCRIPTION) {
      throw new Error(`taskDescription must be ${MAX_DESCRIPTION} characters or fewer`);
    }
    if (reference !== undefined && reference !== null && reference !== '') {
      if (typeof reference !== 'string' || !REFERENCE_PATTERN.test(reference)) {
        throw new Error('reference must be a GitHub issue or pull request URL');
      }
    }
    let id;
    if (idempotentId === undefined) {
      id = `asgn-${randomUUID()}`;
    } else {
      assertString(idempotentId, 'idempotentId');
      assertSafeId(idempotentId, 'idempotentId');
      id = idempotentId;
    }

    const state = load();
    const existing = state.assignments.get(id);
    if (existing) return { ...view(state, existing), receipt: { id, duplicate: true } };

    const assignment = {
      id,
      assigner: { ...actor },
      assignee: target,
      task_description: description,
      reference: reference ? reference : null,
      created_at: now().toISOString(),
    };
    state.assignments.set(id, assignment);
    state.sequences.set(id, 0);
    save(state);
    return { ...view(state, assignment), receipt: { id, duplicate: false } };
  }

  function appendReport(state, assignment, { idempotentId, state: reportState, source, reason, observedAt }) {
    let id;
    if (idempotentId === undefined) {
      id = `rpt-${randomUUID()}`;
    } else {
      assertString(idempotentId, 'idempotentId');
      assertSafeId(idempotentId, 'idempotentId');
      id = idempotentId;
    }
    const existing = state.reports.get(id);
    if (existing) {
      if (existing.assignment_id !== assignment.id) {
        throw new Error('idempotentId already used for another assignment');
      }
      return { ...existing, receipt: { id, duplicate: true }, current: view(state, assignment) };
    }
    const sequence = (state.sequences.get(assignment.id) ?? 0) + 1;
    const record = {
      id,
      assignment_id: assignment.id,
      reporter: { ...actor },
      source,
      state: reportState,
      reason,
      // The observation time can be supplied by an observed source (a pull
      // request timestamp, for example). It is ordered as a time, never as a
      // string, so mixed offsets cannot invert two reports.
      observed_at: observedAt === undefined ? now().toISOString() : observedAt,
      sequence,
    };
    state.reports.set(id, record);
    state.sequences.set(assignment.id, sequence);
    save(state);
    return { ...record, receipt: { id, duplicate: false }, current: view(state, assignment) };
  }

  function report({ assignmentId, idempotentId, state: reportState, source, reason: reportReason, observedAt } = {}) {
    if (!REPORT_SOURCES.includes(source)) {
      throw new Error(`source must be one of: ${REPORT_SOURCES.join(', ')}`);
    }
    if (!REPORT_STATES.includes(reportState)) {
      throw new Error(`state must be one of: ${REPORT_STATES.join(', ')}`);
    }
    const state = load();
    const assignment = requireAssignment(state, assignmentId, null);
    if (source === 'assignee') requireAssignment(state, assignmentId, 'assignee');
    if (source === 'assigner') requireAssignment(state, assignmentId, 'assigner');
    if (source === 'observed' && !sameIdentity(actor, assignment.assigner)) {
      throw new Error('only the assigner can report as observed');
    }
    let blockReason = null;
    if (reportState === 'blocked') {
      assertString(reportReason, 'reason');
      if (reportReason.trim().length > MAX_DESCRIPTION) {
        throw new Error(`reason must be ${MAX_DESCRIPTION} characters or fewer`);
      }
      blockReason = reportReason.trim();
    } else if (reportReason !== undefined && reportReason !== null && typeof reportReason !== 'string') {
      throw new Error('reason must be a string');
    }
    if (observedAt !== undefined) {
      validateObservedAt(observedAt, now());
    }
    return appendReport(state, assignment, {
      idempotentId,
      state: reportState,
      source,
      reason: blockReason,
      observedAt,
    });
  }

  function cancelAssignment({ assignmentId, idempotentId, reason } = {}) {
    const state = load();
    const assignment = requireAssignment(state, assignmentId, 'assigner');
    let cancelReason = null;
    if (reason !== undefined && reason !== null) {
      assertString(reason, 'reason');
      if (reason.trim().length > MAX_DESCRIPTION) {
        throw new Error(`reason must be ${MAX_DESCRIPTION} characters or fewer`);
      }
      cancelReason = reason.trim();
    }
    return appendReport(state, assignment, {
      idempotentId,
      state: 'cancelled',
      source: 'assigner',
      reason: cancelReason,
    });
  }

  function registerAgent({ meshId, harness, role } = {}) {
    const target = normalizeIdentity({ meshId, harness }, 'agent');
    if (role !== undefined && (typeof role !== 'string' || role.trim() === '')) {
      throw new Error('role must be a non-empty string');
    }
    if (role !== undefined && role.trim().length > 40) {
      throw new Error('role must be 40 characters or fewer');
    }
    const state = load();
    const key = identityKey(target);
    const at = now().toISOString();
    const existing = state.registry.get(key);
    const entry = {
      mesh_id: target.meshId,
      harness: target.harness,
      role: role === undefined ? (existing?.role ?? 'worker') : role.trim(),
      registered_at: existing?.registered_at ?? at,
      last_seen_at: at,
    };
    state.registry.set(key, entry);
    save(state);
    return { ...entry, receipt: { key: `${target.meshId}/${target.harness}`, duplicate: Boolean(existing) } };
  }

  function touchAgent({ meshId, harness } = {}) {
    const target = normalizeIdentity({ meshId, harness }, 'agent');
    const state = load();
    const entry = state.registry.get(identityKey(target));
    if (!entry) return null;
    entry.last_seen_at = now().toISOString();
    save(state);
    return { ...entry };
  }

  function getAssignment(assignmentId) {
    assertString(assignmentId, 'assignmentId');
    const state = load();
    const assignment = state.assignments.get(assignmentId);
    if (!assignment) return null;
    return {
      ...view(state, assignment),
      reports: orderedReports(state, assignment.id).map((report) => ({
        id: report.id,
        reporter: { ...report.reporter },
        source: report.source,
        state: report.state,
        reason: report.reason,
        observed_at: report.observed_at,
      })),
    };
  }

  function listAssignments({ assignee, open } = {}) {
    const target = assignee === undefined ? null : normalizeIdentity(assignee, 'assignee');
    const state = load();
    const assignments = Array.from(state.assignments.values())
      .map((assignment) => view(state, assignment))
      .filter((assignment) => target === null || sameIdentity(assignment.assignee, target))
      .filter((assignment) => open === undefined || assignment.open === open);
    assignments.sort(
      (left, right) => right.created_at.localeCompare(left.created_at) || left.id.localeCompare(right.id),
    );
    return assignments;
  }

  // Read model joining the agent registry with open assignments. "Free" is
  // computed now: no open assignment and a registry entry seen inside the
  // online window. Nothing here is recalled or cached.
  function roster({ onlineWithinSeconds } = {}) {
    const window = onlineWithinSeconds ?? staleAfterSeconds;
    if (!Number.isSafeInteger(window) || window <= 0) {
      throw new Error('onlineWithinSeconds must be a positive whole number');
    }
    const nowMs = now().getTime();
    const staleThreshold = nowMs - staleAfterSeconds * 1000;
    const onlineThreshold = nowMs - window * 1000;
    const state = load();

    const open = Array.from(state.assignments.values())
      .map((assignment) => view(state, assignment))
      .filter((assignment) => assignment.open);

    const byAgent = new Map();
    for (const assignment of open) {
      const key = identityKey(assignment.assignee);
      if (!byAgent.has(key)) byAgent.set(key, []);
      byAgent.get(key).push(assignment);
    }

    const agents = Array.from(state.registry.values()).map((entry) => {
      const key = identityKey({ meshId: entry.mesh_id, harness: entry.harness });
      const openAssignments = (byAgent.get(key) ?? [])
        .sort((left, right) => right.created_at.localeCompare(left.created_at) || left.id.localeCompare(right.id))
        .map((assignment) => {
          const observedMs = instant(assignment.state_observed_at);
          const stale = !(observedMs !== null && observedMs >= staleThreshold);
          return {
            id: assignment.id,
            state: assignment.state,
            state_source: assignment.state_source,
            state_observed_at: assignment.state_observed_at,
            state_reason: assignment.state_reason,
            // An assignment with no report at all is "no report", and one whose
            // newest report fell outside the window is "stale". Neither is
            // ever presented as current work; a source without a usable
            // observation time counts as stale.
            report_status:
              assignment.report_count === 0 ? 'no-report' : stale ? 'stale' : 'current',
            open: true,
            task_description: assignment.task_description,
            reference: assignment.reference,
          };
        });
      const lastSeenMs = instant(entry.last_seen_at);
      const online = lastSeenMs !== null && lastSeenMs >= onlineThreshold;
      return {
        mesh_id: entry.mesh_id,
        harness: entry.harness,
        role: entry.role,
        online,
        open_assignments: openAssignments,
        // Free is only claimed for a registered agent seen inside the window
        // with no open assignment. An unknown or disconnected agent is neither
        // free nor busy here; it is simply not shown as available.
        free: openAssignments.length === 0 && online,
      };
    });

    agents.sort(
      (left, right) =>
        left.mesh_id.localeCompare(right.mesh_id) || left.harness.localeCompare(right.harness),
    );

    return {
      observed_at: new Date(nowMs).toISOString(),
      stale_after_seconds: staleAfterSeconds,
      online_within_seconds: window,
      agents,
    };
  }

  return {
    actor: { ...actor },
    createAssignment,
    cancelAssignment,
    report,
    registerAgent,
    touchAgent,
    getAssignment,
    listAssignments,
    roster,
  };
}
