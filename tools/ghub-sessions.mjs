// ghub-sessions - read-only session list for the dashboard (slice 1).
//
// One existing read source (the append-only JSONL event log) sits behind a
// neutral adapter interface, so a harness-backed source can be added later
// without changing the projection or the HTTP route. This module observes
// sessions; it never starts, stops, answers or resumes one.
//
// Every state carries its provenance: which source reported it, when that was
// observed, and whether the observation is complete. A missing or stale
// source, or a record without a session identifier, yields unknown or an
// incomplete list. It never becomes `done`, and it never becomes a trusted
// empty list.
//
// No prompt, transcript, payload, personal path or credential crosses this
// boundary. The projection copies only the allowlisted fields below, hashes
// the source's own session identifier and neutralises unknown labels.

import { createHash } from 'node:crypto';
import { createEventLogTailReader } from './ghub-log.mjs';

export const SESSION_STATES = ['working', 'waiting', 'done', 'stopped', 'unknown'];
export const NEUTRAL_HARNESS = 'Other harness';

const SOURCE_ID = 'event-log';
const MAX_SESSIONS = 200;
// How many withheld row ids a capped page names. The count stays exact past
// this bound; only the list of names stops, so a page with a very large source
// cannot have its attribution grow without limit.
const DROPPED_ID_LIMIT = 50;
const DEFAULT_STALE_SECONDS = 900;
// A record stamped further ahead than this is not an observation of the past.
const FUTURE_SKEW_MS = 60_000;
const HARNESS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A source label is a name, not a path or a sentence: it becomes an id
// namespace and crosses to the client, so it is validated on the way in.
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The namespace used for a record whose own source label is unusable. It names
// no source, because there is no source name to name.
const UNUSABLE_SOURCE = 'unusable-source';
// A record from a source the page never declared is legible but not vouched
// for; the row says so instead of the page certifying it.
const UNTRUSTED_REASON = 'undeclared-source';
// Reading order, most decision-worthy first. A cap has to drop something when
// there are more sessions than slots, so it drops from the bottom: an owner who
// reads only the top of the page reads the rows that need an answer, and an
// idle or unobservable session is what falls off (#88).
//
// `unknown` is last on purpose. It is the least legible state a row can report —
// nothing was observed, or what was observed is too old to trust — so it is the
// row an owner can act on least.
const STATE_RANK = new Map([
  ['waiting', 0],
  ['working', 1],
  ['done', 2],
  ['stopped', 2],
  ['unknown', 3],
]);
const UNRANKED = 4;

/**
 * A source label is a name: it becomes an id namespace and crosses to the
 * client, so a path, a sentence or anything else is not a label.
 */
function isSourceLabel(value) {
  return typeof value === 'string' && SOURCE_PATTERN.test(value);
}

/**
 * Resolve which source a record speaks for.
 *
 * A record without `source` belongs to the page's own adapter, which is
 * slice 1's single-source behaviour. A record that names a source the page
 * declared is trusted. A record that names a source the page did not declare is
 * still *shown* — dropping it is the defect #90 reports — but as an incomplete
 * row that the page does not claim. A label that cannot be a name never crosses
 * the boundary: it is replaced by UNUSABLE_SOURCE and its digest keeps distinct
 * bad labels from merging into one row.
 */
function attributeRecord(record, adapterId, declaredSources) {
  const label = record.source;
  if (label === undefined || label === null) {
    return { key: adapterId, source: adapterId, trusted: true, labelUsable: true, digest: null };
  }
  if (!isSourceLabel(label)) {
    const digest = createHash('sha256').update(String(label)).digest('hex').slice(0, 32);
    return { key: `${UNUSABLE_SOURCE}:${digest}`, source: UNUSABLE_SOURCE, trusted: false, labelUsable: false, digest };
  }
  return {
    key: label,
    source: label,
    trusted: declaredSources.has(label),
    labelUsable: true,
    digest: null,
  };
}

