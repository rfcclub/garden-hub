// ghub-transport - one agent-transport seam for every harness (issue #23).
//
// Every harness adapter implements the same small interface:
//
//   start(options)   - refuse an option the harness cannot honour, then start
//   stop()           - stop the session; status events stop after this
//   request(method, params) - structured request/response over the wire
//   send(method, params)    - notification with no response expected
//   onEvent(handler)        - subscribe to protocol events (session updates)
//   onStatus(handler)       - subscribe to adapter status changes
//   diagnostics()           - bounded, content-free adapter diagnostics
//   pendingQuestions()      - optional: the questions a turn is waiting on
//
// The hub talks only to this seam. State the hub shows comes from the
// harness's own protocol events, each labelled with its provenance; the hub
// never invents state. Terminal-screen streaming is out of scope.
//
// This module is the wire contract only: no harness process is started here.
// `createAcpAdapter` (ghub-transport-acp.mjs) is the first adapter behind it,
// and the tests replay captured protocol streams through a substituted
// transport, so only the transport is faked.

const CAPABILITY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const OPTION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export class TransportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}

function assertOptionName(name) {
  if (typeof name !== 'string' || !OPTION_PATTERN.test(name)) {
    throw new TransportError('invalid-option', `Invalid option name: ${String(name)}`);
  }
}

function assertCapabilityName(name) {
  if (typeof name !== 'string' || !CAPABILITY_PATTERN.test(name)) {
    throw new TransportError('invalid-capability', `Invalid capability name: ${String(name)}`);
  }
}

/**
 * Validate an adapter's declared capabilities against the seam. Each adapter
 * declares the capabilities it can honour; an option it cannot honour must be
 * refused before anything starts (see `assertOptionsSupported`).
 */
export function validateCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new TransportError('invalid-capability', 'Adapter capabilities must be an object');
  }
  const options = capabilities.options ?? {};
  const methods = capabilities.methods ?? {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TransportError('invalid-capability', 'Adapter capabilities.options must be an object');
  }
  if (!methods || typeof methods !== 'object' || Array.isArray(methods)) {
    throw new TransportError('invalid-capability', 'Adapter capabilities.methods must be an object');
  }
  for (const name of Object.keys(options)) {
    assertOptionName(name);
    if (typeof options[name] !== 'boolean') {
      throw new TransportError('invalid-capability', `Capability option "${name}" must be a boolean`);
    }
  }
  for (const name of Object.keys(methods)) {
    assertCapabilityName(name);
    if (typeof methods[name] !== 'boolean') {
      throw new TransportError('invalid-capability', `Capability method "${name}" must be a boolean`);
    }
  }
  return {
    options: { ...options },
    methods: { ...methods },
  };
}

/**
 * Refuse, before anything starts, every requested option the adapter did not
 * declare as supported. The refusal names the first offending option so the
 * caller can fix the request instead of guessing.
 */
export function assertOptionsSupported(capabilities, requested) {
  const declared = validateCapabilities(capabilities);
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) {
    throw new TransportError('invalid-option', 'Requested options must be an object');
  }
  for (const [name, value] of Object.entries(requested)) {
    assertOptionName(name);
    if (value !== true && value !== false) {
      throw new TransportError('invalid-option', `Option "${name}" must be a boolean`);
    }
    // An option explicitly set to false asks for nothing, so it needs no
    // support. Any other value (true) must be declared and true.
    if (value === true && declared.options[name] !== true) {
      throw new TransportError('unsupported-option', `Unsupported option: ${name}`);
    }
  }
  return declared;
}

// The methods every adapter must implement. Kept as one list so the validator
// below cannot drift from what the seam claims to require. `pendingQuestions`
// is deliberately absent: it is the optional half of answering, and the host
// reports a missing one as `unsupported` (issue #100) rather than rejecting an
// adapter that answers out of band.
export const TRANSPORT_METHODS = ['start', 'stop', 'request', 'send', 'onEvent', 'onStatus', 'diagnostics'];

/**
 * Check that an adapter satisfies the seam. Returns the validated capability
 * declaration. A missing method or a malformed declaration is a programming
 * error in the adapter, surfaced as a TransportError, not a runtime fault.
 */
export function assertTransportAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TransportError('invalid-adapter', 'Adapter must be an object');
  }
  for (const method of TRANSPORT_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new TransportError('invalid-adapter', `Adapter is missing ${method}()`);
    }
  }
  const capabilities = validateCapabilities(adapter.capabilities);
  return capabilities;
}

// The status vocabulary every adapter reports through onStatus. A status is
// only ever what the adapter observed; the hub projects it with provenance.
export const ADAPTER_STATUSES = ['starting', 'ready', 'working', 'waiting', 'done', 'stopped', 'failed', 'unknown'];

export function isAdapterStatus(value) {
  return ADAPTER_STATUSES.includes(value);
}

// A protocol event as the hub projects it. `kind` is the provenance label:
// "authoritative" when the harness reported it through the protocol, and
// "reported" when an observer inferred it. The hub must label anything it did
// not receive from the harness as observed/reported, never authoritative.
export const EVENT_KINDS = ['authoritative', 'reported', 'observed'];

// Project one raw protocol value into a hub event. Only allowlisted fields
// cross: kind, type, session id, status (when the harness reports one) and
// the observation time. No prompt, transcript, payload or path crosses.
export function projectTransportEvent({ kind, type, sessionId, status, observedAt } = {}) {
  if (!EVENT_KINDS.includes(kind)) {
    throw new TransportError('invalid-event', `Invalid event kind: ${String(kind)}`);
  }
  if (typeof type !== 'string' || type.trim() === '') {
    throw new TransportError('invalid-event', 'Event type must be a non-empty string');
  }
  const projected = { kind, type: type.trim() };
  if (typeof sessionId === 'string' && sessionId.trim() !== '') projected.session_id = sessionId.trim();
  if (status !== undefined) {
    if (!isAdapterStatus(status)) {
      throw new TransportError('invalid-event', `Invalid event status: ${String(status)}`);
    }
    projected.status = status;
  }
  if (observedAt !== undefined) {
    const instant = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
    if (!Number.isFinite(instant)) {
      throw new TransportError('invalid-event', 'Event observedAt must be a parseable timestamp');
    }
    projected.observed_at = new Date(instant).toISOString();
  }
  return projected;
}
