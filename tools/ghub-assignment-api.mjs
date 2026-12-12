// ghub-assignment-api - authenticated HTTP boundary for assignment records.
//
// The store in ghub-assignments.mjs already refuses a write that does not come
// from the assigner or the assignee. This module adds the transport half: a
// bearer token is exchanged for an identity, only the identities in the
// operator's configuration may write, an Origin header must name an exact
// loopback origin, and a response always carries a receipt, never a token.
//
// Nothing here dispatches work. It records who was given what, who reported
// what, and when. Reads are open on loopback like the rest of the dashboard;
// writes are authenticated.

import { createAssignments, sameIdentity } from './ghub-assignments.mjs';

const MAX_BODY_BYTES = 8 * 1024;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const ASSIGNMENT_PATH = /^\/api\/assignments\/([A-Za-z0-9_-]{1,128})$/;
const REPORTS_PATH = /^\/api\/assignments\/([A-Za-z0-9_-]{1,128})\/reports$/;
const CANCEL_PATH = /^\/api\/assignments\/([A-Za-z0-9_-]{1,128})\/cancel$/;
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/;

export class AssignmentApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AssignmentApiError';
    this.status = status;
  }
}

// The token-to-identity map is the only place a token lives. It is compiled
// once and never serialized: a response carries the identity, never the token.
export function compileIdentities(entries) {
  if (entries === undefined || entries === null) return new Map();
  if (!Array.isArray(entries)) throw new Error('assignment identities must be an array');
  const tokenToIdentity = new Map();
  const seenIdentities = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('each assignment identity must be an object');
    }
    const { token, meshId, harness, role } = entry;
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
      throw new Error('an assignment identity token must be 16-128 url-safe characters');
    }
    if (tokenToIdentity.has(token)) throw new Error('an assignment identity token is duplicated');
    if (typeof meshId !== 'string' || meshId.trim() === '') {
      throw new Error('an assignment identity meshId must be a non-empty string');
    }
    if (typeof harness !== 'string' || harness.trim() === '') {
      throw new Error('an assignment identity harness must be a non-empty string');
    }
    if (role !== undefined && (typeof role !== 'string' || role.trim() === '')) {
      throw new Error('an assignment identity role must be a non-empty string');
    }
    const identity = { meshId: meshId.trim(), harness: harness.trim() };
    const key = `${identity.meshId}\u0000${identity.harness}`;
    if (seenIdentities.has(key)) throw new Error('an assignment identity is duplicated');
    seenIdentities.add(key);
    tokenToIdentity.set(token, {
      identity,
      role: role === undefined ? null : role.trim(),
    });
  }
  return tokenToIdentity;
}

function bearerToken(headers) {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(raw);
  return match ? match[1] : null;
}

// A write requires an exact loopback Origin. A request with no Origin is
// refused here rather than accepted, so a non-browser client cannot
// accidentally bypass the same-origin rule by omitting the header.
export function checkWriteOrigin(headers) {
  const origin = headers.origin;
  if (typeof origin !== 'string' || !LOOPBACK_ORIGIN.test(origin)) {
    throw new AssignmentApiError(403, 'Forbidden');
  }
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new AssignmentApiError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new AssignmentApiError(400, 'Invalid request')));
  });
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new AssignmentApiError(400, 'Invalid request body');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AssignmentApiError(400, 'Invalid request body');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssignmentApiError(400, 'Invalid request body');
  }
  return value;
}

function within(value, field, max) {
  if (value !== undefined && (typeof value !== 'string' || value.length > max)) {
    throw new AssignmentApiError(400, `Invalid ${field}`);
  }
  return value;
}