// Event-log record type -> liveness state. Only a record that states an outcome
// may report it; an unrecognised type contributes no liveness of its own.
//
// These say whether the process is working. A block is deliberately *not* here:
// "the owner owes an answer" is a different fact from "the process is busy",
// and folding the two is the defect #87 reports — a single ordered reduction
// lets whichever record came last win, so a heartbeat after a block erases it.
const LIVENESS_STATES = new Map([
  ['SESSION_STARTED', 'working'],
  ['HEARTBEAT', 'working'],
  ['TASK_CLAIMED', 'working'],
  ['TASK_COMPLETED', 'working'],
  ['SESSION_ENDED', 'done'],
]);
// Looks retained only for reporting about types that describe a session without
// changing its state (e.g. a handoff or an insight). Reduction does not use
// them: a neutral record never advances a liveness observation, so a fresh
// neutral record can never certify an older state as fresh.
//
// An event schema predating this change calls `BLOCKER_REPORTED` a "state". It
// is not one, for the reason above: it opens an attention item.

// An attention item is opened by a record that says the owner owes an answer,
// and (once a resolution record exists in the schema) closed by that resolution.
// A liveness record never closes it, and it never expires: a wait is a fact
// about the owner, not an observation of the process, so the staleness window
// does not apply to it.
const ATTENTION_KINDS = new Map([
  // A block is the one attention type the event schema carries today. A
  // permission request and a pending question arrive through a harness probe,
  // not through this log, so they are not decoded from it here.
  ['BLOCKER_REPORTED', 'blocker'],
]);
// Attention types whose meaning is "the wait is over". The current schema has
// no such record, so this set is empty on purpose: a resolution must be named
// deliberately when it exists, rather than inferred from unrelated activity.
const ATTENTION_CLOSERS = new Set([]);

/**
 * The stable, namespaced session identifier. The source's own identifier is
 * hashed so that it cannot cross the boundary, and the digest keeps the same
 * session on the same ID across reads.
 */
export function sessionIdFor(source, sessionId) {
  return `${source}:${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)}`;
}

/**
 * A neutral session source. `read()` resolves to the records this source can
 * see plus the time it looked; a rejection means the source is disconnected.
 * The event log is one implementation of this interface, not the interface.
 */
export function createEventLogSessionSource({ dir, read = null, windowBytes = 1024 * 1024 } = {}) {
  // Without an injected read the source reads a bounded window of the newest
  // records, so a request cannot cost the age of the log. An injected read is
  // used as given, which keeps a test's synthetic history whole.
  //
  // The window is a coverage/cost trade, measured on a 60k-record store:
  // 512 KiB costs ~13 ms per page and 1 MiB ~31 ms, while 4 MiB costs ~105 ms
  // because the projection, not the read, then dominates. 1 MiB holds roughly
  // 7.5k events, about 37 per session at the 200-session cap. A session whose
  // last record fell outside it is reported unknown, and the page carries
  // `windowed-read` so the shortfall is never silent.
  const tail = read ? null : createEventLogTailReader(dir, { maxBytes: windowBytes });
  const readWindow = read ?? (() => tail.read());
  return {
    id: SOURCE_ID,
    read() {
      const answer = readWindow(dir);
      // readEvents returns a bare array; readEventsDetailed returns the records
      // plus how many lines could not be read, so corruption surfaces as an
      // incomplete list instead of silently certifying completeness.
      if (Array.isArray(answer)) {
        return { observedAt: new Date().toISOString(), records: answer };
      }
      return {
        observedAt: new Date().toISOString(),
        records: Array.isArray(answer?.records) ? answer.records : [],
        unreadable: Number.isSafeInteger(answer?.unreadable) && answer.unreadable > 0 ? answer.unreadable : 0,
        // A window that left bytes unread is reported, never absorbed: the
        // page says it is working from a window instead of claiming the whole
        // history.
        windowed: answer?.windowed === true,
      };
    },
  };
}

