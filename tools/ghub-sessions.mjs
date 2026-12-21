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
 * The six per-session fields a probe may declare, and the boundary rule that
 * governs them: none is inferred, none defaults to a healthy value, and the
 * three answers each of them can give are "proven", "not proven", or "this
 * source was never asked".
 *
 * The third answer is why the fields are absent on a row from a source that
 * declares no sessions rather than null on every row: emitting null everywhere
 * would make every existing source permanently incomplete for questions nobody
 * asked it.
 */
const PROBE_FIELDS = [
  'workspace', 'channel', 'turn', 'queue_depth', 'last_inbound_at', 'last_outbound_at',
];
// The three classes of wait the contract fixes, and that a probe may declare on
// a session. Closed on purpose: `kind` is the affordance the owner reads — allow
// or deny (`permission`), answer in text (`question`), or nothing answerable over
// this seam (`blocker`). A probe that cannot prove the class sends nothing and
// the row reports `kind: null` with its own reason, never a guess, and never a
// fourth value wearing a proof-state's clothes.
const ATTENTION_CLASSES = new Set(['permission', 'question', 'blocker']);
// A channel state is one of two proven values or 'unknown'. Drawn from a closed
// set because a probe's own wording must not cross: the client switches on it.
const CHANNEL_VALUES = new Set(['connected', 'disconnected']);
// The bound on a wait's own description. Shorter than a workspace: a summary is
// what the owner reads to decide, so it has to be a sentence, not a document.
const SUMMARY_MAX_CHARS = 280;
// A workspace is a path, so it is bounded the way every other crossing string
// is: no control characters, and short enough that one row cannot dominate a
// page. 512 is generous for a real path and bounds a hostile one.
const WORKSPACE_MAX_CHARS = 512;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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
  // A block is the one attention type the event schema carries today, and it is
  // an *event*: an agent writes it at the moment it stops, so the record's own
  // `ts` is when the wait began. That is why the reduction below may take
  // `since` from the record, and why nothing here needs to say so — this table
  // maps a record type to a class, and a record's instant is the only instant
  // it has.
  //
  // A permission request and a pending question are not events this log can
  // carry. A probe observes them as *current state* — the card is there now, and
  // no instant anywhere says when it appeared (verified against the Reasonix
  // source: `Decision` and `pendingApproval` hold no timestamp at all). So a
  // probe declares them on `sessions[].attention`, below, where an absent
  // `since` stays null instead of being stamped with the instant the probe
  // happened to look.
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
export function createEventLogSessionSource({ dir, read = null, windowBytes = 1024 * 1024, now = null } = {}) {
  // The host clock the source stamps its read with; the dashboard passes its own
  // so the stamp and the projection clock agree.
  const stamp = () => (now === null ? new Date() : new Date(clockMillis(now))).toISOString();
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
        return { observedAt: stamp(), records: answer };
      }
      return {
        observedAt: stamp(),
        ...readCoverage(answer),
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

/**
 * A read-only Antigravity source (#192). It wraps an explicitly configured
 * `read` (a controlled fixture or a host-owned reader); it discovers nothing,
 * opens no route and holds no credentials. The probe's own observation instant
 * is kept when it gave a valid one, so a declaration is never certified as
 * fresher than the look that produced it; otherwise the host clock stamps it.
 * Reads are bounded: past `maxRecords` the newest records are kept and the page
 * reports `windowed-read`. A throwing or malformed read rejects, which the page
 * reports as unavailable instead of an empty list.
 */
export const ANTIGRAVITY_MAX_RECORDS = 5000;

export function createAntigravitySessionSource({ read = null, now = null, id = 'antigravity', maxRecords = ANTIGRAVITY_MAX_RECORDS } = {}) {
  const stamp = () => (now === null ? new Date() : new Date(clockMillis(now))).toISOString();
  const bound = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? maxRecords : ANTIGRAVITY_MAX_RECORDS;
  return {
    id,
    read() {
      if (typeof read !== 'function') return { observedAt: stamp(), records: [] };
      const answer = read();
      if (Array.isArray(answer)) return bound_(answer, stamp(), bound, {});
      if (!answer || typeof answer !== 'object') throw new TypeError('Antigravity read returned no answer');
      const own = typeof answer.observedAt === 'string' && Number.isFinite(Date.parse(answer.observedAt)) ? answer.observedAt : stamp();
      return bound_(Array.isArray(answer.records) ? answer.records : [], own, bound, answer);
    },
  };
}

function readCoverage(answer) {
  if (!answer || !Object.hasOwn(answer, 'read')) return {};
  return { read: typeof answer.read === 'boolean' ? answer.read : null };
}

function bound_(records, observedAt, limit, answer) {
  const over = records.length > limit;
  const kept = over
    ? records.map((record, index) => ({ record, index, at: recordInstant(record) ?? -Infinity }))
      .sort((x, y) => y.at - x.at || y.index - x.index).slice(0, limit)
      .sort((x, y) => x.index - y.index).map((entry) => entry.record)
    : records;
  const out = {
    observedAt,
    ...readCoverage(answer),
    records: kept,
    unreadable: Number.isSafeInteger(answer.unreadable) && answer.unreadable > 0 ? answer.unreadable : 0,
    windowed: over || answer.windowed === true,
  };
  if (Array.isArray(answer.sources)) out.sources = answer.sources;
  if (Array.isArray(answer.source_status)) out.source_status = answer.source_status;
  if (Array.isArray(answer.sessions)) out.sessions = answer.sessions;
  return out;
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

// An ISO instant a declaration carries, normalised, or null when it carries
// none this projection will repeat. A declaration instant is echoed, not used
// to order the page, so an unparseable one costs the field and nothing else.
//
// The same future-skew bound the reducer applies to records applies here
// (`FUTURE_SKEW_MS`): an instant past the small allowance is not an observation
// of anything that happened, so it is dropped rather than displayed. Without
// this a probe could report a wait "since tomorrow" and the row would print an
// age that has not elapsed, which is the same defect as a missing age wearing
// the opposite sign.
function declaredInstant(value, limitMs = null) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) return null;
  if (limitMs !== null && parsed > limitMs) return null;
  return new Date(parsed).toISOString();
}

