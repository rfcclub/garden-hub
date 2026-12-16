// Reconciliation for a pending scheduled slot (issue 33).
//
// A scheduled input is recorded before it is submitted, because its admission
// outcome can be lost. Reconciling asks one question: can we now tell that the
// recorded input reached the receiving server, from evidence we did not
// generate ourselves?
//
// The adapter's own thread history cannot answer that. History shows text that
// matches a client-generated id, and the client generates the id: a matching
// entry proves only that *some* input carrying our id and text was seen, not
// that this submission produced it. Ids collide across retries, restored
// drafts and other writers to the same thread. So history alone never yields
// `observed`; at best it yields `content-match-only`.
//
// `observed` requires an independent server-side observation of the request,
// marked `authenticated`: a record produced by the component that received the
// input, after the response to the submitter was lost. That is the positive
// control. If it is absent, unusable, unauthenticated or disagrees with the
// slot, the answer is `uncertain`.
//
// No decision here resends anything. The reconciliation reports; the owner of
// the slot decides. Absence from a complete history is `not-observed` with
// `resend: false`, because a pending record's whole purpose is to stop an
// automatic retry from turning one uncertainty into two deliveries.

const REASONS = Object.freeze({
  serverMatched: 'server-observation-matched',
  serverMismatch: 'server-observation-mismatch',
  serverUnusable: 'server-observation-unusable',
  serverUnauthenticated: 'server-observation-unauthenticated',
  collision: 'client-id-collision',
  contentOnly: 'content-match-only',
  historyUnavailable: 'history-unavailable',
  historyMalformed: 'history-malformed',
  historyIncomplete: 'history-incomplete',
  absent: 'absent-from-complete-history',
});

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function validatePending(pending) {
  if (!pending || typeof pending !== 'object' || Array.isArray(pending)) {
    throw new TypeError('pending must be an object');
  }
  requireText(pending.conversationId, 'pending.conversationId');
  requireText(pending.clientMessageId, 'pending.clientMessageId');
  requireText(pending.text, 'pending.text');
}

// History is read from another system, so a bad shape is data, not a bug:
// it degrades to `history-malformed` rather than throwing.
function readHistory(history) {
  if (!history || typeof history !== 'object' || Array.isArray(history)) {
    return { state: REASONS.historyUnavailable };
  }
  if (history.available === false) return { state: REASONS.historyUnavailable };
  if (!Array.isArray(history.entries)) return { state: REASONS.historyMalformed };

  const entries = [];
  for (const candidate of history.entries) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return { state: REASONS.historyMalformed };
    }
    if (typeof candidate.clientMessageId !== 'string' || !candidate.clientMessageId.trim()) {
      return { state: REASONS.historyMalformed };
    }
    if (typeof candidate.text !== 'string') return { state: REASONS.historyMalformed };
    entries.push({ clientMessageId: candidate.clientMessageId, text: candidate.text });
  }

  return {
    state: 'ok',
    entries,
    // Only an explicit `complete: true` may support a claim about absence.
    complete: history.complete === true,
  };
}

// A server observation is usable only when it is authenticated and identifies
// both the client id and the text the server received.
function readObservation(observation) {
  if (observation === undefined || observation === null) return { state: 'absent' };
  if (typeof observation !== 'object' || Array.isArray(observation)) {
    return { state: REASONS.serverUnusable };
  }
  if (typeof observation.clientMessageId !== 'string' || !observation.clientMessageId.trim()) {
    return { state: REASONS.serverUnusable };
  }
  if (typeof observation.text !== 'string') return { state: REASONS.serverUnusable };
  if (observation.authenticated !== true) return { state: REASONS.serverUnauthenticated };
  return { state: 'ok', clientMessageId: observation.clientMessageId, text: observation.text };
}

export function reconcileScheduled(pending, { history, serverObservation } = {}) {
  validatePending(pending);

  const observation = readObservation(serverObservation);
  const read = readHistory(history);

  const evidence = {
    matchingEntries: 0,
    conflictingEntries: 0,
    serverMatched: observation.state === 'ok'
      && observation.clientMessageId === pending.clientMessageId
      && observation.text === pending.text,
  };

  if (read.state === 'ok') {
    for (const candidate of read.entries) {
      if (candidate.clientMessageId !== pending.clientMessageId) continue;
      if (candidate.text === pending.text) evidence.matchingEntries += 1;
      else evidence.conflictingEntries += 1;
    }
  }

  const decision = (resolution, reason, extra = {}) => ({
    resolution,
    reason,
    contentSeen: evidence.matchingEntries > 0,
    origin: null,
    evidence: { ...evidence },
    slot: 'preserved',
    resend: false,
    ...extra,
  });

  // A reused client id makes the mapping from id to input ambiguous, so no
  // observation is strong enough to confirm this slot. The matching evidence
  // is still reported, never used.
  if (evidence.conflictingEntries > 0) {
    return decision('uncertain', REASONS.collision);
  }

  if (observation.state === REASONS.serverUnusable) {
    return decision('uncertain', REASONS.serverUnusable);
  }
  if (observation.state === REASONS.serverUnauthenticated) {
    return decision('uncertain', REASONS.serverUnauthenticated);
  }
  if (observation.state === 'ok') {
    if (!evidence.serverMatched) return decision('uncertain', REASONS.serverMismatch);
    return decision('observed', REASONS.serverMatched, { origin: 'server' });
  }

  // No usable observation. History can only say that matching content was seen.
  if (read.state !== 'ok') return decision('uncertain', read.state);
  if (evidence.matchingEntries > 0) return decision('uncertain', REASONS.contentOnly);
  if (!read.complete) return decision('uncertain', REASONS.historyIncomplete);
  return decision('not-observed', REASONS.absent);
}