function recordInstant(record) {
  const parsed = typeof record?.ts === 'string' ? Date.parse(record.ts) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOrNull(instant) {
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

// The instant an ISO string names, or null when it names none. Used only to
// order rows the projection already built, so it never decides what a row says.
function instantOf(iso) {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

// The injected clock may be a Date, a number of milliseconds or a function.
function clockMillis(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * Order records for one session so that an out-of-order write cannot regress
 * the state: earlier instants first, and equal instants by their stable event
 * id. Records without a usable instant cannot be placed and are dropped.
 */
function orderedByTime(records) {
  return records
    .map((record) => ({ record, at: recordInstant(record) }))
    .filter((entry) => entry.at !== null)
    .sort((a, b) => (a.at === b.at
      ? String(a.record.event_id).localeCompare(String(b.record.event_id))
      : a.at - b.at));
}

// Reduce one session's records to the two axes the row reports.
//
// These are separate facts and are reduced separately:
//
// - `liveness` — is the process working, and when was that last observed. Only
//   a liveness record advances it, so a neutral record cannot certify it and a
//   block cannot erase it.
// - `attention` — is the owner being waited on, and since when. Opened by an
//   attention record, closed only by a resolution record. A liveness record
//   never closes it, and `since` is never rewritten by later activity: the age
//   of the wait is information, not an observation that can go stale.
//
// Before this split both facts went through one ordered reduction, so the last
// record in time won: a heartbeat after a block replaced `waiting` with
// `working`, and `since` had nowhere to live at all (#87).
//
// A third instant is returned and is not either axis: `seenAt`, the newest
// record that reported *any* fact about the session. The row is as fresh as
// that record, which is why a parked session only ever observed through its own
// blocker is a current row rather than a stale one — while `liveness.observedAt`
// stays null, because nothing ever reported what the process was doing. A
// neutral record (handoff, insight) still advances neither: it reports no fact,
// so it can never certify an older state as fresh.
function reduceSession(records, nowMs) {
  let livenessState = 'unknown';
  let kind = 'observed';
  let livenessObservedAt = null;
  let attentionKind = null;
  let attentionSince = null;
  let seenAt = null;

  for (const { record, at } of orderedByTime(records)) {
    if (at > nowMs + FUTURE_SKEW_MS) continue;
    // An attention close is applied first so that a record that both closes and
    // reports (none today) cannot leave the item open by ordering accident.
    if (ATTENTION_CLOSERS.has(record.type)) {
      attentionKind = null;
      attentionSince = null;
    }
    if (LIVENESS_STATES.has(record.type)) {
      livenessState = LIVENESS_STATES.get(record.type);
      kind = 'reported';
      livenessObservedAt = at;
      seenAt = at;
      // A session that ended is no longer waiting for anyone. This is the one
      // place a liveness record may close an attention item, and it is not a
      // heartbeat overriding a wait: it is the session itself reporting over.
      // Only `done` can appear here: `stopped` is a client-facing state with no
      // producing record in this schema, and `waiting` is no longer a liveness
      // value at all — it is derived from the attention axis.
      if (livenessState === 'done') {
        attentionKind = null;
        attentionSince = null;
      }
    }
    if (ATTENTION_KINDS.has(record.type)) {
      attentionKind = ATTENTION_KINDS.get(record.type);
      // The first unresolved record is what the owner has been waiting since; a
      // repeated block in the same wait must not reset the clock.
      attentionSince = attentionSince ?? at;
      // A block says a fact about the session, so the row is observed as of it.
      seenAt = at;
    }
  }

  return {
    liveness: { state: livenessState, kind, observedAt: livenessObservedAt },
    attention: { open: attentionSince !== null, kind: attentionKind, since: attentionSince },
    seenAt,
  };
}

// Bounded maximum: spreading an unbounded instant array into Math.max blows
// the call stack on large histories, which would mask a readable source as
// unavailable.
function maxInstant(instants) {
  let latest = null;
  for (const instant of instants) {
    if (instant !== null && (latest === null || instant > latest)) latest = instant;
  }
  return latest;
}

function harnessLabel(value, harnesses) {
  if (typeof value !== 'string' || !HARNESS_PATTERN.test(value)) return NEUTRAL_HARNESS;
  if (!harnesses) return NEUTRAL_HARNESS;
  return harnesses.get(value.toLowerCase()) ?? NEUTRAL_HARNESS;
}

/**
 * Project session records into the list the dashboard reads.
 *
 * `harnesses` is an optional Map of lowercased configured harness names to the
 * label they are displayed as. Without an entry a harness stays neutral.
 */
export function projectSessions({
  adapterId = SOURCE_ID,
  records,
  observedAt,
  now = new Date(),
  staleAfterSeconds = DEFAULT_STALE_SECONDS,
  harnesses = null,
  limit = MAX_SESSIONS,
  unreadable = 0,
  windowed = false,
  sources = null,
} = {}) {
  const clock = clockMillis(now);
  const observedMs = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  const reasons = [];

  // One page can carry records from more than one source, and a session is
  // identified by (source, instance_id), never by instance_id alone: two
  // harnesses may each legitimately use "1". Only sources the page declares
  // are trusted to speak; the page's own adapter id is always declared, so a
  // single-source projection keeps slice 1's behaviour unchanged.
  const declaredSources = new Set([adapterId]);
  for (const label of Array.isArray(sources) ? sources : []) {
    if (isSourceLabel(label)) declaredSources.add(label);
  }

  const bySession = new Map();
  const unidentified = [];
  let unusable = 0;
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object' || recordInstant(record) === null) {
      unusable += 1;
      continue;
    }
    const attribution = attributeRecord(record, adapterId, declaredSources);
    // The event schema accepts string or number instance_id (validateEvent).
    // A finite number is a valid identifier: normalise it to its stable string
    // form so 101 and 102 stay two sessions instead of collapsing into one
    // unidentified row.
    const rawId = record.instance_id;
    const sessionId = typeof rawId === 'string'
      ? rawId
      : (typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : null);
    if (sessionId === null || sessionId.trim() === '') {
      // A record that cannot name its session cannot be attributed to one, so
      // it is never folded into another session's state.
      unidentified.push(record);
      continue;
    }
    // The group key is (source, session): two harnesses that each use "1" are
    // two sessions, and an undeclared source is never folded into a declared
    // one. The key itself never crosses; the row id is derived from it.
    const key = `${attribution.key}\u0000${sessionId}`;
    if (!bySession.has(key)) bySession.set(key, { attribution, sessionId, records: [] });
    bySession.get(key).records.push(record);
  }
  if (unidentified.length > 0) reasons.push('missing-session-id');
  if (unusable > 0) reasons.push('unusable-record');
  if (Number.isSafeInteger(unreadable) && unreadable > 0) reasons.push('unreadable-record');
  // A record from a source the page never declared is not evidence the page can
  // use, so the page cannot certify itself. Naming the reason at page level is
  // the same discipline `missing-session-id` follows.
  if ([...bySession.values()].some((group) => group.attribution.trusted === false)) {
    reasons.push(UNTRUSTED_REASON);
  }
  // A bounded read that left bytes of history unread cannot call itself
  // complete: a session whose last record fell before the window would be
  // reported unknown (honestly) by a page that never said why.
  if (windowed === true) reasons.push('windowed-read');

  const staleAfterMs = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0
    ? staleAfterSeconds * 1000
    : DEFAULT_STALE_SECONDS * 1000;

  // Every row is built before the page is ordered and capped, because the order
  // depends on what each row turned out to report. Sorting the group keys first
  // and slicing was the defect #88 reports: the sort key was the raw session
  // identifier, so the reading order was the sort order of a digest and the cap
  // dropped whichever rows the digest happened to put last.
  const rows = [...bySession.keys()].map((key) => {
    const { attribution, sessionId, records: group } = bySession.get(key);
    const { liveness, attention, seenAt } = reduceSession(group, clock);
    const sessionObservedAt = liveness.observedAt;
    // Two different questions, two different instants.
    //
    // `stale` (the row) asks "is this row a current picture of the session", so
    // it follows the newest fact of any kind. A parked session whose only fact
    // is its own blocker is current, not stale.
    // `liveness.stale` asks "is the statement about what the process is doing
    // recent", so it follows only liveness records and is stale when no
    // liveness was ever reported — the doubt is about liveness alone.
    // Neither one lets an open attention item expire: its age is information to
    // display, not evidence that the fact lapsed (#87).
    const stale = seenAt === null || clock - seenAt > staleAfterMs;
    const livenessStale = sessionObservedAt === null || clock - sessionObservedAt > staleAfterMs;
    const latest = orderedByTime(group).at(-1)?.record;
    // A record from an undeclared source is legible but not vouched for: the
    // row is shown (dropping it is the defect) with the state it reported and
    // a provenance that says why the page does not certify it. The state is
    // never overwritten to hide the row: an invisible blocker is the failure
    // this projection exists to prevent. `stale` stays its own field, so a row
    // that is both undeclared and stale says both.
    const reason = attribution.trusted === false ? UNTRUSTED_REASON
      : seenAt === null ? 'observation-time-unknown'
        : stale ? 'stale'
          : null;
    const state = attention.open ? 'waiting' : (livenessStale ? 'unknown' : liveness.state);
    const row = {
      id: sessionIdFor(attribution.source, attribution.labelUsable ? sessionId : `${attribution.digest}:${sessionId}`),
      harness: harnessLabel(latest?.runtime, harnesses),
      // The event log carries no workspace label, so none is invented here.
      workspace: null,
      // The field the slice-1 client reads, derived from both axes so that
      // client keeps working unmodified: an open item makes the session
      // waiting, whatever the process is doing. Liveness that could not be
      // confirmed as recent is unknown, never done.
      state,
      observed_at: isoOrNull(seenAt),
      stale,
      liveness: {
        state: livenessStale && liveness.state !== 'unknown' ? 'unknown' : liveness.state,
        observed_at: isoOrNull(sessionObservedAt),
        stale: livenessStale,
      },
      attention: {
        open: attention.open,
        kind: attention.kind,
        since: isoOrNull(attention.since),
        summary: null,
      },
      provenance: {
        source: attribution.source,
        kind: liveness.kind,
        observed_at: isoOrNull(seenAt),
        complete: reason === null,
        reason,
      },
    };
    // The sort keys stay inside the projection: none of them is a new field the
    // client has to understand, and the identifier is used only as a tiebreak,
    // never as the order itself.
    return { row, trusted: attribution.trusted !== false, instant: seenAt, tie: row.id };
  });

  if (unidentified.length > 0) {
    const observed = maxInstant(unidentified.map(recordInstant));
    // An unidentified session is unknown and incomplete, but its staleness is
    // still computed from its newest record: old unidentified events must not
    // masquerade as a fresh observation.
    const unidentifiedStale = observed === null || clock - observed > staleAfterMs;
    rows.push({
      row: {
        id: null,
        harness: harnessLabel(orderedByTime(unidentified).at(-1)?.record?.runtime, harnesses),
        workspace: null,
        state: 'unknown',
        observed_at: isoOrNull(observed),
        stale: unidentifiedStale,
        provenance: {
          source: adapterId,
          kind: 'observed',
          observed_at: isoOrNull(observed),
          complete: false,
          reason: 'missing-session-id',
        },
      },
      // A record with no session identifier is not a session, so it is neither
      // trusted to displace a real row nor ever placed above one: its state is
      // unknown, which is the last rank.
      trusted: true,
      instant: observed,
      tie: '',
    });
  }

  // Order for reading, then cap. The comparison is a total order, so the same
  // page orders the same way on every read: trust tier first (a source the page
  // declared outranks one it never vouched for), then state rank (waiting, then
  // working, then done/stopped, then unknown), then the instant that rank is
  // read by, and the hashed id only as a tiebreak that is not itself a reading
  // order.
  rows.sort((a, b) => {
    if (a.trusted !== b.trusted) return a.trusted ? -1 : 1;
    const rankA = STATE_RANK.get(a.row.state) ?? UNRANKED;
    const rankB = STATE_RANK.get(b.row.state) ?? UNRANKED;
    if (rankA !== rankB) return rankA - rankB;
    // The instant a rank is read by is not the same question in every rank. A
    // wait is read by how long it has waited, so the oldest wait is the most
    // urgent and reads first — a two-minute wait is not more urgent than a
    // nine-hour one. Every other rank is read by recency: the newest
    // observation is the freshest thing an owner can act on, and inside
    // done/stopped the most recent finish is the one still worth looking at.
    let readByA = a.instant;
    let readByB = b.instant;
    let ascending = false;
    if (a.row.attention.open && b.row.attention.open) {
      readByA = instantOf(a.row.attention.since);
      readByB = instantOf(b.row.attention.since);
      ascending = true;
    }
    if (readByA !== readByB) {
      // An instant that was never reported sorts last in both directions: an
      // unknown age cannot claim to be the oldest wait or the newest sighting.
      if (readByA === null) return 1;
      if (readByB === null) return -1;
      return ascending ? readByA - readByB : readByB - readByA;
    }
    return a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0;
  });

  const truncated = rows.length > limit;
  if (truncated) reasons.push('truncated');
  const kept = truncated ? rows.slice(0, limit) : rows;
  const sessions = kept.map((entry) => entry.row);

  // A cap that only says "truncated" hides which rows it withheld. The same
  // discipline #72 established for the event log applies here: the loss stays
  // attributable. Two things are reported, because they answer different
  // questions — `by_state` counts what kind of row fell off, and `ids` names
  // which ones, in the same opaque id a shown row carries, so a reader can
  // follow a withheld session across two pages without the raw identifier ever
  // crossing the boundary.
  //
  // `ids` is bounded rather than unbounded: a source with far more sessions
  // than the cap could otherwise turn the attribution into the largest field on
  // the page. Past the bound the count stays exact and the ids stop, so the
  // page never quietly under-reports what it dropped.
  const dropped = { total: 0, by_state: {}, ids: [], ids_truncated: false };
  if (truncated) {
    // `ids_truncated` answers one question only: did the naming bound stop the
    // list of ids. A withheld row that has no id is counted in `total` and
    // `by_state` and is not a name the bound withheld, so comparing `total`
    // against `ids.length` would report the bound as hit whenever any unnamed
    // row fell off. The flag is raised by the bound itself, below.
    let unnameable = 0;
    for (const entry of rows.slice(limit)) {
      dropped.total += 1;
      dropped.by_state[entry.row.state] = (dropped.by_state[entry.row.state] ?? 0) + 1;
      // A row with no session identifier has no id to name; `by_state` already
      // counts it, and inventing an id here would claim an identity it has not.
      if (entry.row.id === null) {
        unnameable += 1;
      } else if (dropped.ids.length < DROPPED_ID_LIMIT) {
        dropped.ids.push(entry.row.id);
      }
    }
    // The names ran out only if more nameable rows were withheld than the bound
    // allows. `unnameable` is subtracted so that a page which withheld an
    // unidentified row and nothing else does not claim its ids were capped.
    dropped.ids_truncated = dropped.total - unnameable > dropped.ids.length;
  }

  // An empty source has no newest record, so it is available (with whatever
  // other incompleteness reasons apply), not stale.
  const latestInstant = maxInstant((Array.isArray(records) ? records : [])
    .map((record) => {
      const instant = recordInstant(record);
      return instant !== null && instant <= clock + FUTURE_SKEW_MS ? instant : null;
    }));
  const pageStale = latestInstant !== null && clock - latestInstant > staleAfterMs;
  if (pageStale) reasons.push('stale');

  let source = 'available';
  if (!Number.isFinite(observedMs)) {
    source = 'unknown';
    reasons.push('observation-time-unknown');
  } else if (pageStale) {
    source = 'stale';
  }

  const complete = source === 'available' &&
    sessions.length > 0 &&
    sessions.every((session) => session.provenance.complete) &&
    reasons.length === 0;

  // An incomplete page must always say why, at page level. Per-session
  // incompleteness (a stale confirmation, an observation time that was never
  // reported) folds into the page reasons here instead of leaving the list
  // untrusted for no stated reason; an empty source gets a reason of its own
  // for the same reason. Invariant: complete === false implies
  // incomplete_reasons is non-empty (pinned by SESSION-21).
  const incompleteReasons = [...new Set(reasons)];
  if (!complete) {
    for (const session of sessions) {
      const reason = session.provenance.reason;
      if (typeof reason === 'string' && !incompleteReasons.includes(reason)) {
        incompleteReasons.push(reason);
      }
    }
    if (sessions.length === 0 && !incompleteReasons.includes('empty-source')) {
      incompleteReasons.push('empty-source');
    }
  }

  return {
    source,
    adapter: adapterId,
    // Which sources the page speaks for: a single-source projection names
    // itself, and a composite one names the adapters that contributed. A client
    // reading a row's `provenance.source` can check it against this list.
    sources: [...declaredSources].sort(),
    observed_at: isoOrNull(observedMs),
    complete,
    incomplete_reasons: incompleteReasons,
    sessions,
    // What the cap withheld, by the state each withheld row reported. A page
    // under the cap reports `{ total: 0, by_state: {} }` rather than omitting
    // the field, so a client never has to guess whether silence means "nothing
    // dropped" or "this build does not count drops".
    dropped,
    unsupported: unsupportedCapabilities(),
  };
}

/**
 * Unavailable is not an empty list: a source that could not be read reports no
 * sessions and no trusted completeness.
 */
export function unavailableSessions(observedAt = new Date().toISOString()) {
  const observedMs = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  return {
    source: 'unavailable',
    adapter: null,
    observed_at: isoOrNull(observedMs),
    complete: false,
    incomplete_reasons: ['source-unavailable'],
    sessions: [],
    unsupported: unsupportedCapabilities(),
  };
}

/**
 * Read the session list through the neutral adapter. A rejection, a malformed
 * answer or a throw inside the projection all report the source unavailable.
 */
export async function readSessions({ sessionSource, now = new Date(), staleAfterSeconds, harnesses } = {}) {
  const observedAt = new Date().toISOString();
  if (!sessionSource || typeof sessionSource.read !== 'function') {
    return unavailableSessions(observedAt);
  }
  let answer;
  try {
    answer = await sessionSource.read();
  } catch {
    return unavailableSessions(observedAt);
  }
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.records)) {
    return unavailableSessions(observedAt);
  }
  try {
    const projected = projectSessions({
      adapterId: typeof sessionSource.id === 'string' ? sessionSource.id : SOURCE_ID,
      records: answer.records,
      observedAt: typeof answer.observedAt === 'string' ? answer.observedAt : observedAt,
      now,
      staleAfterSeconds,
      harnesses,
      // A composite source names the adapters whose records it carries. A
      // source that declares nothing keeps slice 1's single-source behaviour.
      sources: Array.isArray(answer.sources) ? answer.sources : null,
      unreadable: Number.isSafeInteger(answer.unreadable) ? answer.unreadable : 0,
      windowed: answer.windowed === true,
    });
    return { ...projected, adapter: typeof sessionSource.id === 'string' ? sessionSource.id : SOURCE_ID };
  } catch {
    return unavailableSessions(observedAt);
  }
}