function declaredWorkspace(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > WORKSPACE_MAX_CHARS) return null;
  if (CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

// What the owner is being asked, already redacted by the collector. A summary is
// a single line: a newline would let one row draw another row in a terminal
// view, so the shape is flattened rather than truncated mid-sequence.
function declaredSummary(value) {
  if (typeof value !== 'string') return null;
  const flat = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (flat === '' || flat.length > SUMMARY_MAX_CHARS) return null;
  if (CONTROL_CHARS.test(flat)) return null;
  return flat;
}

/**
 * Read one session's declared attention item — the current state a probe can
 * observe but that no record carries (#89 gap 3, gap 4).
 *
 * Two rules, both about not inventing a fact:
 *
 * - **The class is only what the probe proved.** `kind` comes from a closed set
 *   of three, and anything else becomes `null` plus the reason
 *   `attention-kind-unproven`. A probe that observed *a* wait but cannot say
 *   which affair it is must not be mapped to `blocker` by convenience: the owner
 *   acts differently on a permission card than on a report of being stuck.
 * - **`since` is not `observedAt`.** An absent `since` stays null with reason
 *   `attention-since-unproven`. Stamping the read instant on a nine-hour wait
 *   produces an age that is entirely an artefact of when the probe looked: a lie
 *   that looks like a measurement.
 * - **A denial has to be a shape that cannot be produced by accident.** Only
 *   `{ open: false }` rules a wait out. An absent key, `null` and `{}` are all
 *   "the question was not answered", because all three are what an optional
 *   field, an unset binding and a `value ?? null` produce when the probe had
 *   nothing to say (#137). `null` used to sit on the denial side here, which put
 *   the accidental spelling on the stronger footing of the two.
 */
function readDeclaredAttention(declaration, limitMs) {
  const declared = declaration.attention;
  if (!declared || typeof declared !== 'object') {
    // The question was never answered. `attention` is not a probe field whose
    // empty value is itself an observation: an absent declaration and a
    // declaration of "nobody is waiting" are different answers, and the owner
    // reading the row has to be able to tell which one they got. So this is
    // named as a gap rather than reported as a settled "nothing is waiting" —
    // the row still cannot claim a wait it has no evidence for, but it no
    // longer claims the wait was ruled out.
    //
    // `null` lands here too, and deliberately: it carries no evidence of
    // looking, so it is the same answer as an absent key. The deliberate denial
    // is `{ open: false }` below, which nothing coerces into.
    return {
      attention: { open: false, kind: null, since: null, summary: null },
      sinceMs: null,
      unproven: ['attention'],
    };
  }
  if (declared.open === false) {
    // Present and explicitly not open: the one denial, and therefore a fact.
    // Nothing waiting, nothing unproven. This is the only spelling of the
    // negative answer — see the block above for why `null` is not one.
    //
    // A denial settles the question whatever else the object carries, so
    // `{open:false, since:'…'}` and `{open:false, kind:'permission'}` are
    // denials too, not contradictions. That is a decision, not an oversight:
    // `kind`, `since` and `summary` describe a wait, and a closed item has no
    // wait to describe, so those fields make no claim rather than a conflicting
    // one. The alternative — calling the object unproven whenever it carries
    // them — would make every probe that fills a fixed shape permanently
    // incomplete for a question it answered, which is the cost the honest
    // probe should not pay. What it must never do is *use* them: a closed wait
    // reports no age and no class, so nothing here can leak a stale instant
    // into a row that says nobody is waiting.
    return {
      attention: { open: false, kind: null, since: null, summary: null },
      sinceMs: null,
      unproven: [],
    };
  }
  if (declared.open !== true) {
    // An attention object that never states `open` is not a denial — it is the
    // question left unanswered in a shape that merely resembles an answer.
    // `{}`, `{kind:'permission'}`, `{open:1}` and `[]` all land here, and
    // reading any of them as "nobody is waiting" would drop a declared
    // permission wait on the floor with a row that certifies itself. Only
    // `open === false` settles the question in the negative; everything else
    // leaves it unproven, so the row claims neither a wait nor its absence.
    return {
      attention: { open: false, kind: null, since: null, summary: null },
      sinceMs: null,
      unproven: ['attention'],
    };
  }
  const kind = ATTENTION_CLASSES.has(declared.kind) ? declared.kind : null;
  const since = declaredInstant(declared.since, limitMs);
  const unproven = [];
  if (kind === null) unproven.push('attention-kind');
  if (since === null) unproven.push('attention-since');
  return {
    attention: {
      // `open` follows the declaration and not `since`, which is the whole of
      // gap 4: a probe that saw a wait but cannot date it reports the wait, and
      // the age is what stays unknown.
      open: true,
      kind,
      since,
      summary: declaredSummary(declared.summary),
    },
    // The reduction keeps `since` as an instant in milliseconds, and this
    // declaration is the other half of the same fact; it has to be comparable
    // with it. The ISO string above is the row's spelling, so the number is
    // carried beside it rather than re-parsed at every use — a `Math.min` of a
    // string and a number is NaN, and `isoOrNull` would silently report no age.
    sinceMs: since === null ? null : Date.parse(since),
    unproven,
  };
}

/**
 * Read one session declaration into the six probe fields plus the names of the
 * ones it did not prove.
 *
 * Every field answers "what did this probe prove", never "what is probably
 * true". `queue_depth: 0` is kept because an observed empty queue is a claim a
 * probe can make; an absent depth becomes null, because a default of 0 reads as
 * "nothing waiting" and that is a claim nobody made.
 *
 * One consequence worth naming: `turn.started_at` is the only way the contract
 * can describe a turn, so a probe that proved "no turn is running" has no value
 * to send and its `turn` reads as unproven. The shape cannot express that
 * negative yet; it is recorded as a limit rather than papered over with a
 * second field.
 */
function readDeclaration(declaration, limitMs) {
  const fields = {
    workspace: declaredWorkspace(declaration.workspace),
    // A channel is in one of three states and 'unknown' is one of them: unlike a
    // queue depth, "the probe could not prove the channel" is itself an honest
    // reading of the channel, so the spelling the contract fixes is used rather
    // than null.
    channel: CHANNEL_VALUES.has(declaration.channel) ? declaration.channel : 'unknown',
    turn: { started_at: declaredInstant(declaration.turn?.started_at, limitMs) },
    queue_depth: Number.isSafeInteger(declaration.queue_depth) && declaration.queue_depth >= 0
      ? declaration.queue_depth
      : null,
    last_inbound_at: declaredInstant(declaration.last_inbound_at, limitMs),
    last_outbound_at: declaredInstant(declaration.last_outbound_at, limitMs),
  };
  return { fields, unproven: unprovenFields(fields) };
}

// Which of the six probe fields this reading left unproven. Shared with the
// merge below so a merged reading reports gaps by the same rule a single one
// does — one spelling of "this was not proved", not two.
function unprovenFields(fields) {
  return PROBE_FIELDS.filter((field) => {
    if (field === 'turn') return fields.turn.started_at === null;
    if (field === 'channel') return fields.channel === 'unknown';
    return fields[field] === null;
  });
}

/**
 * One field, read across every declaration a probe made about one session.
 *
 * Agreement crosses; disagreement proves neither and the field is reported
 * unproven. There is deliberately no vote and no precedence: two declarations
 * are two answers to the same question, and picking one of them would make the
 * row depend on array order inside the probe's own response (#133). No proven
 * value at all is also null, so a field nobody proved keeps the empty value a
 * single unanswered declaration has.
 */
function agreeField(values) {
  const distinct = new Set(values.map((value) => JSON.stringify(value)));
  if (distinct.size !== 1) return null;
  return values[0];
}

/**
 * Read every declaration a probe made about one session into one reading.
 *
 * A probe is one source answering about the sessions it has attached, so two
 * declarations for one session are a malformed answer rather than two sessions.
 * They are merged instead of one being kept: the caller still names the
 * duplication at page level, because the projection cannot tell an accidental
 * repeat from a second answer, but the row itself must not depend on which one
 * came first.
 *
 * The merge rules follow the ones the row already applies when a record and a
 * declaration both prove one fact:
 *
 * - **the wait is open if any declaration says so**, so a card cannot be lost
 *   by array order — the failure #133 reports;
 * - **`kind` is the one agreed class across the open declarations**, and null
 *   with `attention-kind` unproven when they disagree. Two different classes
 *   are two different affairs, and choosing between them is the guess the
 *   contract forbids;
 * - **`since` is the earliest proven instant**, because the age of a wait is
 *   when it began, not the newest declaration of it;
 * - **a declaration that never answered the attention question keeps its gap
 *   named**, whatever the others answered, because SESSION-51 established that
 *   "not asked" and "proved none" are different answers. The row drops that gap
 *   only when a wait is in fact open, which is the same rule it already applies
 *   to a record that proved one.
 *
 * The six probe fields follow the opposite convention on purpose: their empty
 * values (`null`, and `'unknown'` for a channel) are already the documented
 * spelling of "not observed" (SESSION-40), so a declaration carrying one makes
 * no claim and cannot contradict another declaration that proved a value.
 */
function mergeDeclarations(declarations, limitMs) {
  const probes = declarations.map((declaration) => readDeclaration(declaration, limitMs));
  const waits = declarations.map((declaration) => readDeclaredAttention(declaration, limitMs));
  const proven = (values, empty) => values.filter((value) => value !== empty);
  const fields = {
    workspace: agreeField(proven(probes.map((probe) => probe.fields.workspace), null)),
    channel: agreeField(proven(probes.map((probe) => probe.fields.channel), 'unknown')) ?? 'unknown',
    turn: {
      started_at: agreeField(proven(probes.map((probe) => probe.fields.turn.started_at), null)),
    },
    queue_depth: agreeField(proven(probes.map((probe) => probe.fields.queue_depth), null)),
    last_inbound_at: agreeField(proven(probes.map((probe) => probe.fields.last_inbound_at), null)),
    last_outbound_at: agreeField(proven(probes.map((probe) => probe.fields.last_outbound_at), null)),
  };
  const open = waits.filter((wait) => wait.attention.open === true);
  const openKind = agreeField(proven(open.map((wait) => wait.attention.kind), null));
  const sinceMs = open
    .map((wait) => wait.sinceMs)
    .filter((instant) => instant !== null)
    .reduce((earliest, instant) => (earliest === null || instant < earliest ? instant : earliest), null);
  const unproven = [];
  // A declaration that never answered the question is a hole in the input even
  // when another declaration answered it, so it is named here; the row decides
  // below whether the answer it needs was in fact provided.
  if (waits.some((wait) => wait.unproven.includes('attention'))) unproven.push('attention');
  if (open.length > 0 && openKind === null) unproven.push('attention-kind');
  if (open.length > 0 && sinceMs === null) unproven.push('attention-since');
  return {
    probe: { fields, unproven: unprovenFields(fields) },
    wait: {
      attention: {
        open: open.length > 0,
        kind: open.length > 0 ? openKind : null,
        since: isoOrNull(sinceMs),
        summary: open.length > 0
          ? agreeField(proven(open.map((wait) => wait.attention.summary), null))
          : null,
      },
      sinceMs,
      unproven,
    },
  };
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
  sourceStatus = null,
  adapterRead = true,
  declaredSessions = null,
} = {}) {
  const clock = clockMillis(now);
  // The probe's own observation instant is bounded like every other instant:
  // one past the future-skew allowance is dropped, so it cannot certify a
  // declaration-only row as current and the row reports observation-time-unknown.
  const boundedObservedAt = declaredInstant(observedAt, clock + FUTURE_SKEW_MS);
  const observedMs = boundedObservedAt === null ? NaN : Date.parse(boundedObservedAt);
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

  // A composite probe reports per-source coverage as `source_status: [{ id, read }]` (#166).
  // A declared source without a boolean `read` is unknown, conflicting duplicate reports are
  // unknown, and the adapter reports its own coverage separately; an undeclared status id
  // is ignored. An unproven or failed source read makes the page incomplete rather than
  // letting it certify a source it never actually reached.
  const readStatus = new Map();
  for (const entry of Array.isArray(sourceStatus) ? sourceStatus : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entry.id;
    if (typeof id !== 'string' || !declaredSources.has(id) || id === adapterId) continue;
    const value = typeof entry.read === 'boolean' ? entry.read : null;
    if (!readStatus.has(id)) readStatus.set(id, value);
    else if (readStatus.get(id) !== value) readStatus.set(id, null);
  }
  const sourceStatuses = [...declaredSources].sort().map((id) => ({
    id,
    read: id === adapterId ? adapterRead : (readStatus.get(id) ?? null),
  }));
  if (sourceStatuses.some((entry) => entry.read === null)) reasons.push('source-read-unknown');
  if (sourceStatuses.some((entry) => entry.read === false)) reasons.push('source-read-failed');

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
  // A probe may also declare the sessions it has attached, with the per-session
  // state no record can carry (a record is a timed event; these are current
  // values with no instant of their own). A declaration and a record that name
  // the same session are the same row, so both are keyed the same way and the
  // declaration is attached to the group the records already built.
  const declarations = new Map();
  let unnamedDeclarations = 0;
  for (const declaration of Array.isArray(declaredSessions) ? declaredSessions : []) {
    if (!declaration || typeof declaration !== 'object') {
      unnamedDeclarations += 1;
      continue;
    }
    const rawId = declaration.id;
    const declaredId = typeof rawId === 'string'
      ? rawId
      : (typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : null);
    if (declaredId === null || declaredId.trim() === '') {
      // A declaration that cannot name its session is not a session, and it is
      // not silently equal to the declarations that can: it is counted.
      unnamedDeclarations += 1;
      continue;
    }
    // The declaration carries the same optional source label a record does, so
    // two harnesses that each call a session "1" stay two sessions.
    const attribution = attributeRecord({ source: declaration.source }, adapterId, declaredSources);
    const key = `${attribution.key}\u0000${declaredId}`;
    // Two declarations for one session are kept, not deduplicated: a probe is
    // one source answering twice about the same session, and discarding the
    // second silently let a declared wait read `working` on a page that
    // certified itself complete (#133). The group merge below decides what the
    // row says; the duplication itself is named at page level.
    const entry = declarations.get(key);
    if (entry) {
      entry.declarations.push(declaration);
      continue;
    }
    declarations.set(key, { declarations: [declaration], attribution, sessionId: declaredId });
  }
  for (const [key, entry] of declarations) {
    if (!bySession.has(key)) {
      bySession.set(key, { attribution: entry.attribution, sessionId: entry.sessionId, records: [] });
    }
    bySession.get(key).declarations = entry.declarations;
  }
  if ([...declarations.values()].some((entry) => entry.declarations.length > 1)) {
    reasons.push('duplicate-session-declaration');
  }
  if (unnamedDeclarations > 0) reasons.push('missing-session-id');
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
    const { attribution, sessionId, records: group, declarations: declared } = bySession.get(key);
    const { liveness, attention, seenAt } = reduceSession(group, clock);
    const sessionObservedAt = liveness.observedAt;
    // Every declaration this probe made about this session, read as one answer.
    // A single declaration takes exactly the path it always did; more than one
    // is merged by agreement rather than by array order (#133).
    const merged = declared ? mergeDeclarations(declared, clock + FUTURE_SKEW_MS) : null;
    // The harness is a label the probe attaches to the session rather than one
    // of the six proven fields, but it is still one question with possibly two
    // answers: two declarations that disagree prove neither, so the row falls
    // back to the neutral label instead of picking one at random. A declaration
    // that omits the label makes no claim at all, so it is not a disagreement —
    // the same way an absent `workspace` does not erase a proved one.
    const declaredHarness = declared
      ? agreeField(declared.map((entry) => entry.harness).filter((value) => value !== undefined && value !== null))
      : null;
    // A declaration has no instant of its own: the contract gives per-session
    // state, not per-session time. So the read that carried it is what the row
    // is known as of — but only when there is no record to speak for it.
    //
    // The distinction is deliberate. A declaration proves the session is
    // attached *now*; it says nothing about what the process did before, so it
    // must not certify an old report as current. Letting it set freshness
    // whenever it is present would make every probe-backed row permanently
    // fresh and the staleness warning permanently silent — the same shape as a
    // heartbeat certifying an old `done` (SESSION-14).
    const knownAsOf = seenAt ?? (merged && Number.isFinite(observedMs) ? observedMs : null);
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
    const stale = knownAsOf === null || clock - knownAsOf > staleAfterMs;
    const livenessStale = sessionObservedAt === null || clock - sessionObservedAt > staleAfterMs;
    const latest = orderedByTime(group).at(-1)?.record;
    // What the probe proved about the session itself, and what it did not.
    // Absent entirely for a source that never declared this session: those
    // fields were never asked for, which is not the same as unproven.
    const probe = merged?.probe ?? null;
    // What the probe proved about the current wait, if it declared one. This is
    // the only path by which a permission card or a pending question can reach
    // the row: no record type in the event schema carries them (#89 gap 3).
    const declaredWait = merged?.wait ?? null;
    //
    // Two sources of one fact, and one stated precedence rather than a merge
    // rule invented per field:
    //
    // - the wait is open if either source still says so, except that a proven
    //   denial closes one only a record opened. A record is evidence that a
    //   wait existed at its instant; the denial is an answer about *now*, from
    //   the only source that can see the current state. Dropping a record
    //   because a probe was silent would rebuild the nine-hour blindness, but
    //   keeping it because a probe said "answered" leaves a card the owner
    //   already answered reading `waiting` for the life of the session (#165).
    //   Silence is not a denial: only `{open:false}` closes anything (#137);
    // - when the declaration reports an open wait, it describes the wait that
    //   is happening *now*, so its `kind`, `summary` and `since` are the row's
    //   — even when they are unproven. Letting an older record's class stand in
    //   for a live card would be guessing which affair the owner is being
    //   asked about, and lending it that record's age is the same guess in
    //   another field (#167): the class and the age would then describe two
    //   different affairs as one wait. `since` is never filled from
    //   `observedAt`: an absent age stays absent, and the ordering rule already
    //   sorts a null age after every proven one inside group 1.
    const declaredOpen = declaredWait?.attention?.open === true;
    const declaredDenied = declaredWait !== null
      && declaredWait.attention.open === false
      && !declaredWait.unproven.includes('attention');
    const attentionOpen = declaredOpen || (attention.open && !declaredDenied);
    const declaredSince = declaredOpen ? declaredWait.sinceMs : null;
    const attentionSince = !attentionOpen ? null
      : declaredOpen ? declaredSince
        : attention.since;
    const attentionKind = !attentionOpen ? null
      : declaredOpen ? declaredWait.attention.kind
        : attention.kind;
    const attentionSummary = attentionOpen && declaredOpen ? declaredWait.attention.summary : null;
    // Named rather than implied, and absent rather than empty when nothing was
    // left unproven: "this source proved everything" and "this source was never
    // asked" must not read the same.
    //
    // The declared attention item contributes here whether or not it reports an
    // open wait: a probe that never answered the question left a gap, while one
    // that answered "nobody is waiting" did not.
    //
    // Every attention gap is a statement about *the row*, not about the
    // declaration, so each one is decided after the merge — from what the row
    // ended up able to say. Three cases, one rule:
    //
    // - the `attention` gap means "the row cannot say whether the owner is
    //   being waited on". When a record already proved a wait is open, that
    //   question is answered, whatever the declaration failed to say;
    // - the same for `attention-since`: a record that proved the instant the
    //   wait began answers the age question, so repeating the declaration's own
    //   unproven age beside a proved one makes the object contradict itself —
    //   one field reported and disowned at once;
    // - `attention-kind` is the case where the merge does *not* answer: the
    //   live declaration describes the wait happening now, and an older
    //   record's class is not evidence for which affair the owner is being
    //   asked about. It keeps its gap unless the row has a class.
    //
    // Naming a gap beside the fact that closes it is the same species of lie as
    // reporting silence for an observed wait, in the other direction.
    const declaredGaps = (declaredWait?.unproven ?? []).filter((name) => {
      if (name === 'attention') return !attentionOpen;
      if (name === 'attention-since') return attentionSince === null;
      if (name === 'attention-kind') return attentionKind === null;
      return true;
    });
    const unproven = [...(probe?.unproven ?? []), ...declaredGaps];
    // One reason per row, in order of consequence: the class of a live wait is
    // what the owner needs to decide with, so an unproven class outranks an
    // unproven age. Both names still travel in `unproven`.
    const attentionReason = attentionOpen && attentionKind === null ? 'attention-kind-unproven'
      : attentionOpen && attentionSince === null ? 'attention-since-unproven'
        : null;
    // A record from an undeclared source is legible but not vouched for: the
    // row is shown (dropping it is the defect) with the state it reported and
    // a provenance that says why the page does not certify it. The state is
    // never overwritten to hide the row: an invisible blocker is the failure
    // this projection exists to prevent. `stale` stays its own field, so a row
    // that is both undeclared and stale says both.
    //
    // The order of these questions is the order of their consequence, and each
    // row names one reason for itself: an unvouched source outranks everything,
    // an observed wait is a report rather than a silence, a declared session
    // with nothing to say is the silence this issue exists to surface, and a
    // probe that sent records but left fields unproven comes last — its doubt is
    // about five fields, not about the session.
    //
    // `no-observation` is deliberately not reached by a declaration that carries
    // a wait. That reason says "the probe attached to this session and had
    // nothing to report", and a probe that saw a card had something to report;
    // labelling its row as silence would bury the very fact the row exists to
    // surface under a liveness gap. The liveness axis still says what it does
    // (`liveness.state`, `liveness.stale`) without claiming the whole row was
    // unobserved.
    const reason = attribution.trusted === false ? UNTRUSTED_REASON
      : declaredOpen ? attentionReason ?? (unproven.length > 0 ? 'probe-fields-unproven' : null)
        : merged && seenAt === null ? 'no-observation'
          : seenAt === null ? 'observation-time-unknown'
            : stale ? 'stale'
              : unproven.length > 0 ? 'probe-fields-unproven' : null;
    const state = attentionOpen ? 'waiting' : (livenessStale ? 'unknown' : liveness.state);
    const row = {
      id: sessionIdFor(attribution.source, attribution.labelUsable ? sessionId : `${attribution.digest}:${sessionId}`),
      // A record's own runtime is the best evidence of which harness a session
      // belongs to; a declaration is the only evidence there is when the
      // session sent nothing. Both go through the allowlist, so neither can
      // carry a label the configuration did not name.
      harness: harnessLabel(latest?.runtime ?? declaredHarness, harnesses),
      // The event log carries no workspace label, so none is invented here; a
      // declaration may prove one, and an unprovable one stays null.
      workspace: probe ? probe.fields.workspace : null,
      // The field the slice-1 client reads, derived from both axes so that
      // client keeps working unmodified: an open item makes the session
      // waiting, whatever the process is doing. Liveness that could not be
      // confirmed as recent is unknown, never done.
      state,
      observed_at: isoOrNull(knownAsOf),
      stale,
      liveness: {
        state: livenessStale && liveness.state !== 'unknown' ? 'unknown' : liveness.state,
        observed_at: isoOrNull(sessionObservedAt),
        stale: livenessStale,
      },
      attention: {
        open: attentionOpen,
        kind: attentionKind,
        since: isoOrNull(attentionSince),
        summary: attentionSummary,
      },
      provenance: {
        source: attribution.source,
        kind: liveness.kind,
        observed_at: isoOrNull(knownAsOf),
        complete: reason === null,
        reason,
        // Named rather than implied, and absent rather than empty when nothing
        // was left unproven: "this source proved all six" and "this source was
        // never asked" must not read the same.
        ...(unproven.length > 0 ? { unproven } : {}),
      },
    };
    // The six probe fields are additions, not questions every source answers.
    // A source that declares nothing keeps exactly slice 1's row, so an
    // existing adapter does not become permanently incomplete for fields nobody
    // asked it to prove.
    if (probe) {
      row.channel = probe.fields.channel;
      row.turn = probe.fields.turn;
      row.queue_depth = probe.fields.queue_depth;
      row.last_inbound_at = probe.fields.last_inbound_at;
      row.last_outbound_at = probe.fields.last_outbound_at;
    }
    // The sort keys stay inside the projection: none of them is a new field the
    // client has to understand, and the identifier is used only as a tiebreak,
    // never as the order itself.
    // `knownAsOf`, not `seenAt`: a declared session that sent nothing is still
    // as fresh as the read that found it, and the order inside a rank should
    // follow what the row reports as its own observation time.
    return { row, trusted: attribution.trusted !== false, instant: knownAsOf, tie: row.id };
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
    // An unidentified row (`id === null`) has no session identity and no
    // `attention` axis, so it always sorts last within its rank (issue #140).
    if ((a.row.id === null) !== (b.row.id === null)) return a.row.id === null ? 1 : -1;
    // The instant a rank is read by is not the same question in every rank. A
    // wait is read by how long it has waited, so the oldest wait is the most
    // urgent and reads first — a two-minute wait is not more urgent than a
    // nine-hour one. Every other rank is read by recency: the newest
    // observation is the freshest thing an owner can act on, and inside
    // done/stopped the most recent finish is the one still worth looking at.
    let readByA = a.instant;
    let readByB = b.instant;
    let ascending = false;
    if (a.row.attention?.open && b.row.attention?.open) {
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
    source_status: sourceStatuses,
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
      adapterRead: !Object.hasOwn(answer, 'read') || answer.read === true
        ? true : answer.read === false ? false : null,
      sourceStatus: Array.isArray(answer.source_status) ? answer.source_status : null,
      unreadable: Number.isSafeInteger(answer.unreadable) ? answer.unreadable : 0,
      windowed: answer.windowed === true,
      // A probe may also declare the sessions it has attached. Absent means the
      // source was never asked, which keeps slice 1's behaviour exactly; an
      // empty array means it was asked and has none.
      declaredSessions: Array.isArray(answer.sessions) ? answer.sessions : null,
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

// Compose independent leaf adapters. Only the host can assign a source ID.
export function createCompositeSessionSource(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new TypeError('Expected session sources');
  const adapters = new Map();
  for (const source of sources) {
    const id = source?.id;
    if (!isSourceLabel(id) || id === 'composite' || adapters.has(id) || typeof source.read !== 'function') {
      throw new TypeError('Expected a unique leaf session source');
    }
    adapters.set(id, source);
  }

  async function readLeaf(source) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => source.read()),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: 'composite',
    async read() {
      const ids = [...adapters.keys()];
      const answers = await Promise.all([...adapters.values()].map(readLeaf));
      const result = { sources: [...ids], source_status: [], records: [], sessions: [], unreadable: 0, windowed: false };
      let oldest = Infinity;
      for (const [index, id] of ids.entries()) {
        const answer = answers[index];
        if (!Array.isArray(answer?.records)) {
          result.source_status.push({ id, read: false });
          continue;
        }
        const time = typeof answer.observedAt === 'string' ? Date.parse(answer.observedAt) : NaN;
        const flag = readCoverage(answer);
        let read = Object.hasOwn(flag, 'read') ? flag.read : true;
        if (Number.isFinite(time)) oldest = Math.min(oldest, time);
        else if (read === true) read = null;
        // Preserve nested coverage without letting a leaf speak for a configured peer.
        const children = new Set(Array.isArray(answer.sources) ? answer.sources.filter(isSourceLabel) : []);
        children.delete(id);
        for (const child of children) {
          if (child === 'composite' || adapters.has(child)) {
            result.unreadable++;
            read = false;
            continue;
          }
          result.sources.push(child);
        }
        const reported = new Set();
        for (const entry of Array.isArray(answer.source_status) ? answer.source_status : []) {
          if (children.has(entry?.id) && entry.id !== 'composite' && !adapters.has(entry.id)) {
            reported.add(entry.id);
            result.source_status.push({ id: entry.id, read: entry.read });
          }
        }
        for (const child of children) {
          if (!reported.has(child) && child !== 'composite' && !adapters.has(child)) {
            result.source_status.push({ id: child, read: null });
          }
        }
        for (const key of ['records', 'sessions']) {
          const rows = answer[key];
          if (rows === undefined) continue;
          if (!Array.isArray(rows)) { read = false; continue; }
          for (const row of rows) {
            if (!row || typeof row !== 'object' || (row.source != null && row.source !== id)) {
              result.unreadable++;
              read = false;
              continue;
            }
            result[key].push({ ...row, source: id });
          }
        }
        if (Number.isSafeInteger(answer.unreadable) && answer.unreadable > 0) result.unreadable += answer.unreadable;
        result.windowed ||= answer.windowed === true;
        result.source_status.push({ id, read });
      }
      result.observedAt = Number.isFinite(oldest) ? new Date(oldest).toISOString() : '';
      return result;
    },
  };
}
