import { mapReasonixSession, MAX_INBOX_ITEMS, MAX_DECISIONS } from './ghub-reasonix-session.mjs';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v, types) => object(v) && Object.entries(types).every(([key, type]) => type === 'integer' ? Number.isInteger(v[key]) : typeof v[key] === type);
const money = (v) => fields(v, { amount: 'string', currency: 'string' });
const rate = (v) => fields(v, { base: 'string', quote: 'string', rate: 'number', source: 'string', asOf: 'string' }) && Number.isFinite(v.rate);
const valuation = (v) => fields(v, { basis: 'string', source: 'string', asOf: 'string' }) && money(v.money) && (v.rateSnapshot === undefined || v.rateSnapshot === null || rate(v.rateSnapshot));
const quote = (v) => fields(v, { estimated: 'boolean', costComplete: 'boolean', displayComplete: 'boolean', complete: 'boolean' }) && money(v.original) && (v.selected === undefined || v.selected === null || money(v.selected)) && (v.originalTotals === undefined || v.originalTotals === null || (Array.isArray(v.originalTotals) && v.originalTotals.every(money))) && (v.valuations === undefined || v.valuations === null || (object(v.valuations) && Object.values(v.valuations).every(valuation)));
const source = (v) => fields(v, { source: 'string', requests: 'integer', promptTokens: 'integer', completionTokens: 'integer', cacheHit: 'integer', cacheMiss: 'integer' }) && quote(v.cost);
const usage = (v) => fields(v, { requests: 'integer', promptTokens: 'integer', completionTokens: 'integer', cacheHit: 'integer', cacheMiss: 'integer', workMs: 'integer' }) && Array.isArray(v.sources) && v.sources.every(source) && (v.coldStart === undefined || v.coldStart === null || fields(v.coldStart, { promptTokens: 'integer', cacheHit: 'integer', cacheMiss: 'integer' }));
const decision = (v) => fields(v, { id: 'string', kind: 'string' }) && v.id.length > 0 && v.kind.length > 0 && (v.questions === undefined || v.questions === null || (Array.isArray(v.questions) && v.questions.every((q) => fields(q, { id: 'string', prompt: 'string' }) && Array.isArray(q.options) && q.options.every((o) => fields(o, { label: 'string' })))));
const approvalValid = (v) => typeof v === 'string' || fields(v, {
  defaulted: 'boolean', writesConfined: 'boolean', trust: 'string', trustable: 'boolean',
});
const statusValid = (v) => approvalValid(v?.approvalDefault) && fields(v, { agentCompositionLocked: 'boolean', label: 'string', running: 'boolean', busy: 'boolean', plan: 'boolean', autoApproveTools: 'boolean', bypass: 'boolean', toolApprovalMode: 'string', preset: 'string', goal: 'string', goalStatus: 'string', cwd: 'string', workspaceRoot: 'string', sessionPath: 'string', used: 'integer', window: 'integer', cacheHit: 'integer', cacheMiss: 'integer' }) && quote(v.sessionCostQuote) && usage(v.sessionUsage) && (v.decisions === undefined || v.decisions === null || (Array.isArray(v.decisions) && v.decisions.every(decision)));
const itemValid = (v) => fields(v, { id: 'string', intent: 'string', state: 'string', revision: 'integer', createdAt: 'string', updatedAt: 'string', preview: 'string', byteSize: 'integer', checksum: 'string' }) && v.state.length > 0 && (v.refs === undefined || v.refs === null || (Array.isArray(v.refs) && v.refs.every((ref) => fields(ref, { kind: 'string' }))));
// Reasonix sessioninbox.SchemaVersion is 3; InboxSnapshot can return a zero value on failure.
const inboxValid = (v) => fields(v, { schemaVersion: 'integer', revision: 'integer', paused: 'boolean', recovered: 'boolean' }) && v.schemaVersion === 3 && fields(v.capacity, { items: 'integer', maxItems: 'integer', bytes: 'integer', maxBytes: 'integer', maxItemBytes: 'integer' }) && Array.isArray(v.items) && v.items.every(itemValid) && (v.unrecovered === undefined || v.unrecovered === false);

// The host supplies an authenticated fetch-compatible client. It must honor the
// redirect and signal options; authentication and credential storage stay there.
export function createReasonixLiveSessionSource({ baseUrl, runtimeId, client, now = () => new Date(), timeoutMs = 2000 } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('An explicit base URL is required'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new TypeError('Invalid base URL');
  }
  if (typeof runtimeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runtimeId)) {
    throw new TypeError('An explicit runtime ID is required');
  }
  if (typeof client !== 'function' || typeof now !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 4000) {
    throw new TypeError('Invalid client or timeout');
  }
  const root = base.href.replace(/\/$/, '');

  async function get(path) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await client(`${root}/rt/${runtimeId}/${path}`, { method: 'GET', redirect: 'error', signal: controller.signal });
          if (!response.ok || response.redirected || response.status < 200 || response.status >= 300) throw new Error('Read failed');
          const value = await response.json();
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
          return value;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Read timed out')); }, timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: 'reasonix',
    async read() {
      const observedAt = now().toISOString();
      const [status, inbox] = await Promise.allSettled([get('status'), get('inbox')]);
      const oversizedInbox = Array.isArray(inbox.value?.items) && inbox.value.items.length > MAX_INBOX_ITEMS;
      const oversizedDecisions = Array.isArray(status.value?.decisions) && status.value.decisions.length > MAX_DECISIONS;
      const unreadable = Number(oversizedInbox) + Number(oversizedDecisions);
      const statusValue = oversizedDecisions ? { ...status.value, decisions: undefined } : status.value;
      const inboxValue = oversizedInbox ? undefined : inbox.value;
      const read = !unreadable && status.status === 'fulfilled' && statusValid(statusValue) && inbox.status === 'fulfilled' && inboxValid(inboxValue);
      if (status.status === 'rejected' && inbox.status === 'rejected') return { observedAt, records: [], sessions: [{ id: runtimeId, harness: 'reasonix' }], read, unreadable };
      const session = mapReasonixSession({ id: runtimeId, observedAt, status: statusValue, inbox: inboxValue?.schemaVersion === 3 ? inboxValue : undefined }).sessions[0];
      return { observedAt, records: [], sessions: [session], read, unreadable };
    },
  };
}