// --- capability disclosure ------------------------------------------------

// Surfaces with no home anywhere in this build. The list is deliberately
// short, and every other surface #47 named is accounted for elsewhere — this
// array is the one place that says "nowhere", so a surface that moved must
// move out of it (#94):
//
//  - answer is host-derived. The authenticated transport host reports it as
//    unsupported / available-but-disabled / available, because only it knows
//    whether an adapter and an enabled command exist (#84);
//  - start, interrupt/resume and the policy layer are host-derived the same
//    way: `session-start`, `session-cancel` and `session-resume` are command
//    types the operator enables, and the policy layer runs inside the host
//    before an adapter sees a command (#94);
//  - changes is served by its own authenticated read,
//    `GET /api/sessions/changes`, which needs a configured workspace — a
//    thing this projection cannot supply and therefore does not claim (#94);
//  - terminal attach is the one surface re-scoped rather than delivered. The
//    ACP adapter states it never reads a harness's terminal screen, and no
//    pty or scrollback reader exists in this build, so claiming it as
//    available would be the exact lie this array prevents.
export function unsupportedCapabilities() {
  return [
    {
      id: 'terminal',
      label: 'Terminal attach',
      detail: 'No pty or scrollback reader exists; the ACP adapter never reads a terminal screen.',
    },
  ].map((entry) => ({ ...entry, status: 'unsupported' }));
}