export function createAssignmentApi({ stateRoot, identities, staleAfterSeconds, now } = {}) {
  const tokens = compileIdentities(identities);
  const allowedIdentities = [...tokens.values()].map((entry) => entry.identity);

  // Every operation builds a fresh store bound to the authenticated identity,
  // so the permission checks in the store are the actual authority and this
  // layer only proves who is asking.
  function storeFor(identity) {
    return createAssignments({
      stateRoot,
      identity,
      allowedIdentities,
      ...(staleAfterSeconds === undefined ? {} : { staleAfterSeconds }),
      ...(now === undefined ? {} : { now }),
    });
  }

  function authenticate(headers) {
    const token = bearerToken(headers);
    if (token === null) throw new AssignmentApiError(401, 'Unauthorized');
    const entry = tokens.get(token);
    if (entry === undefined) throw new AssignmentApiError(401, 'Unauthorized');
    return entry;
  }

  // A state root that cannot be read is not the same as an empty one: it is
  // unavailable, and answering 400 would hide a real fault behind a client
  // error. Reads and writes both surface it as 503.
  function isUnavailableError(error) {
    const message = error instanceof Error ? error.message : '';
    return /corrupt state|expected version/.test(message);
  }

  function mapStoreError(error) {
    const message = error instanceof Error ? error.message : '';
    if (isUnavailableError(error)) return new AssignmentApiError(503, 'Assignments unavailable');
    if (/only the assigner|only the assignee/.test(message)) return new AssignmentApiError(403, 'Forbidden');
    if (/not found/.test(message)) return new AssignmentApiError(404, 'Not found');
    return new AssignmentApiError(400, 'Invalid request');
  }

  const configured = stateRoot !== undefined && stateRoot !== null && tokens.size > 0;

  // --- reads --------------------------------------------------------------

  function roster() {
    if (!configured) return { source: 'unavailable', agents: [] };
    // Any configured identity can read; the roster is the same for all of them.
    const [entry] = tokens.values();
    try {
      return { source: 'available', ...storeFor(entry.identity).roster() };
    } catch {
      return { source: 'unavailable', agents: [] };
    }
  }

  function listAssignments(searchParams) {
    if (!configured) return { source: 'unavailable', assignments: [] };
    const meshId = searchParams.get('assignee_mesh_id');
    const harness = searchParams.get('assignee_harness');
    const openText = searchParams.get('open');
    if (openText !== null && openText !== 'true' && openText !== 'false') {
      throw new AssignmentApiError(400, 'Invalid request');
    }
    if ((meshId === null) !== (harness === null)) throw new AssignmentApiError(400, 'Invalid request');
    const [entry] = tokens.values();
    try {
      const store = storeFor(entry.identity);
      const assignments = store.listAssignments({
        ...(meshId === null ? {} : { assignee: { meshId, harness } }),
        ...(openText === null ? {} : { open: openText === 'true' }),
      });
      return { source: 'available', observed_at: new Date().toISOString(), assignments };
    } catch (error) {
      if (error instanceof AssignmentApiError) throw error;
      if (isUnavailableError(error)) return { source: 'unavailable', assignments: [] };
      throw new AssignmentApiError(400, 'Invalid request');
    }
  }

  function getAssignment(assignmentId) {
    if (!configured) throw new AssignmentApiError(503, 'Assignments unavailable');
    const [entry] = tokens.values();
    const assignment = storeFor(entry.identity).getAssignment(assignmentId);
    if (assignment === null) throw new AssignmentApiError(404, 'Not found');
    return assignment;
  }

  // --- writes -------------------------------------------------------------

  function createAssignment(headers, body) {
    checkWriteOrigin(headers);
    const { identity } = authenticate(headers);
    const input = parseJsonObject(body);
    within(input.taskDescription, 'task description', 200);
    within(input.reference, 'reference', 300);
    within(input.idempotentId, 'idempotent id', 128);
    if (input.assignee === null || typeof input.assignee !== 'object' || Array.isArray(input.assignee)) {
      throw new AssignmentApiError(400, 'Invalid assignee');
    }
    const store = storeFor(identity);
    const receipt = store.createAssignment({
      ...(input.idempotentId === undefined ? {} : { idempotentId: input.idempotentId }),
      assignee: input.assignee,
      taskDescription: input.taskDescription,
      ...(input.reference === undefined ? {} : { reference: input.reference }),
    });
    return receipt;
  }

  function cancel(headers, assignmentId, body) {
    checkWriteOrigin(headers);
    authenticate(headers);
    const input = body.trim() === '' ? {} : parseJsonObject(body);
    within(input.idempotentId, 'idempotent id', 128);
    within(input.reason, 'reason', 200);
    const store = storeFor(authenticate(headers).identity);
    return store.cancelAssignment({
      ...(input.idempotentId === undefined ? {} : { idempotentId: input.idempotentId }),
      assignmentId,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
  }

  function report(headers, assignmentId, body) {
    checkWriteOrigin(headers);
    const { identity } = authenticate(headers);
    if (!configured) throw new AssignmentApiError(503, 'Assignments unavailable');
    const input = parseJsonObject(body);
    within(input.idempotentId, 'idempotent id', 128);
    within(input.reason, 'reason', 200);
    within(input.observedAt, 'observation time', 40);
    const store = storeFor(identity);
    const assignment = store.getAssignment(assignmentId);
    if (!assignment) throw new AssignmentApiError(404, 'Not found');
    const derivedSource = sameIdentity(identity, assignment.assigner)
      ? 'assigner'
      : sameIdentity(identity, assignment.assignee)
        ? 'assignee'
        : null;
    if (derivedSource === null) throw new AssignmentApiError(403, 'Forbidden');
    const claimedSource = typeof input.source === 'string' ? input.source : null;
    if (claimedSource !== null && claimedSource !== derivedSource) {
      throw new AssignmentApiError(403, 'Forbidden');
    }
    const record = store.report({
      ...(input.idempotentId === undefined ? {} : { idempotentId: input.idempotentId }),
      assignmentId,
      state: input.state,
      source: derivedSource,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    });
    return record;
  }

  function registerAgent(headers, body) {
    checkWriteOrigin(headers);
    const { identity, role } = authenticate(headers);
    if (!configured) throw new AssignmentApiError(503, 'Assignments unavailable');
    const input = parseJsonObject(body);
    // An agent may register only itself, identified by its full identity. The
    // body is a redundant echo of the identity so a caller cannot register
    // another agent by mistake.
    if (input.mesh_id !== identity.meshId || input.harness !== identity.harness) {
      throw new AssignmentApiError(403, 'Forbidden');
    }
    within(input.role, 'role', 40);
    const store = storeFor(identity);
    const entry = store.registerAgent({
      meshId: identity.meshId,
      harness: identity.harness,
      role: input.role ?? role ?? undefined,
    });
    return entry;
  }

  function matchWrite(url) {
    if (url.pathname === '/api/assignments') return { kind: 'create' };
    const reportMatch = REPORTS_PATH.exec(url.pathname);
    if (reportMatch) return { kind: 'report', assignmentId: reportMatch[1] };
    const cancelMatch = CANCEL_PATH.exec(url.pathname);
    if (cancelMatch) return { kind: 'cancel', assignmentId: cancelMatch[1] };
    if (url.pathname === '/api/agents') return { kind: 'register' };
    return null;
  }

  // The single write entry point. `handle` never throws: it maps a store or
  // input error to a status so the caller can answer with a plain JSON body.
  async function handleWrite(req, res, url, send) {
    const route = matchWrite(url);
    if (route === null) return false;
    if (!configured) {
      send(res, 503, { error: 'Assignments unavailable' });
      return true;
    }
    try {
      const body = await readBody(req);
      let value;
      if (route.kind === 'create') value = createAssignment(req.headers, body);
      else if (route.kind === 'report') value = report(req.headers, route.assignmentId, body);
      else if (route.kind === 'cancel') value = cancel(req.headers, route.assignmentId, body);
      else value = registerAgent(req.headers, body);
      send(res, 200, { source: 'available', ...value });
    } catch (error) {
      if (error instanceof AssignmentApiError) {
        send(res, error.status, { error: error.message });
      } else {
        const mapped = mapStoreError(error);
        send(res, mapped.status, { error: mapped.message });
      }
    }
    return true;
  }

  function matchRead(url) {
    if (url.pathname === '/api/roster') return { kind: 'roster' };
    if (url.pathname === '/api/assignments') return { kind: 'list' };
    const match = ASSIGNMENT_PATH.exec(url.pathname);
    if (match) return { kind: 'get', assignmentId: match[1] };
    return null;
  }

  function handleRead(url, send, res) {
    const route = matchRead(url);
    if (route === null) return false;
    try {
      if (route.kind === 'roster') send(res, 200, roster());
      else if (route.kind === 'list') send(res, 200, listAssignments(url.searchParams));
      else send(res, 200, { source: 'available', ...getAssignment(route.assignmentId) });
    } catch (error) {
      if (error instanceof AssignmentApiError) send(res, error.status, { error: error.message });
      else {
        const mapped = mapStoreError(error);
        send(res, mapped.status, { error: mapped.message });
      }
    }
    return true;
  }

  return { configured, handleWrite, handleRead, matchWrite };
}
