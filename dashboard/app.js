// Garden Hub is read-only. Remote text is inserted as text, never HTML.
'use strict';

(function main() {
  const queueList = document.getElementById('queue-list');
  const queueStatus = document.getElementById('queue-status');
  const queueCategories = document.getElementById('queue-categories');
  const $ = (selector) => document.querySelector(selector);
  const AUTO_REFRESH_MS = 600_000;
  const MANUAL_REFRESH_MS = 60_000;
  const GITHUB_REQUEST_MS = 70_000;
  const state = {
    view: 'floor', repo: '', number: null, reposLoaded: false, reposLoading: false,
    project: null, review: null, projectCache: new Map(), reviewCache: new Map(),
    projectAttempts: new Map(), reviewAttempts: new Map(),
    projectFlights: new Set(), reviewFlights: new Set(),
    events: [], works: [], focused: new Set(),
    eventsWithheld: 0, eventLossReasons: new Set(),
  };
  // A link that leaves the dashboard opens its own tab, so the view being read stays as it is.
document.addEventListener('click', event => {
  const link = event.target?.closest?.('a[href]');
  if (link && /^https?:/i.test(link.getAttribute('href'))) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
}, true);
const eventsBody = $('#events-body'), eventsStatus = $('#events-status'), eventsMore = $('#events-more');
  const worksBody = $('#works-body'), worksStatus = $('#works-status'), worksMore = $('#works-more');
  const sessionsBody = $('#sessions-body'), sessionsStatus = $('#sessions-status'), sessionsUnsupported = $('#sessions-unsupported');
  const authBanner = $('#auth-banner'), authBannerText = $('#auth-banner-text'), sessionLogout = $('#session-logout');
  const repoSelect = $('#githubRepo'), projectStatus = $('#githubProjectStatus'), projectItems = $('#githubProjectItems');
  const reviewStatus = $('#githubReviewStatus'), reviewContent = $('#githubReviewContent');
  let refreshTimer = null;

  const AUTH_FAILURE_REASONS = new Set([
    'missing-session',
    'tampered-session',
    'session-expired',
    'replayed-session',
    'invalid-origin',
    'invalid-credentials',
  ]);

  function authFailureMessage(status, reason) {
    switch (reason) {
      case 'session-expired':
        return 'Session expired (401). Displayed data may be stale; sign in again to continue.';
      case 'replayed-session':
        return 'Session was signed out and cannot be reused (410). Sign in again to continue.';
      case 'tampered-session':
        return 'Session cookie is invalid (400). Sign in again to continue.';
      case 'invalid-origin':
        return 'Request origin or host was rejected (403). Open the dashboard from an allowed origin.';
      case 'missing-session':
        return 'Authentication required (401). Sign in to load dashboard data.';
      case 'invalid-credentials':
        return 'Authentication credentials were rejected (401). Sign in again.';
      default:
        return `Authentication required or session ended (${status}). Sign in to continue.`;
    }
  }

  function showAuthBanner(status, reason) {
    if (sessionLogout) sessionLogout.hidden = true;
    if (!authBanner || !authBannerText) return;
    authBannerText.textContent = authFailureMessage(status, reason);
    authBanner.dataset.reason = reason || String(status);
    authBanner.hidden = false;
  }

  function hideAuthBanner() {
    if (!authBanner) return;
    authBanner.hidden = true;
    delete authBanner.dataset.reason;
  }

  function handleAuthResponse(response, body, { isSessionsRoute = false } = {}) {
    if (response && response.ok) {
      hideAuthBanner();
      return;
    }
    const status = response && typeof response.status === 'number' ? response.status : 0;
    if (status !== 400 && status !== 401 && status !== 403 && status !== 410) return;
    const reason = body && typeof body.reason === 'string' ? body.reason : null;
    if (reason && AUTH_FAILURE_REASONS.has(reason)) {
      showAuthBanner(status, reason);
      return;
    }
    if (!isSessionsRoute && (status === 401 || status === 403 || status === 410)) {
      showAuthBanner(status, null);
    }
  }

  if (sessionLogout) {
    sessionLogout.addEventListener('click', async () => {
      sessionLogout.disabled = true;
      try {
        const response = await fetch(new URL('/api/session/logout', window.location.origin), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        });
        const body = await response.json().catch(() => null);
        if (response.ok) {
          sessionLogout.hidden = true;
          if (authBanner && authBannerText) {
            authBannerText.textContent = 'Signed out. Session has been revoked.';
            authBanner.dataset.reason = 'signed-out';
            authBanner.hidden = false;
          }
          window.location.assign('/auth');
          return;
        }
        handleAuthResponse(response, body);
      } catch {
        if (authBanner && authBannerText) {
          authBannerText.textContent = 'Sign-out failed. Could not reach the dashboard server.';
          authBanner.hidden = false;
        }
      } finally {
        sessionLogout.disabled = false;
      }
    });
  }

  function clearRefreshTimer() {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  function scheduleRefresh(view, key, last) {
    if (document.visibilityState === 'hidden' || state.view !== view ||
        (view === 'project' ? state.repo !== key : reviewKey() !== key)) return;
    clearRefreshTimer();
    const delay = Math.max(0, AUTO_REFRESH_MS - (performance.now() - last));
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (document.visibilityState === 'hidden' || state.view !== view) return;
      if (view === 'project' && state.repo === key) loadProject();
      if (view === 'review' && reviewKey() === key) loadReview();
    }, delay);
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function safeQueueHref(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port ||
          url.username || url.password || url.search || url.hash ||
          !/^\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/(issues|pull)\/[1-9][0-9]*$/i.test(url.pathname)) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function formatAge(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 'source update time unknown';
    if (seconds < 90) return 'source updated less than two minutes ago';
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `source updated ${minutes} minutes ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `source updated ${hours} hours ago`;
    return `source updated ${Math.round(hours / 24)} days ago`;
  }

  function categoryState(category) {
    let text;
    switch (category.status) {
      case 'ok':
        text = category.complete === true
          ? (category.items.length ? `${category.items.length} matching ${category.items.length === 1 ? 'item' : 'items'}.` : 'No matching items in the latest response.')
          : 'Source state incomplete; this is not a complete queue.';
        break;
      case 'stale': text = 'Source data is stale; this list may be incomplete.'; break;
      case 'unknown': text = 'Source freshness is unknown; this list may be incomplete.'; break;
      case 'truncated': text = 'More items exist; this list is incomplete.'; break;
      case 'unavailable': text = 'Source unavailable. This is not an empty queue.'; break;
      case 'rule-missing': text = 'No owner-actionable rule is configured; this queue is incomplete.'; break;
      default: text = 'Source state unknown; this queue is incomplete.';
    }
    if (category.truncated === true && category.status !== 'truncated') {
      text += ' More items exist; this list is incomplete.';
    }
    return text;
  }

  function queueItem(item) {
    const li = document.createElement('li');
    li.className = 'queue-item';
    const heading = document.createElement('p');
    heading.textContent = item.description == null ? 'Unknown reason' : String(item.description);
    li.append(heading);
    const meta = document.createElement('p');
    meta.className = 'status';
    const parts = [];
    if (item.repository) parts.push(String(item.repository));
    if (item.issue) parts.push(`#${item.issue}`);
    parts.push(formatAge(item.age_seconds));
    meta.textContent = parts.join(' - ');
    li.append(meta);
    if (item.stale === true) {
      const stale = document.createElement('p');
      stale.className = 'status';
      stale.textContent = 'The source update is stale or its time is unknown.';
      li.append(stale);
    }
    const href = item.link && safeQueueHref(item.link.href);
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.rel = 'noopener noreferrer';
      a.textContent = typeof item.link.label === 'string' ? item.link.label : 'Open source';
      li.append(a);
    }
    return li;
  }

  // Request identity prevents an old response from updating a restored page
  // or overwriting a later retry after a timeout.
  let queueTimer = null;
  let queueTimerMs = null;
  let queueActive = true;
  let queueRequest = null;
  function scheduleQueue(seconds) {
    const ms = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds <= 2147483
      ? seconds * 1000 : 60000;
    if (queueTimer !== null && queueTimerMs === ms) return;
    if (queueTimer !== null) window.clearInterval(queueTimer);
    queueTimerMs = ms;
    queueTimer = window.setInterval(function refreshOwnerQueue() { void loadQueue(); void loadOverviewWork(); }, ms);
  }

  function queueUnavailable() {
    if (queueTimer === null) scheduleQueue(60);
    queueStatus.textContent = 'The queue is unavailable. Any displayed items may be stale.';
    queueCategories.textContent = 'The last successful result may be out of date.';
    renderColonyQueue(null);
    for (const detail of queueList.querySelectorAll('.queue-category .status')) {
      detail.textContent = 'The last successful result may be out of date.';
    }
  }

  async function loadQueue() {
    if (!queueActive || queueRequest) return;
    const request = { controller: new AbortController(), timeout: null };
    queueRequest = request;
    request.timeout = window.setTimeout(() => {
      if (queueRequest !== request) return;
      queueRequest = null;
      request.controller.abort();
      if (queueActive) queueUnavailable();
    }, 10000);
    try {
      const page = await fetchPage('/api/queue', null, request.controller.signal);
      if (!queueActive || queueRequest !== request) return;
      if (!page || !Array.isArray(page.categories) || page.categories.length === 0 ||
          page.categories.some((category) => !category || typeof category !== 'object' ||
            !Array.isArray(category.items) || category.items.some((item) => !item || typeof item !== 'object'))) {
        throw new Error('invalid queue response');
      }
      scheduleQueue(page.refresh_seconds);
      clear(queueList);
      const lines = [];
      for (const category of page.categories) {
        const items = category.items;
        const state = categoryState({ ...category, items });
        const header = document.createElement('li');
        header.className = 'queue-category';
        const title = document.createElement('p');
        title.textContent = typeof category.label === 'string' ? category.label : 'Unnamed category';
        const detail = document.createElement('p');
        detail.className = 'status';
        detail.textContent = state;
        header.append(title, detail);
        queueList.append(header);
        for (const item of items) queueList.append(queueItem(item));
        lines.push(`${title.textContent}: ${state}`);
      }
      for (const deferred of Array.isArray(page.deferred) ? page.deferred : []) {
        lines.push(`${typeof deferred.label === 'string' ? deferred.label : 'Unnamed category'}: not yet supported.`);
      }
      if (page.source === 'available') {
        queueStatus.textContent = 'Ordered for triage. Resolve items at their source; this page is read-only.';
      } else if (page.source === 'unavailable') {
        queueStatus.textContent = 'The queue source is unavailable. This is not an empty queue.';
      } else {
        queueStatus.textContent = 'The queue source state is unknown. This list may be incomplete.';
      }
      queueCategories.textContent = lines.join(' ');
      renderColonyQueue(page);
    } catch {
      if (!queueActive || queueRequest !== request) return;
      queueUnavailable();
    } finally {
      window.clearTimeout(request.timeout);
      if (queueRequest === request) queueRequest = null;
    }
  }

  window.addEventListener('pagehide', () => {
    queueActive = false;
    if (queueRequest) {
      const request = queueRequest;
      queueRequest = null;
      window.clearTimeout(request.timeout);
      request.controller.abort();
    }
    if (agentsRequest) {
      const request = agentsRequest;
      agentsRequest = null;
      request.controller.abort();
    }
    if (queueTimer !== null) window.clearInterval(queueTimer);
    queueTimer = null;
    queueTimerMs = null;
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || queueActive) return;
    queueActive = true;
    void loadQueue();
  });

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined && content !== null) node.textContent = String(content);
    if (className) node.className = className;
    return node;
  }
  function cell(value) { return element('td', value); }
  function formatTime(value) {
    if (typeof value !== 'string') return '';
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').replace('.000Z', ' UTC') : '';
  }
  async function fetchPage(path, cursor, signal) {
    const url = new URL(path, window.location.origin);
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal });
    if (!response.ok) {
      let body = null;
      try { body = await response.json(); } catch { /* ignore non-JSON error body */ }
      handleAuthResponse(response, body);
      throw new Error('request failed');
    }
    handleAuthResponse(response);
    return response.json();
  }

  function githubFailureMessage(kind, error, stale) {
    const reason = error?.reason;
    const staleTail = kind === 'Milestones' ? 'showing stale milestones.' : 'showing stale data.';
    const unavailTail = kind === 'Milestones' ? 'Milestones are unavailable.' : `${kind} is unavailable.`;
    if (reason === 'rate-limited') {
      return `GitHub rate limit reached · ${stale ? staleTail : unavailTail}`;
    }
    if (reason === 'auth-failed') {
      return `GitHub authentication failed · ${stale ? staleTail : unavailTail}`;
    }
    return stale ? `Refresh failed · ${staleTail}` : unavailTail;
  }

  async function fetchJSON(path, params = {}, timeoutMs = 0) {
    const url = new URL(path, window.location.origin);
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, value);
    }
    const controller = timeoutMs ? new AbortController() : null;
    let timer;
    try {
      const request = (async () => {
        const response = await fetch(url, { headers: { accept: 'application/json' }, signal: controller?.signal });
        if (!response.ok) {
          const error = new Error('request failed');
          let body = null;
          try {
            body = await response.json();
            if (body && (body.reason === 'rate-limited' || body.reason === 'auth-failed')) {
              error.reason = body.reason;
            }
          } catch { /* ignore non-JSON error body */ }
          handleAuthResponse(response, body);
          throw error;
        }
        handleAuthResponse(response);
        return response.json();
      })();
      if (!controller) return await request;
      return await Promise.race([request, new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('request timed out')); }, timeoutMs);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // The work projection is a database observation, not a presence signal.
  const overview = {
    active: true, epoch: 0, milestoneTimer: null, lastWorkAttempt: undefined,
    workRequest: null, workResult: null, repoRequest: null, reposLoaded: false, repo: '',
    attempts: new Map(), flights: new Map(), cached: new Map(), hasWork: false,
  };
  const overviewRepo = $('#overview-repository');
  const overviewWorkStatus = $('#overview-work-status');
  const overviewMilestoneStatus = $('#overview-milestone-status');

  function overviewVisible() {
    return overview.active && ['floor', 'track'].includes(state.view) && document.visibilityState !== 'hidden';
  }
  function stopOverview() {
    overview.epoch++;
    stopColonyRefresh();
    if (overview.milestoneTimer !== null) clearTimeout(overview.milestoneTimer);
    overview.milestoneTimer = null;
    overview.repoRequest = null;
  }
  function orderLink(orderId) {
    if (orderId == null) return cell('—');
    const id = String(orderId);
    if (!/^[A-Za-z0-9_.-]{1,120}$/.test(id)) return cell(id);
    const td = element('td');
    const link = element('a', id);
    link.href = `#order-${encodeURIComponent(id)}`;
    td.append(link);
    return td;
  }
  function workLink(work) {
    const label = `${work.repository} #${work.issue}`;
    const href = Number.isSafeInteger(work.issue) && work.issue > 0 && typeof work.repository === 'string'
      ? safeQueueHref(`https://github.com/${work.repository}/issues/${work.issue}`) : null;
    if (!href) return element('span', label);
    const link = element('a', label);
    link.href = href; link.rel = 'noopener noreferrer';
    return link;
  }
  function renderWorkOverview(page) {
    const lane = $('#overview-lane'), projects = $('#overview-projects'), reviews = $('#overview-reviews');
    lane.replaceChildren(); projects.replaceChildren(); reviews.replaceChildren();
    const byState = new Map(), byProject = new Map();
    const reviewRows = [];
    for (const work of page.works) {
      byState.set(work.state, (byState.get(work.state) || 0) + 1);
      byProject.set(work.repository, (byProject.get(work.repository) || 0) + 1);
      if (work.state === 'in-review' || work.state === 'revising') reviewRows.push(work);
    }
    for (const name of ['running', 'queued', 'checkpointed', 'in-review', 'revising', 'blocked']) {
      if (!byState.has(name)) continue;
      const row = element('div', undefined, 'overview-row');
      row.append(element('span', name.replaceAll('-', ' ')), element('strong', byState.get(name)));
      lane.append(row);
    }
    const examples = page.works.slice(0, 12);
    if (examples.length) {
      const list = element('div', undefined, 'overview-work-list');
      for (const work of examples) {
        const row = element('div', undefined, 'overview-work-item');
        row.append(workLink(work), element('small', `${work.state.replaceAll('-', ' ')} · ${formatTime(work.updated_at) || 'update time unknown'}`));
        list.append(row);
      }
      lane.append(list);
      if (page.works.length > examples.length) lane.append(element('p', `${page.works.length - examples.length} more recorded items in this result.`, 'meta'));
    }
    for (const [name, count] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
      const row = element('div', undefined, 'overview-row');
      row.append(element('span', name), element('strong', count)); projects.append(row);
    }
    for (const work of reviewRows) {
      const row = element('div', undefined, 'overview-row');
      row.append(workLink(work), element('small', work.state.replaceAll('-', ' '))); reviews.append(row);
    }
    if (!byState.size) lane.append(element('p', 'No recorded work in the configured scope.', 'meta'));
    if (!byProject.size) projects.append(element('p', 'No recorded projects in this result.', 'meta'));
    if (!reviewRows.length) reviews.append(element('p', 'No recorded issues in review in this result.', 'meta'));
    overview.hasWork = true;
    overviewWorkStatus.textContent = 'Recorded states read ' + (formatTime(page.observed_at) || 'at an unknown time') +
      '; timestamps are source updates, not live worker presence.' + (page.truncated ? ' Incomplete: additional matching work exists.' : '');
  }
  function restoreWorkOverview() {
    const result = overview.workResult;
    if (!result) return;
    if (result.page) renderWorkOverview(result.page);
    if (result.unavailable) {
      overviewWorkStatus.textContent = 'The work source is unavailable.' + (overview.hasWork ? ' Displayed records may be stale.' : '');
    }
  }
  async function loadOverviewWork() {
    if (!overviewVisible() || overview.workRequest) return;
    if (overview.lastWorkAttempt !== undefined && performance.now() - overview.lastWorkAttempt < 60_000) return;
    overview.lastWorkAttempt = performance.now();
    const request = { epoch: overview.epoch }; overview.workRequest = request;
    try {
      const page = await fetchJSON('/api/work-overview', {}, 10_000);
      if (overview.workRequest !== request) return;
      if (page.source !== 'available' || !Array.isArray(page.works) || typeof page.truncated !== 'boolean' ||
          page.works.some(work => !work || typeof work.repository !== 'string' || !Number.isSafeInteger(work.issue) ||
            work.issue < 1 || !['running', 'queued', 'checkpointed', 'in-review', 'revising', 'blocked'].includes(work.state))) {
        throw new Error('unavailable');
      }
      overview.workResult = { page, unavailable: false };
      if (overviewVisible()) restoreWorkOverview();
    } catch {
      if (overview.workRequest === request) {
        overview.workResult = { page: overview.workResult?.page || null, unavailable: true };
        if (overviewVisible()) restoreWorkOverview();
      }
    } finally { if (overview.workRequest === request) overview.workRequest = null; }
  }
  // Progress is only what the table proves: state, review round, linked pull request.
  const workload = { request: null };
  function ageText(iso, nowMs, suffix = ' ago') {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return 'age unknown';
    const s = Math.max(0, Math.floor((nowMs - ms) / 1000));
    if (s < 60) return `${s}s${suffix}`;
    if (s < 3600) return `${Math.floor(s / 60)}m${suffix}`;
    if (s < 86400) return `${Math.floor(s / 3600)}h${suffix}`;
    return `${Math.floor(s / 86400)}d${suffix}`;
  }
  // The overview is a projection of observations. Cards keep their identity
  // when an order changes lanes; missing evidence never becomes a running job.
  const COLONY_REFRESH = { work: 5000, agents: 10000, github: 60000 };
  const colony = { timers: [], agentCards: new Map(), workload: null, repositories: null, projects: new Map(), agents: null, cards: new Map(), repoCards: new Map(), reviewerCards: new Map(), reviews: new Map(), rendered: false, projectReadAt: null, projectFlight: false };

  function colonyText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function colonyExecution(order, attempt) {
    if (order.state === 'open') return 'queued';
    if (order.state === 'waiting') return 'waiting';
    if (order.state !== 'claimed' || !attempt || attempt.is_current === false || attempt.is_current === 0) return 'unknown';
    if (attempt.assignee !== undefined && attempt.assignee !== order.assignee) return 'unknown';
    if (attempt.repo !== undefined && (typeof attempt.repo !== 'string' || attempt.repo.toLowerCase() !== order.repository?.toLowerCase())) return 'unknown';
    if (attempt.kind !== undefined && attempt.kind !== order.kind) return 'unknown';
    if (attempt.liveness === 'stale') return 'stale';
    if (attempt.liveness !== 'active') return 'unknown';
    if (attempt.state === 'claimed') return 'reserved';
    return attempt.state === 'running' && attempt.execution_started_at ? 'running' : 'unknown';
  }

  function colonyOrders() {
    const page = colony.workload;
    const evidence = page?.attempt_evidence;
    const rows = evidence?.available === true && Array.isArray(evidence.rows) ? evidence.rows : [];
    const attempts = new Map(rows.map(row => [row.order_id, row]));
    return (page?.orders || []).filter(order => order.open === true).map(order => ({
      order, execution: colonyExecution(order, attempts.get(order.order_id)),
    }));
  }

  function colonyOrderTitle(order) {
    const project = colony.projects.get(order.repository);
    const items = order.pull_request ? project?.pullRequests : project?.issues;
    const number = order.pull_request || order.issue;
    return items?.find(item => item.number === number)?.title || order.kind || 'Work order';
  }

  const COLONY_EXECUTION_LABEL = { running: 'Running verified', reserved: 'Reserved', stale: 'Stale', queued: 'Queued', waiting: 'Waiting', unknown: 'Execution unknown' };
  const COLONY_VERDICT_WORD = { open: 'PR open', changes: 'CR', approved: 'approved', ready: 'merge-ready' };
  // A verdict outlives one GitHub refresh and its reads, no longer.
  const COLONY_VERDICT_TTL_MS = 150_000;
  const COLONY_VERDICT_READS = 40;
  // CLI heartbeats come about hourly; after two missed ones the report is old.
  const COLONY_REPORT_TTL_MS = 2 * 3600_000;
  const COLONY_SLOTS = 8;
  const COLONY_QUEUE_SHOWN = 6;

  function colonyShortRepo(repo) { return repo ? repo.split('/').at(-1) : 'withheld'; }

  function colonyOrderRef(order) {
    const number = order.pull_request || order.issue;
    return number ? (order.pull_request ? 'PR#' : 'I#') + number : order.kind || 'order';
  }

  function colonyOrderHref(order) {
    const number = order.pull_request || order.issue;
    return number && order.repository
      ? safeQueueHref('https://github.com/' + order.repository + '/' + (order.pull_request ? 'pull' : 'issues') + '/' + number) : null;
  }

  function colonyVerdict(order) {
    const read = order.pull_request ? colony.reviews.get(order.repository + '#' + order.pull_request) : undefined;
    return read && performance.now() - read.at < COLONY_VERDICT_TTL_MS ? read.state : undefined;
  }

  function colonyStateKey(order, execution) {
    if (execution === 'stale' || execution === 'unknown') return execution;
    if (order.pull_request) return colonyVerdict(order) || 'unverified';
    return execution === 'running' ? 'working' : execution;
  }

  // One node per order: it keeps its identity while it moves, so a move can be animated.
  function colonyOrderNode(order, execution) {
    let card = colony.cards.get(order.order_id);
    if (!card) {
      card = element('article', undefined, 'colony-order');
      card.dataset.order = order.order_id;
      const link = element('a');
      const load = element('span', undefined, 'colony-load');
      load.append(element('i'));
      card.append(element('b', undefined, 'colony-q-index'), link, element('p'), load, element('strong'), element('small'), element('span', undefined, 'colony-sr'), element('span', undefined, 'colony-provider'));
      colony.cards.set(order.order_id, card);
    }
    const [, link, title, load, holder, word, full, provider] = card.children;
    const lane = colony.workload?.lane_providers?.[order.order_id];
    colonyText(provider, lane?.provider || '');
    provider.title = lane?.model ? 'Model ' + lane.model : '';
    card.dataset.execution = execution;
    card.dataset.k = colonyStateKey(order, execution);
    const href = colonyOrderHref(order);
    colonyText(link, colonyOrderRef(order));
    if (href) { link.href = href; link.rel = 'noopener noreferrer'; } else link.removeAttribute('href');
    colonyText(title, colonyOrderTitle(order));
    colonyText(holder, order.assignee || 'Unassigned');
    colonyText(word, card.dataset.k === 'unverified' ? 'review unknown' : COLONY_VERDICT_WORD[card.dataset.k] || card.dataset.k);
    load.hidden = execution !== 'running';
    const detail = [COLONY_EXECUTION_LABEL[execution] || execution, order.repository || 'Repository withheld',
      order.updated_at ? formatTime(order.updated_at) : 'Update time unknown'].join(' · ');
    colonyText(full, detail);
    card.title = [colonyOrderTitle(order), detail].join(' · ');
    return card;
  }

  function colonyPlace(parent, node, index) {
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] || null);
  }

  function colonyMore(parent, hidden, seenKey) {
    let more = parent.querySelector(':scope > .colony-more');
    if (hidden > 0) {
      if (!more) { more = element('p', undefined, 'colony-more'); more.dataset.key = seenKey; }
      colonyText(more, '+' + hidden + ' more');
      parent.append(more);
    } else more?.remove();
  }

  function colonyEmpty(parent, show, message) {
    let note = parent.querySelector(':scope > .colony-empty');
    if (!show) { note?.remove(); return; }
    if (!note) { note = element('p', undefined, 'meta colony-empty'); parent.append(note); }
    colonyText(note, message);
  }

  function colonyReviewer(key, name) {
    let card = colony.reviewerCards.get(key);
    if (!card) {
      card = element('div', undefined, 'colony-reviewer');
      card.append(element('span', name.slice(0, 2), 'colony-avatar'), element('strong', name),
        element('small'), element('div', undefined, 'colony-review-orders'));
      colony.reviewerCards.set(key, card);
    }
    return card;
  }

  function colonyRects() {
    return new Map([...colony.reviewerCards.values(), ...colony.cards.values()].map(node => [node, node.getBoundingClientRect()]));
  }

  // Motion only follows a real change: nothing moves on the first load.
  function colonyFlip(before) {
    if (!colony.rendered || state.view !== 'floor' || $('[data-view="floor"]').dataset.motion === 'off') return;
    const moves = new Map();
    for (const [node, from] of before) {
      if (!node.isConnected || !node.animate || !from.width) continue;
      const to = node.getBoundingClientRect();
      if (to.width && (from.left !== to.left || from.top !== to.top)) moves.set(node, { x: from.left - to.left, y: from.top - to.top });
    }
    for (const [node, move] of moves) {
      // A chip inside a moving avatar already travels with it: animate only the difference.
      let parent = node.parentElement;
      while (parent && !moves.has(parent)) parent = parent.parentElement;
      const carried = parent ? moves.get(parent) : { x: 0, y: 0 };
      node.animate([{ transform: 'translate(' + (move.x - carried.x) + 'px,' + (move.y - carried.y) + 'px)' }, { transform: 'none' }],
        { duration: 1100, easing: 'cubic-bezier(.4,0,.2,1)' });
    }
  }

  // The owner asked for a moving floor, so motion does not follow the system setting by default.
  function colonyMotion(on) {
    const button = $('#colony-motion');
    $('[data-view="floor"]').dataset.motion = on ? 'on' : 'off';
    button.setAttribute('aria-pressed', String(on));
    button.textContent = 'Motion: ' + (on ? 'on' : 'off');
  }
  function colonyMotionSetup() {
    let stored = null;
    try { stored = window.localStorage.getItem('colony-motion'); } catch { /* storage may be blocked */ }
    colonyMotion(stored !== 'off');
    $('#colony-motion').addEventListener('click', () => {
      const on = $('[data-view="floor"]').dataset.motion === 'off';
      colonyMotion(on);
      try { window.localStorage.setItem('colony-motion', on ? 'on' : 'off'); } catch { /* storage may be blocked */ }
    });
  }
  colonyMotionSetup();

  // Two layouts of the floor: compact (the default) and full. The choice stays on this device.
  function colonyViewSetup() {
    const button = $('#colony-view');
    const show = view => {
      document.body.classList.toggle('compact', view === 'compact');
      button.textContent = 'View: ' + view;
    };
    let view = 'compact';
    try { if (window.localStorage.getItem('colony-view') === 'full') view = 'full'; } catch { /* storage may be blocked */ }
    show(view);
    button.addEventListener('click', () => {
      view = view === 'compact' ? 'full' : 'compact';
      show(view);
      try { window.localStorage.setItem('colony-view', view); } catch { /* storage may be blocked */ }
    });
  }
  colonyViewSetup();

  function renderColonyWork() {
    const page = colony.workload;
    const orders = colonyOrders();
    const before = colonyRects();
    const seenOrders = new Set(), seenReviewers = new Set();
    const queued = item => item.order.state === 'open' || item.order.state === 'waiting';
    const work = orders.filter(item => item.order.kind !== 'review');
    const reviews = orders.filter(item => item.order.kind === 'review');

    // Work queue, numbered in source order.
    const queueList = $('#colony-queue');
    const queuedWork = work.filter(queued);
    queuedWork.forEach(({ order, execution }, i) => {
      const card = colonyOrderNode(order, execution);
      card.hidden = i >= COLONY_QUEUE_SHOWN;
      colonyText(card.children[0], String(i + 1));
      colonyPlace(queueList, card, i);
      seenOrders.add(order.order_id);
    });
    colonyMore(queueList, queuedWork.length - COLONY_QUEUE_SHOWN, 'queue');
    colonyText($('#colony-work-queue-count'), page ? queuedWork.length + ' queued' : 'Queue unknown');
    colonyEmpty(queueList, !queuedWork.length, page ? 'Nothing queued' : 'Work-order source unavailable');

    // One square per work order a worker holds; free lanes stay visible.
    const grid = $('#colony-workers');
    const held = work.filter(item => !queued(item));
    held.forEach(({ order, execution }, i) => {
      const card = colonyOrderNode(order, execution);
      card.hidden = false;
      colonyPlace(grid, card, i);
      seenOrders.add(order.order_id);
    });
    grid.querySelectorAll(':scope > .colony-slot').forEach(node => node.remove());
    const slots = colony.workload?.lane_slots || COLONY_SLOTS;
    grid.style.setProperty('--colony-slots', Math.min(10, slots));
    for (let i = held.length; i < slots; i++) grid.append(element('div', page ? 'free lane' : 'no data', 'colony-lane colony-slot'));
    colonyEmpty(grid, !page, 'Work-order source unavailable');

    // Queued reviews are a small stack; reviewers are one avatar each, left or right of the line.
    const reviewQueue = $('#colony-review-queue');
    const queuedReviews = reviews.filter(queued);
    queuedReviews.forEach(({ order, execution }, i) => {
      const card = colonyOrderNode(order, execution);
      card.hidden = i >= COLONY_QUEUE_SHOWN;
      colonyPlace(reviewQueue, card, i);
      seenOrders.add(order.order_id);
    });
    colonyMore(reviewQueue, queuedReviews.length - COLONY_QUEUE_SHOWN, 'reviews');
    colonyText($('#colony-review-queue-count'), page ? queuedReviews.length + ' queued' : 'Queue unknown');

    const working = $('#colony-reviewers'), waiting = $('#colony-review-roster');
    const assigned = new Map();
    for (const item of reviews.filter(item => !queued(item))) {
      const name = item.order.assignee || 'Unassigned';
      const list = assigned.get(name) || [];
      list.push(item);
      assigned.set(name, list);
    }
    let right = 0;
    for (const [name, items] of assigned) {
      const key = 'review:agent:' + name;
      const node = colonyReviewer(key, name);
      seenReviewers.add(key);
      node.dataset.activity = items.some(item => item.execution === 'running') ? 'running' : items[0].execution;
      colonyText(node.children[2], '');
      items.forEach(({ order, execution }, i) => {
        const card = colonyOrderNode(order, execution);
        card.hidden = false;
        colonyPlace(node.lastElementChild, card, i);
        seenOrders.add(order.order_id);
      });
      colonyPlace(working, node, right++);
    }
    let left = 0;
    for (const name of page?.reviewer_roster?.agents || []) {
      if (assigned.has(name)) continue;
      const key = 'review:agent:' + name;
      const node = colonyReviewer(key, name);
      seenReviewers.add(key);
      node.dataset.activity = 'waiting';
      colonyText(node.children[2], 'No current claim');
      colonyPlace(waiting, node, left++);
    }
    colonyEmpty(working, !assigned.size, page ? 'Nobody is reviewing' : 'Work-order source unavailable');

    const free = $('#colony-worker-roster');
    const busy = new Set(held.map(item => item.order.assignee));
    let idle = 0;
    for (const name of page?.worker_roster?.agents || []) {
      if (busy.has(name)) continue;
      const key = 'work:agent:' + name;
      const node = colonyReviewer(key, name);
      seenReviewers.add(key);
      node.dataset.activity = 'waiting';
      colonyText(node.children[2], 'No current claim');
      colonyPlace(free, node, idle++);
    }

    for (const [id, card] of colony.cards) if (!seenOrders.has(id)) { card.remove(); colony.cards.delete(id); }
    for (const [key, node] of colony.reviewerCards) if (!seenReviewers.has(key)) { node.remove(); colony.reviewerCards.delete(key); }

    for (const [roster, status, noun] of [
      [page?.worker_roster, $('#colony-worker-roster-status'), 'workers'],
      [page?.reviewer_roster, $('#colony-review-roster-status'), 'reviewers'],
    ]) {
      colonyText(status, roster ? roster.agents.length + ' configured ' + noun : 'Roster unavailable');
      status.title = roster ? 'Roster observed ' + (formatTime(roster.observed_at) || 'at an unknown time') : '';
    }
    const forgeQueued = queuedWork.filter(item => item.order.repository?.toLowerCase().endsWith('/forge')).length;
    colonyText($('#colony-forge-queue'), page ? 'reserved · ' + forgeQueued + ' forge orders queued' : 'reserved · queue unknown');

    const running = orders.filter(row => row.execution === 'running').length;
    const withheld = orders.filter(row => row.order.repository_withheld).length;
    colonyText($('#colony-work-status'), page
      ? orders.length + ' open orders · ' + (page.attempt_evidence?.available === true ? running + (withheld ? '+ verified running (permitted repositories)' : ' verified running') : 'Running count unknown') +
        (withheld ? ' · ' + withheld + ' repository identities withheld' : '') + ' · ' + (formatTime(page.observed_at) || 'Observation time unknown')
      : 'Work-order source unavailable');
    colonyFlip(before);
    if (page) colony.rendered = true;
    renderColonyRepos();
    renderColonyAgents(colony.agents);
  }

  const SVG = 'http://www.w3.org/2000/svg';
  const COLONY_DOTS = 64;
  const COLONY_ORBIT_SECONDS = 40; // keep equal to colony-orbit in styles.css

  function colonyGlobe() {
    const globe = element('div', undefined, 'colony-globe');
    globe.setAttribute('aria-hidden', 'true');
    const tilt = element('div', undefined, 'colony-tilt');
    const spin = element('div', undefined, 'colony-spin');
    for (let i = 0; i < COLONY_DOTS; i++) {
      const latitude = Math.asin(1 - 2 * (i + .5) / COLONY_DOTS) * 180 / Math.PI;
      const dot = element('i');
      dot.style.transform = 'rotateY(' + Math.round((i * 137.508) % 360) + 'deg) rotateX(' + Math.round(latitude) + 'deg) translateZ(52px)';
      spin.append(dot);
    }
    tilt.append(spin);
    globe.append(tilt);
    return globe;
  }

  function colonyRing() {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'colony-ring');
    svg.setAttribute('viewBox', '0 0 300 170');
    svg.setAttribute('aria-hidden', 'true');
    const ring = document.createElementNS(SVG, 'ellipse');
    for (const [name, value] of [['cx', '150'], ['cy', '85'], ['rx', '125'], ['ry', '50']]) ring.setAttribute(name, value);
    svg.append(ring);
    return svg;
  }

  // Satellites are keyed by agent name so a refresh never restarts their orbit.
  function colonyOrbit(holder, agents) {
    const nodes = new Map([...holder.children].map(node => [node.textContent, node]));
    for (const [name, node] of nodes) if (!agents.has(name)) node.remove();
    [...agents].forEach(([name, verdict], index) => {
      let node = nodes.get(name);
      if (!node) { node = element('span', name, 'colony-satellite'); holder.append(node); }
      node.dataset.k = verdict || '';
      const percent = (index / agents.size * 100 + 12) % 100;
      const delay = -(percent / 100 * COLONY_ORBIT_SECONDS).toFixed(1) + 's';
      if (node.style.animationDelay !== delay) {
        node.style.animationDelay = delay;
        node.style.offsetDistance = Math.round(percent) + '%';
      }
    });
  }

  function renderColonyRepos() {
    const list = $('#colony-repositories');
    if (!colony.repositories) { list.replaceChildren(element('p', 'Repository source unavailable', 'meta')); return; }
    const orders = colonyOrders();
    const names = colony.repositories.slice(0, 6);
    for (const [repo, card] of colony.repoCards) if (!names.includes(repo)) { card.remove(); colony.repoCards.delete(repo); }
    for (const [index, repo] of names.entries()) {
      let card = colony.repoCards.get(repo);
      if (!card) {
        card = element('article', undefined, 'colony-repo');
        const box = element('div', undefined, 'colony-orbit');
        box.append(colonyRing(), colonyGlobe(), element('div', undefined, 'colony-satellites'), element('span', 'no agent on it', 'colony-none'));
        const heading = element('h3');
        const link = element('a', colonyShortRepo(repo));
        if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo) && !repo.split('/').some(part => part === '.' || part === '..')) {
          link.href = 'https://github.com/' + repo;
          link.rel = 'noopener noreferrer';
        }
        heading.append(link);
        card.append(box, heading, element('p'), element('small'));
        colony.repoCards.set(repo, card);
      }
      const project = colony.projects.get(repo);
      const running = orders.filter(row => row.order.repository === repo && row.execution === 'running');
      // Idle is a claim: it needs complete evidence. Otherwise the repository reads as unknown.
      const known = colony.workload?.attempt_evidence?.available === true && colony.workload.truncated !== true
        && !orders.some(row => (row.order.repository === repo || row.order.repository_withheld) && (row.execution === 'unknown' || row.execution === 'stale'));
      card.dataset.active = running.length ? 'true' : known ? 'false' : 'unknown';
      const agents = new Map();
      for (const { order } of running) if (order.assignee && !agents.has(order.assignee)) agents.set(order.assignee, colonyVerdict(order));
      colonyOrbit(card.querySelector('.colony-satellites'), agents);
      const none = card.querySelector('.colony-none');
      none.hidden = agents.size > 0;
      colonyText(none, known ? 'no agent on it' : 'agent activity unknown');
      const queuedCount = orders.filter(row => row.order.repository === repo && row.execution === 'queued').length;
      const waitingCount = orders.filter(row => row.order.repository === repo && row.execution === 'waiting').length;
      colonyText(card.children[2], (project ? project.pullRequests.length + (project.partial ? '+' : '') + ' open PR' : 'PR count unknown') +
        ' · ' + (colony.workload ? queuedCount + ' queued' + (waitingCount ? ' · ' + waitingCount + ' waiting' : '') : 'Queue unknown'));
      colonyText(card.children[3], !project ? 'GitHub evidence unavailable' : project.partial ? 'Partial GitHub read' : '');
      card.title = project ? 'GitHub read ' + (formatTime(project.fetchedAt) || 'at an unknown time') : '';
      colonyPlace(list, card, index);
    }
    list.querySelectorAll(':scope > .meta').forEach(node => node.remove());
    if (!names.length) list.append(element('p', 'No repositories configured', 'meta'));
    if (colony.repositories.length > 6) list.append(element('p', (colony.repositories.length - 6) + ' more configured repositories in Track progress', 'meta'));
  }

  async function loadColonyProjects() {
    if (!colony.repositories || !overviewVisible() || state.view !== 'floor' || colony.projectFlight) return;
    if (colony.projectReadAt !== null && performance.now() - colony.projectReadAt < COLONY_REFRESH.github) return;
    colony.projectReadAt = performance.now();
    colony.projectFlight = true;
    try {
      for (const repo of colony.repositories.slice(0, 6)) {
        try {
          const project = await fetchJSON('/api/github/project', { repo }, GITHUB_REQUEST_MS);
          if (project.repo !== repo || !Array.isArray(project.pullRequests) || !Array.isArray(project.issues) || typeof project.partial !== 'boolean') throw new Error('unavailable');
          colony.projects.set(repo, project);
        } catch { colony.projects.delete(repo); }
      }
      renderColonyWork();
      renderColonyQueue(colony.ownerQueue, true);
      // Review verdicts colour the squares. One at a time: the server refuses reads beyond its in-flight limit.
      const wanted = new Map(colonyOrders()
        .filter(({ order }) => order.pull_request && colony.repositories.includes(order.repository))
        .map(({ order }) => [order.repository + '#' + order.pull_request, order]));
      for (const [key, order] of [...wanted].slice(0, COLONY_VERDICT_READS)) {
        try {
          const result = await fetchJSON('/api/github/review-state', { repo: order.repository, number: order.pull_request }, GITHUB_REQUEST_MS);
          if (!COLONY_VERDICT_WORD[result.state]) throw new Error('unavailable');
          colony.reviews.set(key, { state: result.state, at: performance.now() });
        } catch { colony.reviews.delete(key); }
      }
      // A verdict is readable only while its order is listed and its lifetime holds, so every other
      // key is dead weight: prune against the whole `wanted` set, not just the slice that was read (#230).
      const expired = performance.now() - COLONY_VERDICT_TTL_MS;
      for (const [key, read] of colony.reviews) {
        if (!wanted.has(key) || read.at <= expired) colony.reviews.delete(key);
      }
      if (wanted.size) { renderColonyWork(); renderColonyQueue(colony.ownerQueue); }
    } finally { colony.projectFlight = false; }
  }

  function renderColonyAgents(page) {
    colony.agents = page;
    const list = $('#colony-local'), remote = $('#colony-remote');
    const seenAgents = new Set();
    const positions = { local: 0, remote: 0 };
    colonyText($('#colony-agent-status'), page ? (page.complete === true ? 'Agent observations' : 'Agent observations incomplete') : 'Agent source unavailable');
    const roster = page?.cli_agents?.length ? page.cli_agents : null;
    const entries = roster ? roster.map(member => ({
      agent: page.agents.find(record => record.id === member.registration),
      name: member.name, group: member.group, registration: member.registration,
    })) : (page?.agents || []).map(agent => ({ agent, name: agent.name || agent.id, group: 'local' }));
    for (const { agent, name, group, registration } of entries) {
      const key = group + ':' + name + ':' + (agent?.id || '');
      seenAgents.add(key);
      let card = colony.agentCards.get(key);
      if (!card) {
        card = element('article', undefined, 'colony-agent');
        card.append(element('strong'), element('p'), element('small'));
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        colony.agentCards.set(key, card);
      }
      // The board carries no buttons (#268): the card itself opens a small
      // dialog for a quick instruction to the agent's exact registered address.
      const address = registration || agent?.id || name;
      card.dataset.recipient = address;
      card.setAttribute('aria-label', 'Send an instruction to ' + name);
      card.onclick = () => { openAgentChat(address, name); };
      card.onkeydown = (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openAgentChat(address, name);
      };
      const active = agent && colonyOrders().find(row => row.order.order_id === agent.order_id && row.order.assignee === agent.name && row.execution === 'running');
      const presence = agent?.online === true ? 'Online' : agent?.online === false ? 'Offline' : 'Presence unknown';
      card.dataset.presence = agent?.online === true ? 'online' : agent?.online === false ? 'offline' : 'unknown';
      card.dataset.activity = active ? 'running' : 'unknown';
      const seenAt = formatTime(agent?.last_seen);
      // What the agent says about itself is shown as its word, never as verified
      // work: a live heartbeat activity first, else its last written report.
      const beat = agent?.activity;
      const report = registration ? page.reports?.[registration] : null;
      const ref = item => item.repo ? item.repo.split('/')[1] + (item.pr ? ' PR#' + item.pr : item.issue ? ' #' + item.issue : '') : '';
      const title = word => word[0].toUpperCase() + word.slice(1);
      const written = report ? {
        at: report.at, state: report.state, fresh: Date.now() - Date.parse(report.at) <= COLONY_REPORT_TTL_MS,
        line: [report.state ? title(report.state) : 'Reported', report.activity || ref(report)].filter(Boolean).join(' · '),
        full: [ref(report), report.activity].filter(Boolean).join(' · '),
      } : null;
      const live = beat && beat.freshness !== 'unknown' ? {
        at: beat.observed_at, state: beat.state, fresh: beat.freshness === 'fresh',
        line: [title(beat.state), title(beat.code.replace(/_/g, ' ')).replace(/^Pr /, 'PR '), ref(beat)].filter(Boolean).join(' · '),
        full: [beat.code.replace(/_/g, ' '), ref(beat)].filter(Boolean).join(' · '),
      } : null;
      const said = live?.fresh ? live : written?.fresh ? written
        : [live, written].filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
      if (said?.fresh && said.state === 'working' && !active) card.dataset.activity = 'reported-working';
      colonyText(card.children[0], name);
      colonyText(card.children[1], active ? 'Running verified · ' + colonyOrderTitle(active.order)
        : said?.fresh ? said.line : said ? 'No report for ' + ageText(said.at, Date.now(), '') : 'Activity unknown');
      const heard = said ? 'reported ' + ageText(said.at, Date.now())
        : seenAt ? 'seen ' + ageText(agent.last_seen, Date.now()) : '';
      colonyText(card.children[2], presence + (heard ? ' · ' + heard : ''));
      card.title = [name, agent?.harness || 'Harness unknown', presence, 'Last seen ' + (seenAt || 'unknown'), said?.full].filter(Boolean).join(' · ');
      const target = group === 'remote' ? remote : list;
      colonyPlace(target, card, positions[group]++);
    }
    for (const [key, card] of colony.agentCards) if (!seenAgents.has(key)) { card.remove(); colony.agentCards.delete(key); }
    for (const target of [list, remote]) target.querySelectorAll(':scope > .meta').forEach(node => node.remove());
    if (!list.children.length) list.append(element('p', page?.complete === true ? 'No agents reported' : 'Agent activity unknown', 'meta'));
    if (!remote.children.length) remote.append(element('p', 'Remote host evidence unavailable', 'meta'));
  }

  // The rail shows a few items; the rest stay one click away.
  function colonyCapped(list, rows, shown, tag, className) {
    const top = element(tag, undefined, className);
    top.append(...rows.slice(0, shown));
    list.append(top);
    if (rows.length <= shown) return;
    const more = element('details', undefined, 'colony-rest');
    const rest = element(tag, undefined, className);
    rest.append(...rows.slice(shown));
    more.append(element('summary', '+' + (rows.length - shown) + ' more'), rest);
    more.open = list.dataset.open === 'true';
    more.addEventListener('toggle', () => { list.dataset.open = String(more.open); });
    list.append(more);
  }

  function colonyVerdictRows() {
    const wording = { changes: 'changes requested', ready: 'ready to merge' };
    const rows = new Map();
    for (const { order } of colonyOrders()) {
      const verdict = colonyVerdict(order);
      if (!wording[verdict] || !order.repository) continue;
      const row = element('li', undefined, 'queue-item');
      row.dataset.k = verdict;
      const href = colonyOrderHref(order);
      row.append(element('p', colonyShortRepo(order.repository) + ' #' + order.pull_request + ' · ' + wording[verdict]),
        element('p', colonyOrderTitle(order)));
      if (href) { const link = element('a', 'Pull request'); link.href = href; link.rel = 'noopener noreferrer'; row.append(link); }
      rows.set(order.repository + '#' + order.pull_request, row);
    }
    return [...rows.values()];
  }

  function renderColonyQueue(page, approvalsOnly = false) {
    colony.ownerQueue = page;
    for (const [id, categoryId] of [['colony-approve', 'pending-approvals'], ['colony-focus', 'blocked-work']]) {
      if (approvalsOnly && categoryId !== 'pending-approvals') continue;
      const list = document.getElementById(id);
      const category = page?.categories.find(item => item.id === categoryId);
      list.replaceChildren(element('p', category ? categoryState(category) : (categoryId === 'pending-approvals' ? 'Approval source unavailable' : 'Owner queue unavailable'), 'meta'));
      if (categoryId === 'pending-approvals') {
        const projects = [...colony.projects.values()];
        const requests = projects.flatMap(project => project.issues.filter(issue => issue.intentApprovalRequested === true).map(issue => ({ project, issue })));
        colonyText($('#colony-approve-count'), requests.length ? ' · ' + requests.length : '');
        // An open panel stays as the owner left it while the page refreshes underneath.
        const busy = colony.approveAll?.node.querySelector('.colony-approve-rows');
        if (colony.approveEnabled && requests.length && !busy) {
          const rows = requests.filter(({ issue }) => typeof issue.updatedAt === 'string')
            .map(({ project, issue }) => ({ repo: project.repo, number: issue.number, title: issue.title, updatedAt: issue.updatedAt }));
          colony.approveAll = rows.length ? { node: window.GhubApproveAll.panel(rows, {
            onDone: () => { colony.projectReadAt = null; void loadColonyProjects(); },
            onClose: () => { colony.approveAll = null; renderColonyQueue(colony.ownerQueue, true); },
          }) } : null;
        } else if (!busy) colony.approveAll = null;
        if (requests.length) {
          list.replaceChildren();
          const cards = requests.map(({ project, issue }) => {
            const card = element('li', undefined, 'colony-approval');
            const href = safeQueueHref('https://github.com/' + project.repo + '/issues/' + issue.number);
            const link = element('a', 'Open to approve');
            if (href) link.href = href;
            link.rel = 'noopener noreferrer';
            const head = element('small', colonyShortRepo(project.repo) + ' #' + issue.number);
            const since = ageText(issue.createdAt, Date.now(), '');
            if (since !== 'age unknown') head.append(element('b', 'open ' + since));
            card.append(head, element('p', issue.title), link);
            return card;
          });
          colonyCapped(list, cards, 3, 'ul', 'colony-approvals');
        }
        if (colony.approveAll) list.prepend(colony.approveAll.node);
        const complete = colony.repositories && projects.length === colony.repositories.length && projects.every(project => !project.partial && project.issues.every(issue => typeof issue.intentApprovalRequested === 'boolean'));
        if (projects.length) list.append(element('p', complete ? 'Configured repository scan complete' : 'Partial repository scan · other approvals may exist', 'meta'));
      }
      if (categoryId !== 'blocked-work') {
        if (category?.items.length) colonyCapped(list, category.items.map(item => queueItem(item)), 5, 'ul', 'queue');
        continue;
      }
      // Fresh verdicts and fresh blocks come first; old records stay folded.
      const items = category?.items || [];
      const rows = [...colonyVerdictRows(), ...items.filter(item => item.stale !== true).map(item => queueItem(item))];
      const older = items.filter(item => item.stale === true).map(item => queueItem(item));
      if (rows.length || older.length) colonyCapped(list, [...rows, ...older], Math.min(rows.length, 5), 'ul', 'queue');
    }
  }

  function renderWorkload(page) {
    const groups = $('#workload-groups'), status = $('#workload-status');
    groups.replaceChildren();
    const working = [], reviews = [], finished = [];
    for (const order of page.orders) {
      if (typeof order.open !== 'boolean') throw new Error('Missing order status');
      if (!order.open) finished.push(order);
      else if (order.kind === 'review') reviews.push(order);
      else working.push(order);
    }
    const nowMs = Date.parse(page.observed_at) || Date.now();
    const evidence = page.attempt_evidence;
    const attempts = new Map(evidence?.available === true && Array.isArray(evidence.rows)
      ? evidence.rows.map(row => [row.order_id, row]) : []);
    function executionLabel(order) {
      const execution = colonyExecution(order, attempts.get(order.order_id));
      if (execution === 'running') return 'running verified';
      return execution === 'unknown' ? 'execution unknown' : execution;
    }
    function lane(id, title, orders, history = false) {
      const section = element(history ? 'details' : 'section');
      section.id = id;
      const laneCount = evidence?.available === true ? orders.filter(order => order.open === true && executionLabel(order) === 'running verified').length : null;
      const scope = orders.some(order => order.repository_withheld) ? ' (permitted repositories; other execution unknown)' : '';
      const executionCount = laneCount !== null ? `${laneCount} running${scope}` : 'running unknown';
      section.append(element(history ? 'summary' : 'h3', `${title} (${orders.length})${history ? '' : ` · ${executionCount}`}`));
      if (!orders.length) section.append(element('p', 'No open orders', 'meta'));
      const list = element('div', undefined, 'overview-work-list');
      const overflow = element('div', undefined, 'overview-work-list');
      const visible = history ? orders.length : 4;
      for (const order of orders) {
        const row = element('div', undefined, 'overview-work-item');
        const where = order.repository_withheld ? 'Repository withheld' : order.repository;
        const target = order.issue !== null ? ` #${order.issue}` : '';
        row.append(element('span', `${order.state} · ${order.kind || 'order'} · ${where}${target} · ${order.order_id}`));
        const bits = [];
        bits.push(order.assignee || 'no assignee');
        if (!history) bits.push(executionLabel(order));
        if (order.review_round !== null) bits.push(`review round ${order.review_round}`);
        if (order.pull_request === null) bits.push('no pull request');
        else bits.push(`pull request #${order.pull_request}`);
        bits.push(order.updated_at ? `updated ${ageText(order.updated_at, nowMs)}` : 'update time unknown');
        const small = element('small', bits.join(' · '));
        row.append(small);
        if (order.pull_request_url) {
          const a = element('a', 'Pull request'); a.href = order.pull_request_url; a.rel = 'noopener noreferrer'; row.append(' ', a);
        }
        (list.childElementCount < visible ? list : overflow).append(row);
      }
      section.append(list);
      if (overflow.childElementCount) {
        const more = element('details');
        more.append(element('summary', `Show ${overflow.childElementCount} more orders`), overflow);
        section.append(more);
      }
      groups.append(section);
    }
    lane('working-orders', 'Working lane', working);
    lane('review-orders', 'Review lane', reviews);
    if (finished.length) lane('finished-orders', 'Finished orders shown', finished, true);
    colony.workload = page; renderColonyWork();
    status.textContent = 'Work orders read ' + (formatTime(page.observed_at) || 'at an unknown time') +
      '; open work first.' + (page.truncated ? ' Incomplete: some finished work is not shown. All open work is listed.' : '');
  }
  async function loadWorkload() {
    if (workload.request) return;
    const request = {}; workload.request = request;
    const status = $('#workload-status');
    try {
      const page = await fetchJSON('/api/work-orders', {}, 10_000);
      if (page.source !== 'available' || !Array.isArray(page.orders) || typeof page.truncated !== 'boolean') throw new Error('unavailable');
      renderWorkload(page);
    } catch {
      $('#workload-groups').replaceChildren();
      colony.workload = null; renderColonyWork();
      status.textContent = 'The work-order source is unavailable. This is not an empty list.';
    } finally { workload.request = null; }
  }
  function restoreMilestones() {
    const content = $('#overview-milestones'); content.replaceChildren();
    const cached = overview.cached.get(overview.repo);
    if (!cached) {
      overviewMilestoneStatus.textContent = overview.flights.has(overview.repo) ? 'Loading milestones…' : 'Milestones have not been loaded.';
      return;
    }
    overviewMilestoneStatus.textContent = cached.status;
    if (!cached.data) return;
    if (!cached.data.milestones.length) content.append(element('p', 'No milestones in this result.', 'meta'));
    for (const milestone of cached.data.milestones) {
      const row = element('article', undefined, 'milestone-row');
      const label = element('div', undefined, 'milestone-label');
      label.append(element('h3', milestone.title), element('small', milestone.state));
      row.append(label);
      const total = milestone.open + milestone.closed;
      if (total) {
        const percent = Math.round(100 * milestone.closed / total);
        const progress = element('progress'); progress.max = total; progress.value = milestone.closed;
        progress.setAttribute('aria-label', `${milestone.title}: ${percent}% complete`);
        row.append(progress, element('p', `${percent}% · ${milestone.closed} closed / ${total} items`, 'meta'));
      } else row.append(element('p', 'No items', 'meta'));
      content.append(row);
    }
  }
  function scheduleMilestones(repo, last) {
    if (!overviewVisible() || overview.repo !== repo) return;
    if (overview.milestoneTimer !== null) clearTimeout(overview.milestoneTimer);
    overview.milestoneTimer = setTimeout(() => {
      overview.milestoneTimer = null;
      if (overviewVisible() && overview.repo === repo) void loadMilestones();
    }, Math.max(0, AUTO_REFRESH_MS - (performance.now() - last)));
  }
  async function loadMilestones(manual = false) {
    const repo = overview.repo;
    if (!overviewVisible() || !repo || overview.flights.has(repo)) return;
    const last = overview.attempts.get(repo);
    const interval = manual ? MANUAL_REFRESH_MS : AUTO_REFRESH_MS;
    if (last !== undefined && performance.now() - last < interval) {
      if (manual) overviewMilestoneStatus.textContent = (overview.cached.get(repo)?.status || 'Milestones are unavailable.') +
        ' · Refresh waits ' + Math.ceil((interval - (performance.now() - last)) / 1000) + ' seconds.';
      scheduleMilestones(repo, last); return;
    }
    const request = {}; overview.flights.set(repo, request);
    overview.attempts.set(repo, performance.now());
    overviewMilestoneStatus.textContent = overview.cached.get(repo)?.data ? 'Refreshing milestones · showing stale data.' : 'Loading milestones…';
    try {
      const data = await fetchJSON('/api/github/milestones', { repo }, GITHUB_REQUEST_MS);
      if (overview.flights.get(repo) !== request) return;
      if (data.repo !== repo || typeof data.partial !== 'boolean' || !Array.isArray(data.milestones) ||
          data.milestones.some(item => !item || typeof item.title !== 'string' || !['open', 'closed'].includes(item.state) ||
            !Number.isSafeInteger(item.open) || item.open < 0 || !Number.isSafeInteger(item.closed) || item.closed < 0 ||
            !Number.isSafeInteger(item.open + item.closed))) throw new Error('unavailable');
      const status = (data.partial ? 'Incomplete milestones' : 'Updated') + ' · ' + (formatTime(data.fetchedAt) || 'time unavailable');
      overview.cached.set(repo, { data, status });
      if (overviewVisible() && overview.repo === repo) restoreMilestones();
    } catch (error) {
      if (overview.flights.get(repo) !== request) return;
      const data = overview.cached.get(repo)?.data || null;
      overview.cached.set(repo, { data, status: githubFailureMessage('Milestones', error, Boolean(data)) });
      if (overviewVisible() && overview.repo === repo) restoreMilestones();
    } finally {
      if (overview.flights.get(repo) === request) {
        overview.flights.delete(repo);
        scheduleMilestones(repo, overview.attempts.get(repo));
      }
    }
  }
  async function loadOverviewRepos() {
    if (!overviewVisible() || overview.repoRequest || overview.reposLoaded) return;
    const request = { epoch: overview.epoch }; overview.repoRequest = request;
    try {
      const scope = await fetchJSON('/api/github/repos', {}, 10_000);
      if (overview.repoRequest !== request || !overviewVisible()) return;
      if (!Array.isArray(scope.repositories) || scope.repositories.some(repo => typeof repo !== 'string')) throw new Error('unavailable');
      overviewRepo.replaceChildren();
      for (const repo of scope.repositories) {
        const option = element('option', repo); option.value = repo; overviewRepo.append(option);
      }
      overview.reposLoaded = true;
      for (const [field, selector] of [['lanes', '[data-lane-source]'], ['approvals', '[data-approval-source]']]) {
        document.querySelectorAll(selector).forEach(node => { node.hidden = scope.integrations?.[field] === false; });
      }
      colony.approveEnabled = scope.integrations?.approve === true;
      colony.repositories = scope.repositories; renderColonyRepos(); void loadColonyProjects();
      const milestoneRefresh = $('#overview-milestone-refresh');
      if (!scope.repositories.length) {
        overviewRepo.append(element('option', 'No repositories configured'));
        overviewRepo.disabled = true; milestoneRefresh.disabled = true;
        overviewMilestoneStatus.textContent = 'No repositories configured.'; return;
      }
      overviewRepo.disabled = false; milestoneRefresh.disabled = false; overview.repo = overviewRepo.value;
      void loadMilestones();
    } catch {
      if (overview.repoRequest === request && overviewVisible()) {
        colony.repositories = null; renderColonyRepos();
        overviewRepo.replaceChildren(element('option', 'Repositories unavailable'));
        overviewRepo.disabled = true; $('#overview-milestone-refresh').disabled = false;
        overviewMilestoneStatus.textContent = 'Repositories are unavailable.';
      }
    } finally { if (overview.repoRequest === request) overview.repoRequest = null; }
  }
  function stopColonyRefresh() {
    for (const timer of colony.timers) window.clearInterval(timer);
    colony.timers = [];
  }
  function startColonyRefresh() {
    if (colony.timers.length) return;
    colony.timers = [
      window.setInterval(() => { if (overviewVisible()) void loadWorkload(); }, COLONY_REFRESH.work),
      window.setInterval(() => { if (overviewVisible()) void loadAgents(); }, COLONY_REFRESH.agents),
      window.setInterval(() => { void loadColonyProjects(); }, COLONY_REFRESH.github),
    ];
  }
  function startOverview() {
    if (!overviewVisible()) return;
    restoreWorkOverview();
    startColonyRefresh();
    void loadColonyProjects();
    void loadOverviewWork();
    void loadWorkload();
    if (!overview.reposLoaded) void loadOverviewRepos();
    else if (overview.repo) { restoreMilestones(); void loadMilestones(); }
  }
  overviewRepo.addEventListener('change', () => {
    overview.repo = overviewRepo.value;
    if (overview.milestoneTimer !== null) clearTimeout(overview.milestoneTimer);
    overview.milestoneTimer = null;
    restoreMilestones(); void loadMilestones();
  });
  $('#overview-milestone-refresh').addEventListener('click', () => {
    if (!overview.reposLoaded) void loadOverviewRepos(); else void loadMilestones(true);
  });
  window.addEventListener('pagehide', () => { overview.active = false; stopOverview(); clearRefreshTimer(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !overview.active) { overview.active = true; startOverview(); }
  });
  // Saved workspace layout (#182). Off unless the server answers its route; leaving the view drops its read.
  const workspaceLayout = window.GhubWorkspaceLayout && $('#workspace-layout-panels')
    ? window.GhubWorkspaceLayout.create({
      panels: $('#workspace-layout-panels'), status: $('#workspace-layout-status'), error: $('#workspace-layout-error'),
      proposal: $('#workspace-layout-proposal'), preview: $('#workspace-layout-preview'),
    }, { navigate: view => showView(view) })
    : null;
  function showView(view) {
    clearRefreshTimer();
    if (state.view === 'layout' && view !== 'layout' && workspaceLayout) workspaceLayout.dispose();
    if (['floor', 'track'].includes(state.view) && !['floor', 'track'].includes(view)) stopOverview();
    state.view = view;
    document.querySelectorAll('[data-view]').forEach(node => { node.hidden = node.dataset.view !== view; });
    document.querySelectorAll('[data-go]').forEach(node => {
      const active = node.dataset.go === view || (view === 'review' && node.dataset.go === 'project');
      if (active) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current');
    });
    if (['floor', 'track'].includes(view)) startOverview();
    else if (view === 'mail') void loadMailView();
    else if (view === 'escalations') void loadEscalations();
    else if (view === 'project') {
      if (!state.reposLoaded && !state.reposLoading) loadRepositories();
      else if (state.reposLoaded) loadProject();
    } else if (view === 'review') loadReview();
    else if (view === 'layout' && workspaceLayout) void workspaceLayout.load();
  }
  document.querySelectorAll('[data-go]').forEach(button => {
    button.addEventListener('click', () => showView(button.dataset.go));
  });

  function renderObservations() {
    const seen = new Map();
    for (const event of state.events) {
      if (typeof event.agent === 'string' && !seen.has(event.agent)) seen.set(event.agent, event);
    }
    for (const name of state.focused) if (!seen.has(name)) state.focused.delete(name);
    const roster = $('#rosterList');
    roster.replaceChildren();
    if (!seen.size) roster.append(element('p', 'No agents observed in the loaded events.', 'meta'));
    for (const [name, event] of seen) {
      const button = element('button', undefined, 'roster-agent');
      button.type = 'button';
      button.setAttribute('aria-pressed', state.focused.has(name) ? 'true' : 'false');
      button.append(element('span', name, 'roster-name'), element('small', event.type || 'Observed'));
      button.disabled = !state.focused.has(name) && state.focused.size >= 2;
      button.addEventListener('click', () => {
        if (state.focused.has(name)) state.focused.delete(name); else if (state.focused.size < 2) state.focused.add(name);
        renderObservations();
      });
      roster.append(button);
    }
    const focus = $('#focusDetails');
    focus.replaceChildren();
    for (const name of state.focused) {
      const event = seen.get(name);
      const card = element('article', undefined, 'focus-card');
      card.append(element('h3', name), element('p', event.type || 'Observed'), element('small', formatTime(event.ts)));
      focus.append(card);
    }
    if (!state.focused.size) focus.append(element('p', 'No agents selected.', 'meta'));
    $('#statusEventsCount').textContent = String(state.events.length);
    $('#statusAgentsCount').textContent = String(seen.size);
    $('#statusWorksCount').textContent = String(state.works.length);
  }
  async function loadEvents(cursor) {
    eventsMore.disabled = true;
    try {
      const page = await fetchJSON('/api/events', { cursor });
      if (page.source !== 'available' || !Array.isArray(page.events)) throw new Error('unavailable');
      for (const event of page.events) {
        const row = element('tr');
        row.append(cell(formatTime(event.ts)), cell(event.type), cell(event.agent), cell(event.project));
        eventsBody.append(row); state.events.push(event);
      }
      // A page says what it withheld. "Events shown newest first." over a range
      // the reader dropped records from would present a partial answer as the
      // whole one, so the count and the causes are named in the panel.
      //
      // The panel keeps the rows of every page it loaded, so the loss it names
      // covers the same range as the rows on screen: the count and the causes
      // are accumulated across pages and start again with the first page. A
      // later page that dropped nothing must not certify the pages still shown
      // above it as complete.
      if (!cursor) { state.eventsWithheld = 0; state.eventLossReasons.clear(); }
      state.eventsWithheld += Number(page.dropped) || 0;
      if (Array.isArray(page.incomplete_reasons)) {
        for (const reason of page.incomplete_reasons) state.eventLossReasons.add(reason);
      }
      eventsStatus.textContent = state.eventsWithheld > 0
        ? `Events shown newest first. ${state.eventsWithheld} record${state.eventsWithheld === 1 ? '' : 's'} withheld (${[...state.eventLossReasons].join(', ')}).`
        : 'Events shown newest first.';
      eventsMore.hidden = !page.next;
      eventsMore.dataset.cursor = page.next || '';
      renderObservations();
    } catch {
      eventsStatus.textContent = 'Events are unavailable.';
      eventsMore.hidden = true;
    } finally { eventsMore.disabled = false; }
  }
  // The session list is an authenticated read. The browser never holds the
  // bearer token: without an authenticated host the route answers 401/503 and
  // the panel says so, instead of showing an empty or trusted list.
  let sessionsRequest = null;
  // Request identity like the queue: the refresh interval may start a new read
  // while one is open, and a late response must not replace a newer one.
  let agentsRequest = null;
  async function loadAgents() {
    const body = $('#agents-body'), status = $('#agents-status');
    if (!body || !status) return;
    if (agentsRequest) agentsRequest.controller.abort();
    const request = { controller: new AbortController() };
    agentsRequest = request;
    try {
      const response = await fetch(new URL('/api/agents', window.location.origin), {
        headers: { accept: 'application/json' }, signal: request.controller.signal,
      });
      if (agentsRequest !== request) return;
      if (!response.ok) throw new Error('agents unavailable');
      const page = await response.json();
      if (agentsRequest !== request) return;
      if (!page || !Array.isArray(page.agents)) throw new Error('invalid agents response');
      renderColonyAgents(page);
      body.replaceChildren();
      for (const agent of page.agents) {
        const row = element('tr');
        if (agent.order_id != null && /^[A-Za-z0-9_.-]{1,120}$/.test(String(agent.order_id))) row.id = `order-${agent.order_id}`;
        const older = Array.isArray(agent.history) ? agent.history.length : 0;
        row.append(
          cell(String(agent.name ?? agent.id) + (older ? ` (+${older} older offline)` : '')),
          cell(agent.harness == null ? '—' : String(agent.harness)),
          cell(String(agent.state)),
          orderLink(agent.order_id),
          cell(agent.working_directory == null ? '—' : String(agent.working_directory)),
          cell(formatTime(agent.last_seen) || 'unknown'),
          cell(Array.isArray(agent.sources) ? agent.sources.join(', ') : 'unknown'),
        );
        body.append(row);
      }
      // A source can be unavailable and the list capped at once: list the
      // unavailable sources, then every reason none of them covers
      // (source-unavailable:<source> is already covered by its entry).
      const down = Array.isArray(page.unavailable) ? page.unavailable : [];
      const covered = new Set(down.map((u) => `source-unavailable:${u.source}`));
      const extra = Array.isArray(page.incomplete_reasons)
        ? page.incomplete_reasons.filter((reason) => typeof reason === 'string' && !covered.has(reason))
        : [];
      status.textContent = page.complete === true
        ? (page.agents.length ? 'Agents observed.' : 'No agents reported.')
        : 'Agent list is incomplete: ' + (down.length || extra.length
          ? [...down.map((u) => `${u.source} (${u.reason})`), ...extra].join('; ')
          : 'unknown reason') + '.';
    } catch {
      if (agentsRequest !== request) return;
      body.replaceChildren();
      renderColonyAgents(null);
      status.textContent = 'Agents are unavailable. This is not an empty agent list.';
    } finally {
      if (agentsRequest === request) agentsRequest = null;
    }
  }

  let escalationsRequest = null;
  function formatEscalationDetail(value) {
    if (value == null) return null;
    if (typeof value === 'string') return value.trim() || null;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) {
      const parts = value.map(formatEscalationDetail).filter(Boolean);
      return parts.length ? parts.join(', ') : null;
    }
    if (typeof value === 'object') {
      const parts = [];
      for (const [k, v] of Object.entries(value)) {
        const rendered = formatEscalationDetail(v);
        if (rendered !== null) parts.push(`${k}: ${rendered}`);
      }
      return parts.length ? parts.join(' · ') : null;
    }
    return String(value);
  }
  function escalationOutcomeLabel(item) {
    if (item.outcome === 'resolved') return 'Resolved';
    if (item.outcome === 'owner-pending') return 'Owner-pending';
    const raw = formatEscalationDetail(item.outcome_raw);
    return raw ? `Unknown (${raw})` : 'Unknown outcome';
  }
  function renderEscalations(page) {
    const status = $('#escalations-status');
    const resolvedEl = $('#escalations-resolved-count');
    const pendingEl = $('#escalations-pending-count');
    const unclassifiedEl = $('#escalations-unclassified-count');
    const observedEl = $('#escalations-observed-at');
    const list = $('#escalations-list');
    if (!status || !list) return;

    const complete = page.available === true && page.complete === true;
    if (resolvedEl) resolvedEl.textContent = complete && typeof page.resolved === 'number' ? String(page.resolved) : 'Unknown';
    if (pendingEl) pendingEl.textContent = complete && typeof page.ownerPending === 'number' ? String(page.ownerPending) : 'Unknown';
    if (unclassifiedEl) unclassifiedEl.textContent = complete && typeof page.unclassified === 'number' ? String(page.unclassified) : 'Unknown';
    if (observedEl) observedEl.textContent = formatTime(page.observed_at) || '—';

    list.replaceChildren();
    const down = Array.isArray(page.unavailable) ? page.unavailable : [];
    const covered = new Set(down.map((u) => `source-unavailable:${u.source}`));
    const extra = Array.isArray(page.incomplete_reasons)
      ? page.incomplete_reasons.filter((reason) => typeof reason === 'string' && !covered.has(reason))
      : [];
    const reasonText = [...down.map((u) => `${u.source} (${u.reason})`), ...extra].join('; ');

    if (page.available !== true) {
      status.textContent = 'Escalations are unavailable. This is not an empty list.' + (reasonText ? ` (${reasonText})` : '');
      return;
    }

    const items = Array.isArray(page.items) ? page.items : [];
    if (complete) {
      status.textContent = items.length ? 'Recorded escalation panel decisions.' : 'No escalations recorded.';
    } else {
      status.textContent = 'Escalation totals are unknown (incomplete evidence' + (reasonText ? `: ${reasonText}` : '') + '). Valid recorded rows are shown below.';
    }

    if (!items.length) {
      if (complete) list.append(element('p', 'No escalation items recorded in the configured sources.', 'meta'));
      return;
    }

    for (const item of items) {
      const card = element('article', undefined, 'escalations-item');
      const head = element('div', undefined, 'escalations-item-head');
      const badge = element('span', escalationOutcomeLabel(item), 'escalations-outcome-badge');
      badge.dataset.outcome = item.outcome === 'resolved' || item.outcome === 'owner-pending' ? item.outcome : 'unknown';
      const titleParts = [];
      if (item.id) titleParts.push(`#${item.id}`);
      const si = item.source_item;
      if (si && typeof si === 'object') {
        if (si.repository) titleParts.push(si.repository);
        if (si.issue != null) titleParts.push(`issue #${si.issue}`);
        if (si.pull_request != null) titleParts.push(`PR #${si.pull_request}`);
        if (si.title) titleParts.push(si.title);
        else if (si.label) titleParts.push(si.label);
        else if (si.ref) titleParts.push(si.ref);
      }
      head.append(element('strong', titleParts.length ? titleParts.join(' · ') : 'Escalation', 'escalations-item-title'), badge);
      card.append(head);

      const metaBits = [];
      if (item.source) metaBits.push(`source: ${item.source}`);
      const when = formatTime(item.updated_at || item.created_at || item.observed_at);
      if (when) metaBits.push(when);
      if (metaBits.length) card.append(element('p', metaBits.join(' · '), 'row-meta escalations-item-meta'));

      if (si && typeof si === 'object' && si.url) {
        const href = safeQueueHref(si.url);
        if (href) {
          const linkRow = element('p', undefined, 'escalations-detail');
          const a = element('a', 'Source item link');
          a.href = href;
          a.rel = 'noopener noreferrer';
          linkRow.append(a);
          card.append(linkRow);
        }
      }
      if (item.outcome_summary) {
        card.append(element('p', `Outcome: ${item.outcome_summary}`, 'escalations-detail'));
      }
      const panelText = formatEscalationDetail(item.panel);
      if (panelText) card.append(element('p', `Panel: ${panelText}`, 'escalations-detail'));
      const contextText = formatEscalationDetail(item.context);
      if (contextText) card.append(element('p', `Context: ${contextText}`, 'escalations-detail'));

      list.append(card);
    }
  }
  async function loadEscalations() {
    const status = $('#escalations-status'), list = $('#escalations-list');
    if (!status || !list) return;
    if (escalationsRequest) escalationsRequest.controller.abort();
    const request = { controller: new AbortController() };
    escalationsRequest = request;
    status.textContent = 'Loading escalations.';
    try {
      const response = await fetch(new URL('/api/escalations', window.location.origin), {
        headers: { accept: 'application/json' },
        signal: request.controller.signal,
      });
      if (escalationsRequest !== request) return;
      let body = null;
      try { body = await response.json(); } catch { /* ignore non-JSON */ }
      if (escalationsRequest !== request) return;
      handleAuthResponse(response, body);
      if (!response.ok || !body || typeof body !== 'object') throw new Error('escalations unavailable');
      renderEscalations(body);
    } catch {
      if (escalationsRequest !== request) return;
      list.replaceChildren();
      const resolvedEl = $('#escalations-resolved-count');
      const pendingEl = $('#escalations-pending-count');
      const unclassifiedEl = $('#escalations-unclassified-count');
      const observedEl = $('#escalations-observed-at');
      if (resolvedEl) resolvedEl.textContent = 'Unknown';
      if (pendingEl) pendingEl.textContent = 'Unknown';
      if (unclassifiedEl) unclassifiedEl.textContent = 'Unknown';
      if (observedEl) observedEl.textContent = '—';
      status.textContent = 'Escalations are unavailable. This is not an empty list.';
    } finally {
      if (escalationsRequest === request) escalationsRequest = null;
    }
  }
  // Focus view: a read-only transcript of one selected session. Entries are
  // only ever shown under the session id they were fetched for.
  const transcriptBody = $('#transcript-body'), transcriptStatus = $('#transcript-status'), transcriptRefresh = $('#transcript-refresh');
  let transcriptSession = null, transcriptRequest = null;
  const TRANSCRIPT_NOTES = {
    'older-entries-omitted': 'older entries are not shown', 'source-window': 'the source keeps only a recent window',
    'entry-text-capped': 'long entries were cut', 'source-incomplete': 'the source reported an incomplete read',
    'entries-withheld': 'some entries were withheld',
  };
  function clearTranscript(message) {
    transcriptBody.replaceChildren();
    transcriptStatus.textContent = message;
  }
  function selectTranscript(id) {
    if (transcriptRequest) { transcriptRequest.controller.abort(); transcriptRequest = null; }
    transcriptSession = id;
    transcriptRefresh.hidden = id === null;
    if (id === null) { clearTranscript('Select a session to read its transcript.'); return; }
    clearTranscript('Loading transcript.');
    void loadTranscript();
  }
  async function loadTranscript() {
    const id = transcriptSession;
    if (id === null) return;
    if (transcriptRequest) transcriptRequest.controller.abort();
    const request = { controller: new AbortController() };
    transcriptRequest = request;
    const current = () => transcriptRequest === request && transcriptSession === id;
    try {
      const response = await fetch(new URL('/api/sessions/transcript?session=' + encodeURIComponent(id), window.location.origin), {
        headers: { accept: 'application/json' }, signal: request.controller.signal,
      });
      let page = null;
      try { page = await response.json(); } catch { /* not JSON */ }
      if (!current()) return;
      const known = page && typeof page === 'object' && page.session_id === id &&
        ['ok', 'empty', 'stale', 'truncated', 'unavailable', 'not-available'].includes(page.state);
      if (!known) throw new Error('invalid transcript response');
      transcriptBody.replaceChildren();
      if (page.state === 'not-available') { transcriptStatus.textContent = 'No transcript is available for this session.'; return; }
      if (page.state === 'unavailable') { transcriptStatus.textContent = 'The transcript source is unavailable. This is not an empty transcript.'; return; }
      if (!Array.isArray(page.entries)) throw new Error('invalid transcript response');
      for (const entry of page.entries) {
        if (!entry || typeof entry.text !== 'string') continue;
        const item = element('li', undefined, 'transcript-entry');
        item.append(element('strong', typeof entry.role === 'string' ? entry.role : 'other'),
          element('span', ' ' + (formatTime(entry.ts) || ''), 'meta'), element('pre', entry.text));
        transcriptBody.append(item);
      }
      const reason = typeof page.truncated_reason === 'string' ? (TRANSCRIPT_NOTES[page.truncated_reason] || page.truncated_reason) : 'unknown reason';
      transcriptStatus.textContent = page.state === 'ok' ? 'Transcript read.'
        : page.state === 'empty' ? 'This session has no transcript entries yet. The source is fresh and complete.'
        : page.state === 'stale' ? 'This transcript is stale and may be out of date. Not a current transcript.'
        : 'This transcript is truncated: ' + reason + '. Not the full transcript.';
    } catch {
      if (!current()) return;
      transcriptBody.replaceChildren();
      transcriptStatus.textContent = 'The transcript is unavailable. This is not an empty transcript.';
    } finally {
      if (transcriptRequest === request) transcriptRequest = null;
    }
  }
  transcriptRefresh.addEventListener('click', () => { void loadTranscript(); });

  async function loadSessions() {
    if (sessionsRequest) return;
    const request = { controller: new AbortController(), timeout: null };
    sessionsRequest = request;
    request.timeout = window.setTimeout(() => {
      if (sessionsRequest === request) request.controller.abort();
    }, 10000);
    try {
      const response = await fetch(new URL('/api/sessions', window.location.origin), {
        headers: { accept: 'application/json' }, signal: request.controller.signal,
      });
      if (sessionsRequest !== request) return;
      if (!response.ok) {
        let body = null;
        try { body = await response.json(); } catch { /* ignore non-JSON error body */ }
        handleAuthResponse(response, body, { isSessionsRoute: true });
        throw new Error('sessions unavailable');
      }
      const page = await response.json();
      if (sessionsRequest !== request) return;
      if (!page || typeof page !== 'object' || !Array.isArray(page.sessions) ||
          page.sessions.some((session) => !session || typeof session !== 'object' ||
            !['working', 'waiting', 'done', 'stopped', 'unknown'].includes(session.state))) {
        throw new Error('invalid sessions response');
      }
      handleAuthResponse(response, null, { isSessionsRoute: true });
      if (sessionLogout) sessionLogout.hidden = false;
      sessionsBody.replaceChildren();
      const snapshot = Date.parse(page.observed_at);
      for (const session of page.sessions) {
        const row = element('tr');
        const provenance = session.provenance && typeof session.provenance === 'object' ? session.provenance : {};
        const since = session.attention?.since;
        const wait = session.state === 'waiting' && session.attention?.open === true &&
          typeof since === 'string' && Date.parse(since) <= snapshot
          ? ' · ' + ageText(since, snapshot, '') : '';
        row.append(
          cell(typeof session.id === 'string' && session.id ? session.id : 'unidentified'),
          cell(session.state + wait + (session.stale === true ? ' (stale)' : '')),
          cell(typeof session.harness === 'string' ? session.harness : 'Other harness'),
          cell(session.workspace == null ? '—' : String(session.workspace)),
          cell(formatTime(session.observed_at) || 'observation time unknown'),
          cell([
            typeof provenance.source === 'string' ? provenance.source : 'unknown source',
            provenance.complete === true ? 'complete' : 'incomplete',
            typeof provenance.reason === 'string' ? provenance.reason : '',
          ].filter(Boolean).join(' · ')),
        );
        const readCell = element('td'), readButton = element('button', 'Read', 'secondary-button');
        readButton.type = 'button';
        const sessionId = typeof session.id === 'string' && session.id ? session.id : null;
        readButton.disabled = sessionId === null;
        readButton.setAttribute('aria-pressed', sessionId !== null && sessionId === transcriptSession ? 'true' : 'false');
        readButton.addEventListener('click', () => { if (sessionId !== null) selectTranscript(sessionId); });
        readCell.append(readButton); row.append(readCell);
        sessionsBody.append(row);
      }
      // A selected session that left the list must not keep showing its text.
      if (transcriptSession !== null && !page.sessions.some((session) => session && session.id === transcriptSession)) {
        selectTranscript(null);
        transcriptStatus.textContent = 'The selected session is no longer listed; its transcript was cleared.';
      }
      const reasons = Array.isArray(page.incomplete_reasons) ? page.incomplete_reasons.filter((r) => typeof r === 'string') : [];
      // A capped page must say what it withheld: "truncated" alone tells an
      // owner the list is short, not what fell off it (#88).
      const dropped = page.dropped && typeof page.dropped === 'object' ? page.dropped : null;
      const withheld = dropped && Number.isSafeInteger(dropped.total) && dropped.total > 0
        ? ' ' + String(dropped.total) + ' withheld' + (
          dropped.by_state && typeof dropped.by_state === 'object'
            ? ' (' + Object.entries(dropped.by_state)
              .filter(([, count]) => Number.isSafeInteger(count) && count > 0)
              .map(([state, count]) => String(count) + ' ' + state)
              .join(', ') + ')'
            : '') + '.'
        : '';
      sessionsStatus.textContent =
        (page.source === 'available' ? 'Sessions observed.' : `Session source is ${String(page.source || 'unknown')}; this list may be incomplete.`) +
        (page.complete === true ? '' : ' Incomplete' + (reasons.length ? ` (${reasons.join(', ')})` : '') + '.') +
        withheld +
        (page.sessions.length ? '' : ' No sessions in this result.');
      sessionsUnsupported.textContent = Array.isArray(page.unsupported) && page.unsupported.length
        ? 'Unsupported: ' + page.unsupported
          .filter((entry) => entry && typeof entry.label === 'string')
          .map((entry) => entry.label).join('; ') + '.'
        : '';
    } catch {
      if (sessionsRequest !== request) return;
      sessionsStatus.textContent = 'Sessions are unavailable. An authenticated host is required; this is not an empty session list.';
      sessionsUnsupported.textContent = '';
    } finally {
      window.clearTimeout(request.timeout);
      if (sessionsRequest === request) sessionsRequest = null;
    }
  }
  window.addEventListener('pagehide', () => {
    if (sessionsRequest) { const request = sessionsRequest; sessionsRequest = null; window.clearTimeout(request.timeout); request.controller.abort(); }
  });

  async function loadWorks(cursor) {
    worksMore.disabled = true;
    try {
      const page = await fetchJSON('/api/works', { cursor });
      if (page.source !== 'available' || !Array.isArray(page.works)) throw new Error('unavailable');
      for (const work of page.works) {
        const row = element('tr'), link = element('td');
        // The server validates any returned PR link against its allowlist.
        if (typeof work.pr_url === 'string') {
          const a = element('a', 'Pull request');
          a.href = work.pr_url; a.rel = 'noopener noreferrer'; link.append(a);
        }
        row.append(cell(work.repository), cell(work.issue), cell(work.reason), link, cell(formatTime(work.updated_at)));
        worksBody.append(row); state.works.push(work);
      }
      worksStatus.textContent = 'Blocked work shown newest first.';
      worksMore.hidden = !page.next;
      worksMore.dataset.cursor = page.next || '';
      renderObservations();
    } catch {
      worksStatus.textContent = 'Blocked work is unavailable.';
      worksMore.hidden = true;
    } finally { worksMore.disabled = false; }
  }
  eventsMore.addEventListener('click', () => { if (eventsMore.dataset.cursor) loadEvents(eventsMore.dataset.cursor); });
  worksMore.addEventListener('click', () => { if (worksMore.dataset.cursor) loadWorks(worksMore.dataset.cursor); });

  async function loadRepositories() {
    state.reposLoading = true;
    projectStatus.textContent = 'Loading repositories…';
    try {
      const scope = await fetchJSON('/api/github/repos');
      if (!Array.isArray(scope.repositories)) throw new Error('unavailable');
      repoSelect.replaceChildren();
      for (const repo of scope.repositories) {
        if (typeof repo !== 'string') throw new Error('unavailable');
        const option = element('option', repo); option.value = repo; repoSelect.append(option);
      }
      state.reposLoaded = true;
      const projectRefresh = $('#githubProjectRefresh');
      if (!scope.repositories.length) {
        repoSelect.append(element('option', 'No repositories configured'));
        repoSelect.disabled = true;
        projectRefresh.disabled = true;
        projectStatus.textContent = 'No repositories configured.';
        return;
      }
      repoSelect.disabled = false;
      projectRefresh.disabled = false;
      state.repo = repoSelect.value;
      await loadProject();
    } catch {
      repoSelect.replaceChildren(element('option', 'Repositories unavailable'));
      repoSelect.disabled = true;
      $('#githubProjectRefresh').disabled = false;
      projectStatus.textContent = 'Repositories are unavailable.';
    } finally { state.reposLoading = false; }
  }
  function resetReview() {
    state.number = null; state.review = null;
    reviewContent.replaceChildren(); reviewStatus.textContent = 'Select a pull request in Project.';
  }
  repoSelect.addEventListener('change', () => {
    state.repo = repoSelect.value;
    restoreProject(); resetReview();
    if (state.repo) loadProject();
  });
  function renderProject(project) {
    projectItems.replaceChildren();
    const groups = [['Pull requests', project.pullRequests], ['Issues', project.issues]];
    for (const [label, rows] of groups) {
      const section = element('section', undefined, 'github-list');
      const heading = element('div', undefined, 'list-heading');
      heading.append(element('h2', label), element('span', ' · ' + rows.length, 'list-count'));
      section.append(heading);
      if (!rows.length) section.append(element('p', `No open ${label.toLowerCase()}.`, 'empty-state'));
      for (const item of rows) {
        const row = element('article', undefined, 'github-row');
        const meta = element('span', `#${item.number} · ${item.state}`, 'row-meta');
        if (label === 'Pull requests') {
          const button = element('button', item.title, 'row-title');
          button.type = 'button'; button.dataset.reviewNumber = String(item.number);
          button.addEventListener('click', () => openReview(item.number));
          row.append(meta, button);
        } else row.append(meta, element('h3', item.title, 'row-title-static'));
        if (item.titleTruncated) row.append(element('small', 'Title truncated', 'warning'));
        section.append(row);
      }
      projectItems.append(section);
    }
  }
  function restoreProject() {
    const cached = state.projectCache.get(state.repo);
    state.project = cached?.data || null;
    if (state.project) renderProject(state.project); else projectItems.replaceChildren();
    projectStatus.textContent = cached?.status || 'Project has not been loaded.';
  }
  async function loadProject(manual = false) {
    const repo = state.repo;
    if (!repo || state.view !== 'project' || document.visibilityState === 'hidden') return;
    if (state.projectFlights.has(repo)) {
      projectStatus.textContent = state.project ? 'Refreshing Project · showing stale data.' : 'Loading Project…';
      return;
    }
    const last = state.projectAttempts.get(repo);
    const elapsed = performance.now() - last;
    const interval = manual ? MANUAL_REFRESH_MS : AUTO_REFRESH_MS;
    if (last !== undefined && elapsed < interval) {
      if (manual) projectStatus.textContent = (state.projectCache.get(repo)?.status || 'Project is unavailable.') +
        ' · Refresh waits ' + Math.ceil((interval - elapsed) / 1000) + ' seconds.';
      scheduleRefresh('project', repo, last);
      return;
    }
    state.projectAttempts.set(repo, performance.now());
    state.projectFlights.add(repo);
    projectStatus.textContent = state.project ? 'Refreshing Project · showing stale data.' : 'Loading Project…';
    try {
      const project = await fetchJSON('/api/github/project', { repo }, GITHUB_REQUEST_MS);
      if (project.repo !== repo || !Array.isArray(project.issues) || !Array.isArray(project.pullRequests)) throw new Error('unavailable');
      const status = (project.partial ? 'Partial data' : 'Updated') + ' · ' + (formatTime(project.fetchedAt) || 'time unavailable');
      state.projectCache.set(repo, { data: project, status });
      if (state.repo === repo) restoreProject();
    } catch (error) {
      const data = state.projectCache.get(repo)?.data || null;
      const status = githubFailureMessage('Project', error, Boolean(data));
      state.projectCache.set(repo, { data, status });
      if (state.repo === repo) restoreProject();
    } finally {
      state.projectFlights.delete(repo);
      scheduleRefresh('project', repo, state.projectAttempts.get(repo));
    }
  }
  $('#githubProjectRefresh').addEventListener('click', () => {
    if (!state.reposLoaded && !state.reposLoading) loadRepositories(); else loadProject(true);
  });
  function section(title, content) {
    const node = element('section', undefined, 'review-section');
    node.append(element('h2', title));
    if (content !== undefined) node.append(element('p', content));
    return node;
  }
  function renderReview(review) {
    reviewContent.replaceChildren();
    const summary = section(`Pull request #${review.number}`);
    summary.append(element('h2', review.title, 'review-title'), element('p', `${review.repo} · ${review.state}`, 'row-meta'));
    if (review.titleTruncated) summary.append(element('p', 'Title truncated.', 'warning'));
    summary.append(element('p', `Head ${review.head}`, 'sha'));
    summary.append(element('p', `Base ${review.base || 'unknown'}`, 'sha'));
    if (review.headChanged === true || review.baseChanged === true) summary.append(element('p', 'The selected head or base changed during retrieval.', 'warning'));
    if (review.headChanged === null || review.baseChanged === null) summary.append(element('p', 'Head or base could not be verified after retrieval.', 'warning'));
    if (review.bodyMissing) {
      summary.append(element('p', 'PR description unavailable.', 'warning'));
    } else if (review.body) {
      summary.append(element('h3', 'PR description'));
      if (review.bodyTruncated) summary.append(element('p', 'PR description truncated.', 'warning'));
      summary.append(element('p', review.body, 'preserve-lines'));
    } else if (review.bodyTruncated) {
      summary.append(element('p', 'PR description truncated.', 'warning'));
    }
    reviewContent.append(summary);
    const intent = section('Intent context');
    if (review.intent?.status === 'available') {
      intent.append(element('p', `${review.intent.sourcePath} · head ${review.intent.head}`, 'sha'));
      if (review.intent.truncated) intent.append(element('p', 'Intent is truncated.', 'warning'));
      intent.append(element('pre', review.intent.text, 'code-block'));
    } else intent.append(element('p', 'Intent context is unavailable.', 'meta'));
    if (review.intent?.status !== 'disabled') reviewContent.append(intent);
    const reviews = section('Review history');
    if (review.reviewsPartial) reviews.append(element('p', 'Review history is partial.', 'warning'));
    if (!review.reviews.length) reviews.append(element('p', 'No reviews available.', 'meta'));
    for (const item of review.reviews) {
      const row = element('article', undefined, 'review-row');
      row.append(element('h3', `${item.author || 'Unknown reviewer'} · ${item.state}`));
      const matches = item.matchesHead === true ? 'matches selected head' : item.matchesHead === false ? 'different from selected head' : 'match unknown';
      const submitted = formatTime(item.submittedAt) || 'time unknown';
      row.append(element('p', `Commit ${item.commit || 'unknown'} · ${matches} · ${submitted}`, 'sha'));
      if (item.body) row.append(element('p', item.body, 'preserve-lines'));
      if (item.bodyTruncated) row.append(element('p', 'Review text truncated.', 'warning'));
      reviews.append(row);
    }
    reviewContent.append(reviews);
    const diff = section('Diff');
    if (review.diffAvailable) {
      if (review.diffTruncated) diff.append(element('p', 'Diff truncated.', 'warning'));
      diff.append(element('pre', review.diff, 'code-block'));
    } else diff.append(element('p', 'Diff is unavailable.', 'meta'));
    reviewContent.append(diff);
  }
  function openReview(number) {
    state.number = number;
    restoreReview();
    showView('review');
  }
  function reviewKey() { return state.repo + '#' + state.number; }
  function restoreReview() {
    const cached = state.reviewCache.get(reviewKey());
    state.review = cached?.data || null;
    if (state.review) renderReview(state.review); else reviewContent.replaceChildren();
    reviewStatus.textContent = cached?.status || 'Review has not been loaded.';
  }
  async function loadReview(manual = false) {
    const repo = state.repo, number = state.number, key = reviewKey();
    if (!repo || !number || state.view !== 'review' || document.visibilityState === 'hidden') return;
    if (state.reviewFlights.has(key)) {
      reviewStatus.textContent = state.review ? 'Refreshing Review · showing stale data.' : 'Loading Review…';
      return;
    }
    const last = state.reviewAttempts.get(key);
    const elapsed = performance.now() - last;
    const interval = manual ? MANUAL_REFRESH_MS : AUTO_REFRESH_MS;
    if (last !== undefined && elapsed < interval) {
      if (manual) reviewStatus.textContent = (state.reviewCache.get(key)?.status || 'Review is unavailable.') +
        ' · Refresh waits ' + Math.ceil((interval - elapsed) / 1000) + ' seconds.';
      scheduleRefresh('review', key, last);
      return;
    }
    state.reviewAttempts.set(key, performance.now());
    state.reviewFlights.add(key);
    reviewStatus.textContent = state.review ? 'Refreshing Review · showing stale data.' : 'Loading Review…';
    try {
      const review = await fetchJSON('/api/github/review', { repo, number }, GITHUB_REQUEST_MS);
      if (review.repo !== repo || review.number !== number || !Array.isArray(review.reviews)) throw new Error('unavailable');
      const label = review.complete ? 'Updated' : 'Incomplete context';
      const reason = Array.isArray(review.incompleteReasons) && review.incompleteReasons.length ? ' · ' + review.incompleteReasons.join(', ') : '';
      const status = label + ' · ' + (formatTime(review.fetchedAt) || 'time unavailable') + reason;
      state.reviewCache.set(key, { data: review, status });
      if (reviewKey() === key) restoreReview();
    } catch (error) {
      const data = state.reviewCache.get(key)?.data || null;
      const status = githubFailureMessage('Review', error, Boolean(data));
      state.reviewCache.set(key, { data, status });
      if (reviewKey() === key) restoreReview();
    } finally {
      state.reviewFlights.delete(key);
      scheduleRefresh('review', key, state.reviewAttempts.get(key));
    }
  }
  $('#githubReviewRefresh').addEventListener('click', () => loadReview(true));

  // Owner Mail & Chat controller (#75).
  // Untrusted message bodies, peer names, and thread ids are rendered via
  // textContent only. Delivery states reflect recorded evidence only;
  // 'delivered' and 'answered' are never claimed. Dropped or timed-out POSTs
  // are never blindly retried; they reconcile via GET /api/mail/commands/:id.
  const MAIL_MAX_BODY_CHARS = 20_000;
  const MAIL_REQUEST_MS = 15_000;
  const mailRefresh = $('#mail-refresh');
  const mailStatus = $('#mail-status');
  const mailUnavailableNotice = $('#mail-unavailable-notice');
  const mailComposeForm = $('#mail-compose-form');
  const mailRecipient = $('#mail-recipient');
  const mailComposeBody = $('#mail-compose-body');
  const mailComposeCount = $('#mail-compose-count');
  const mailComposeSubmit = $('#mail-compose-submit');
  const mailComposeStatus = $('#mail-compose-status');
  const mailThreadsStatus = $('#mail-threads-status');
  const mailThreadsList = $('#mail-threads-list');
  const mailThreadsMore = $('#mail-threads-more');
  const mailThreadTitle = $('#mail-thread-title');
  const mailThreadStatus = $('#mail-thread-status');
  const mailThreadMessages = $('#mail-thread-messages');
  const mailThreadMore = $('#mail-thread-more');
  const mailReplyForm = $('#mail-reply-form');
  const mailReplyBody = $('#mail-reply-body');
  const mailReplyCount = $('#mail-reply-count');
  const mailReplySubmit = $('#mail-reply-submit');
  const mailReplyStatus = $('#mail-reply-status');
  const mailRecipientNote = $('#mail-recipient-note');
  const mailGroupList = $('#mail-group-list');
  const mailGroupColony = $('#mail-group-colony');
  const mailFanoutResults = $('#mail-fanout-results');
  const mailFanoutList = $('#mail-fanout-list');
  const pairingPanel = $('#pairing-panel');
  const pairingNew = $('#pairing-new');
  const pairingStatus = $('#pairing-status');
  const pairingCode = $('#pairing-code');
  const pairingExpiry = $('#pairing-expiry');
  const pairingQr = $('#pairing-qr');
  const pairingDevices = $('#pairing-devices');
  const pairingDevicesStatus = $('#pairing-devices-status');

  const mailState = {
    actor: '',
    peers: [],
    recipients: [],
    group: new Set(),
    colony: false,
    pairingAvailable: false,
    threads: [],
    threadsNext: null,
    threadsDropped: 0,
    threadsReasons: new Set(),
    selectedThreadId: null,
    selectedThreadPeer: null,
    messages: [],
    messagesNext: null,
    messagesDropped: 0,
    messagesReasons: new Set(),
    historyRequestToken: 0,
    composeCommandId: null,
    composeSending: false,
    pendingUncertainCompose: null,
    replyCommandId: null,
    replyFrozen: null,
    replySending: false,
    pendingUncertainReply: null,
  };

  function generateMailCommandId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `mail-${window.crypto.randomUUID()}`;
    }
    return `mail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function updateMailCounter(textarea, counter) {
    if (!textarea || !counter) return;
    const len = textarea.value.length;
    counter.textContent = `${len.toLocaleString('en-US')} / ${MAIL_MAX_BODY_CHARS.toLocaleString('en-US')}`;
    counter.classList.toggle('is-over', len > MAIL_MAX_BODY_CHARS);
  }

  function setMailActionStatus(node, text, kind = '') {
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', kind === 'error');
    node.classList.toggle('is-uncertain', kind === 'uncertain');
  }

  function mailErrorMessage(status, body) {
    const reason = body && typeof body.reason === 'string' ? body.reason : null;
    switch (reason) {
      case 'body-too-long':
        return `Message body exceeds ${MAIL_MAX_BODY_CHARS.toLocaleString('en-US')} characters (body-too-long). Shorten the message and try again.`;
      case 'empty-body':
        return 'Message body must not be empty (empty-body).';
      case 'self-addressed':
        return 'Cannot send a message to yourself (self-addressed). Choose another recipient.';
      case 'invalid-recipient':
        return 'Selected recipient is not a configured peer (invalid-recipient).';
      case 'recipient-mismatch':
        return 'Recipient does not match the thread peer (recipient-mismatch).';
      case 'thread-mismatch':
        return 'Thread id does not match the original message (thread-mismatch).';
      case 'message-not-found':
        return 'Original message was not found (message-not-found).';
      case 'command-id-conflict':
        return 'Command id conflict (409): this command id was already used with a different message.';
      case 'invalid-command-id':
        return 'Invalid command id (invalid-command-id).';
      case 'mail-unavailable':
        return 'Mail store is unavailable (503).';
      case 'auth-not-configured':
        return 'Mail requires an authenticated host (503 auth-not-configured).';
      case 'missing-session':
      case 'session-expired':
      case 'replayed-session':
      case 'tampered-session':
      case 'invalid-origin':
      case 'invalid-credentials':
        return authFailureMessage(status, reason);
      default:
        if (status === 413) return 'Request payload too large (413). Shorten the message and try again.';
        if (body && typeof body.error === 'string' && body.error) return `${body.error} (${status}).`;
        return `Mail request failed (${status}).`;
    }
  }

  // What really happened to a message, in the issue's words (#236). `stage` is
  // accepted, delivered, read, answered or unavailable; only 'accepted' has an
  // evidence path, so a message never claims to be delivered, read or answered.
  function mailStageLabel(delivery) {
    const stage = delivery && typeof delivery.stage === 'string' ? delivery.stage : null;
    if (stage === 'unavailable') return 'unavailable';
    if (stage === 'accepted') {
      const state = delivery && typeof delivery.state === 'string' ? delivery.state : '';
      if (state === 'failed') return 'unavailable (failed)';
      return 'accepted';
    }
    // Older payloads without a stage fall back to the finer state name.
    const state = delivery && typeof delivery.state === 'string' ? delivery.state : 'unknown';
    return state === 'failed' || state === 'unknown' ? 'unavailable' : 'accepted';
  }

  function mailDeliveryNote(deliveryState) {
    switch (deliveryState) {
      case 'queued':
        return 'Accepted into the mail store only: accepted is not delivered, read or answered.';
      case 'prompt-accepted':
        return 'Prompt accepted by transport; still not delivered, read or answered.';
      case 'acknowledged':
        return 'Acknowledged by recipient; delivered, read and answered are unavailable.';
      case 'failed':
        return 'Transport reported failure; unavailable, not delivered or answered.';
      default:
        return 'Delivery state unknown (corrupt or unreadable acknowledgement); not delivered or answered.';
    }
  }

  function updateUnavailableStatesNotice(unavailableStates) {
    if (!mailUnavailableNotice) return;
    const states = Array.isArray(unavailableStates) && unavailableStates.length
      ? unavailableStates.filter((item) => typeof item === 'string')
      : ['delivered', 'read', 'answered'];
    mailUnavailableNotice.textContent =
      `Each message shows what really happened to it: accepted, delivered, read, answered or unavailable. ` +
      `Accepted is not delivered. Unavailable states: ${states.join(', ')}.`;
  }

  async function mailFetch(path, { method = 'GET', params = null, jsonBody = null, timeoutMs = MAIL_REQUEST_MS } = {}) {
    const url = new URL(path, window.location.origin);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, String(value));
      }
    }
    const headers = { accept: 'application/json' };
    const init = { method, credentials: 'same-origin', headers };
    if (jsonBody !== null) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(jsonBody);
    }
    const controller = timeoutMs > 0 ? new AbortController() : null;
    if (controller) init.signal = controller.signal;
    let timer;
    try {
      const request = (async () => {
        const response = await fetch(url, init);
        const body = await response.json().catch(() => null);
        handleAuthResponse(response, body);
        if (response.ok && sessionLogout) sessionLogout.hidden = false;
        return { ok: response.ok, status: response.status, body };
      })();
      if (!controller) return await request;
      return await Promise.race([
        request,
        new Promise((_, reject) => {
          timer = window.setTimeout(() => {
            controller.abort();
            reject(new Error('mail request timed out'));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
    }
  }

  // Open the chat view with one recipient chosen (#236), from the Colony view
  // that shows the agent's status. The recipient may be a configured peer or an
  // agent/lane worker the status view observed.
  // Quick intervention from the floor (#268), not the main chat: one input and
  // the last few messages with one agent.
  const AGENT_CHAT_REFRESH_MS = 5000;
  // Ten exchanges: ten from the operator and ten from the agent.
  const AGENT_CHAT_SHOWN = 20;
  const AGENT_CHAT_THREADS = 20;
  const agentChatDialog = $('#agent-chat');
  const agentChatList = $('#agent-chat-messages');
  const agentChatForm = $('#agent-chat-form');
  const agentChatBody = $('#agent-chat-body');
  const agentChatSubmit = $('#agent-chat-submit');
  const agentChatStatus = $('#agent-chat-status');
  const agentChatFile = $('#agent-chat-file');
  const agentChatFiles = $('#agent-chat-files');
  const agentChat = { peer: '', threadId: null, latestId: null, timer: null, token: 0, loading: '', texts: new Map(), pending: new Map(), sending: new Set(), files: [] };

  // Files of a message (#336). Images show inline; any other file is a download
  // link. The name is display text set with textContent; the address is built
  // from the id alone. An expired file shows as expired and has no link.
  function attachmentNodes(attachments) {
    const nodes = [];
    for (const file of Array.isArray(attachments) ? attachments : []) {
      if (!file || typeof file.id !== 'string' || !/^[a-f0-9]{32}$/.test(file.id)) continue;
      const name = typeof file.name === 'string' ? file.name : 'file';
      const href = `/api/mail/attachments/${file.id}`;
      const box = element('div', undefined, 'agent-chat-attachment');
      if (file.expired) {
        box.append(element('span', `${name} (expired)`, 'meta'));
      } else if (typeof file.type === 'string' && file.type.startsWith('image/')) {
        const image = document.createElement('img');
        image.src = href;
        image.alt = name;
        image.loading = 'lazy';
        box.append(image);
      } else {
        const link = element('a', name);
        link.href = href;
        link.setAttribute('download', name);
        box.append(link);
      }
      nodes.push(box);
    }
    return nodes;
  }

  function drawAgentChatFiles() {
    if (!agentChatFiles) return;
    agentChatFiles.replaceChildren(...agentChat.files.map((file) => element('span', file.name, 'meta')));
  }

  async function uploadAgentChatFile(file) {
    const say = (words) => { agentChatStatus.textContent = words; };
    say('Uploading…');
    try {
      const response = await fetch(`/api/mail/attachments?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: file,
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.attachment?.id) {
        agentChat.files.push(body.attachment);
        drawAgentChatFiles();
        say('');
      } else {
        say(mailErrorMessage(response.status, body));
      }
    } catch {
      say('Upload failed.');
    }
  }

  function renderAgentChat(actor, messages) {
    // A refresh must not move the reader: redraw only on a change, and follow the
    // newest message only when the view was already at the bottom.
    const drawn = JSON.stringify(messages.map((msg) => [msg.id, msg.delivery?.stage, msg.delivery?.state, (msg.attachments || []).map((file) => [file.id, file.expired === true])]));
    if (agentChatList.dataset.drawn === drawn) return;
    const follow = !agentChatList.dataset.drawn
      || agentChatList.scrollHeight - agentChatList.scrollTop - agentChatList.clientHeight < 24;
    const position = agentChatList.scrollTop;
    agentChatList.dataset.drawn = drawn;
    agentChatList.replaceChildren();
    if (!messages.length) agentChatList.append(element('p', 'No messages yet.', 'meta'));
    for (const msg of messages) {
      const mine = msg.from === actor;
      const row = element('article', undefined, 'agent-chat-message');
      row.dataset.mine = String(mine);
      const when = formatTime(msg.created_at) || 'time unknown';
      const shown = (msg.body == null ? '' : String(msg.body)).replace(/\[attachment:[a-f0-9]{32}\]/g, '').trim();
      row.append(
        element('p', shown),
        ...attachmentNodes(msg.attachments),
        element('small', (mine ? 'You · ' + mailStageLabel(msg.delivery) + ' · ' : '') + when),
      );
      agentChatList.append(row);
    }
    agentChatList.scrollTop = follow ? agentChatList.scrollHeight : position;
  }

  // Threads with this agent, newest first. An instruction sent after a reload
  // continues the newest one.
  async function findAgentThreads(peer) {
    const ids = [];
    let actor = '';
    let cursor = null;
    for (let pages = 0; pages < 5 && ids.length < AGENT_CHAT_THREADS; pages += 1) {
      const res = await mailFetch('/api/mail/threads', { params: cursor ? { cursor } : null });
      if (!res.ok || !Array.isArray(res.body?.threads)) throw new Error(mailErrorMessage(res.status, res.body));
      actor = res.body.actor;
      for (const entry of res.body.threads) if (entry.peer === peer) ids.push(entry.thread_id);
      cursor = res.body.next;
      if (!cursor) break;
    }
    return { actor, ids: ids.slice(0, AGENT_CHAT_THREADS) };
  }

  async function lastThreadMessages(threadId) {
    let messages = [];
    let cursor = null;
    for (let pages = 0; pages < 10; pages += 1) {
      const res = await mailFetch(`/api/mail/threads/${encodeURIComponent(threadId)}`, { params: cursor ? { limit: 100, cursor } : { limit: 100 } });
      if (!res.ok || !Array.isArray(res.body?.messages)) throw new Error(mailErrorMessage(res.status, res.body));
      messages = messages.concat(res.body.messages).slice(-AGENT_CHAT_SHOWN);
      cursor = res.body.next;
      if (!cursor) break;
    }
    return messages;
  }

  async function loadAgentChat() {
    const peer = agentChat.peer;
    if (!peer || agentChat.loading === peer) return;
    agentChat.loading = peer;
    const token = ++agentChat.token;
    try {
      // A reply over Mesh reaches the store only when the inbox is read.
      await mailFetch('/api/mail/mesh/sync', { method: 'POST', jsonBody: {} }).catch(() => null);
      const { actor, ids } = await findAgentThreads(peer);
      let messages = [];
      let latestId = null;
      // Threads come newest first, so stop once enough messages are collected.
      for (const id of ids) {
        if (messages.length >= AGENT_CHAT_SHOWN) break;
        const found = await lastThreadMessages(id);
        if (latestId === null && found.length) latestId = found[found.length - 1].id;
        messages = messages.concat(found);
      }
      if (token !== agentChat.token || peer !== agentChat.peer) return;
      // Same timestamp: fall back to the message id so the order does not depend on thread read order.
      messages.sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))
        || String(left.id).localeCompare(String(right.id)));
      agentChat.threadId = ids[0] || null;
      agentChat.latestId = latestId;
      renderAgentChat(actor, messages.slice(-AGENT_CHAT_SHOWN));
    } catch (error) {
      if (token === agentChat.token && peer === agentChat.peer) {
        delete agentChatList.dataset.drawn;
        agentChatList.replaceChildren(element('p', error.message || 'Messages are unavailable.', 'meta'));
      }
    } finally {
      if (agentChat.loading === peer) agentChat.loading = '';
    }
  }

  function closeAgentChat() {
    window.clearInterval(agentChat.timer);
    agentChat.timer = null;
    agentChat.peer = '';
    agentChat.token += 1;
    if (agentChatDialog.open && typeof agentChatDialog.close === 'function') agentChatDialog.close();
    else agentChatDialog.removeAttribute('open');
  }

  function openAgentChat(peer, name) {
    if (!agentChatDialog || !peer) return;
    agentChat.peer = peer;
    agentChat.threadId = null;
    agentChat.latestId = null;
    agentChat.loading = '';
    $('#agent-chat-title').textContent = name;
    delete agentChatList.dataset.drawn;
    agentChatList.replaceChildren(element('p', 'Loading…', 'meta'));
    agentChatStatus.textContent = '';
    agentChatBody.value = agentChat.texts.get(peer) || '';
    if (!agentChatDialog.open) {
      if (typeof agentChatDialog.showModal === 'function') agentChatDialog.showModal();
      else agentChatDialog.setAttribute('open', '');
    }
    agentChatBody.focus();
    window.clearInterval(agentChat.timer);
    agentChat.timer = window.setInterval(() => { void loadAgentChat(); }, AGENT_CHAT_REFRESH_MS);
    void loadAgentChat();
  }

  // A pending send keeps the whole request, not only its command id (#268): a
  // refresh may learn the thread after the first attempt committed, and the same
  // id with another thread or reply target would be refused as a different send.
  function agentChatRequest(peer, text) {
    const pending = agentChat.pending.get(peer);
    if (pending && pending.body === text) return pending;
    const request = { commandId: generateMailCommandId(), to: peer, body: text };
    if (agentChat.files.length) request.attachments = agentChat.files.map((file) => file.id);
    if (agentChat.threadId) request.threadId = agentChat.threadId;
    if (agentChat.threadId && agentChat.latestId) request.replyTo = agentChat.latestId;
    agentChat.pending.set(peer, request);
    return request;
  }

  async function agentChatRecorded(commandId) {
    const probe = await mailFetch(`/api/mail/commands/${encodeURIComponent(commandId)}`).catch(() => null);
    return Boolean(probe && probe.ok && probe.body && probe.body.receipt);
  }

  async function sendAgentChat() {
    const peer = agentChat.peer;
    const text = agentChatBody.value.trim() === '' && agentChat.files.length ? 'Attachment' : agentChatBody.value;
    if (!peer || (!text.trim() && !agentChat.files.length) || agentChat.sending.has(peer)) return;
    if (text.length > MAIL_MAX_BODY_CHARS) {
      agentChatStatus.textContent = 'Message is too long.';
      return;
    }
    agentChat.sending.add(peer);
    const request = agentChatRequest(peer, text);
    const say = (words) => { if (agentChat.peer === peer) agentChatStatus.textContent = words; };
    const sent = async () => {
      agentChat.pending.delete(peer);
      if (agentChat.texts.get(peer) === text) agentChat.texts.delete(peer);
      if (agentChat.peer === peer && agentChatBody.value === text) agentChatBody.value = '';
      agentChat.files = [];
      drawAgentChatFiles();
      say('Sent. Each message shows whether the mesh accepted it.');
      agentChat.loading = '';
      await loadAgentChat();
    };
    say('Sending…');
    try {
      const res = await mailFetch('/api/mail/messages', { method: 'POST', jsonBody: request }).catch(() => null);
      if (res && res.ok && res.body?.receipt) await sent();
      // No answer, or a conflict: the receipt says whether it was recorded.
      else if ((!res || res.status === 409) && await agentChatRecorded(request.commandId)) await sent();
      else if (!res) say('Not confirmed. Send again to retry; it will not be sent twice.');
      else say(mailErrorMessage(res.status, res.body));
    } finally {
      agentChat.sending.delete(peer);
    }
  }

  if (agentChatForm) {
    agentChatForm.addEventListener('submit', (event) => { event.preventDefault(); void sendAgentChat(); });
    agentChatBody.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      void sendAgentChat();
    });
    if (agentChatFile) {
      agentChatFile.addEventListener('change', async () => {
        for (const file of Array.from(agentChatFile.files || [])) {
          if (agentChat.files.length >= 4) { agentChatStatus.textContent = 'A message holds at most 4 files.'; break; }
          await uploadAgentChatFile(file);
        }
        agentChatFile.value = '';
      });
    }
    agentChatBody.addEventListener('input', () => {
      if (agentChat.peer) agentChat.texts.set(agentChat.peer, agentChatBody.value);
    });
    $('#agent-chat-close').addEventListener('click', closeAgentChat);
    // Escape closes a modal dialog without the button.
    agentChatDialog.addEventListener('close', () => { if (agentChat.timer !== null) closeAgentChat(); });
  }

  // Addressable recipients (#236): configured peers plus the agents and lane
  // workers the status view observed. Falls back to the configured peers when
  // the recipients route is unavailable, so compose still works.
  async function loadMailRecipients() {
    let recipients = null;
    try {
      const res = await mailFetch('/api/mail/recipients');
      if (res.ok && res.body && Array.isArray(res.body.recipients)) {
        recipients = res.body.recipients
          .filter((entry) => entry && typeof entry.id === 'string' && entry.id !== '')
          .map((entry) => ({
            id: entry.id,
            name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id,
            kind: typeof entry.kind === 'string' ? entry.kind : 'peer',
            state: typeof entry.state === 'string' ? entry.state : 'unknown',
            online: typeof entry.online === 'boolean' ? entry.online : null,
            harness: typeof entry.harness === 'string' ? entry.harness : null,
          }));
      }
    } catch {
      recipients = null;
    }
    if (recipients === null) {
      recipients = mailState.peers.map((peer) => ({ id: peer, name: peer, kind: 'peer', state: 'unknown', online: null, harness: null }));
    }
    mailState.recipients = recipients;
    // Drop group picks for recipients that are no longer offered.
    for (const id of [...mailState.group]) {
      if (!recipients.some((entry) => entry.id === id)) mailState.group.delete(id);
    }
    renderMailGroup();
  }

  function recipientStateLabel(entry) {
    if (entry.online === false) return 'offline';
    if (entry.online === true) return entry.state && entry.state !== 'unknown' ? entry.state : 'online';
    return entry.state || 'unknown';
  }

  function renderMailGroup() {
    const list = $('#mail-group-list');
    const colonyBox = $('#mail-group-colony');
    if (!list) return;
    list.replaceChildren();
    if (!mailState.recipients.length) {
      list.append(element('p', 'No recipients available.', 'meta'));
    }
    for (const entry of mailState.recipients) {
      const label = element('label', undefined, 'mail-group-item');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = entry.id;
      box.checked = mailState.group.has(entry.id);
      box.addEventListener('change', () => {
        if (box.checked) mailState.group.add(entry.id);
        else mailState.group.delete(entry.id);
        if (mailState.group.size > 0 && colonyBox) colonyBox.checked = false;
        mailState.colony = false;
        if (!mailState.composeSending) {
          mailState.composeCommandId = null;
          mailState.pendingUncertainCompose = null;
        }
      });
      const text = entry.name === entry.id
        ? `${entry.id} · ${recipientStateLabel(entry)}`
        : `${entry.name} (${entry.id}) · ${recipientStateLabel(entry)}`;
      label.append(box, element('span', text));
      list.append(label);
    }
    if (colonyBox) colonyBox.disabled = !mailState.recipients.length;
  }

  async function loadMailPeers() {
    if (!mailRecipient) return;
    try {
      const res = await mailFetch('/api/mail/peers');
      if (!res.ok) {
        mailRecipient.replaceChildren(element('option', 'Peers unavailable'));
        mailRecipient.disabled = true;
        if (mailStatus) mailStatus.textContent = mailErrorMessage(res.status, res.body);
        return;
      }
      const data = res.body;
      if (!data || !Array.isArray(data.peers)) {
        mailRecipient.replaceChildren(element('option', 'Peers unavailable'));
        mailRecipient.disabled = true;
        if (mailStatus) mailStatus.textContent = 'Mail peers response was invalid.';
        return;
      }
      const previous = mailRecipient.value;
      mailState.actor = typeof data.actor === 'string' ? data.actor : '';
      mailState.peers = data.peers.filter((peer) => typeof peer === 'string' && peer !== '');
      mailRecipient.replaceChildren();
      if (!mailState.peers.length) {
        mailRecipient.append(element('option', 'No peers configured'));
        mailRecipient.disabled = true;
        if (mailStatus) mailStatus.textContent = 'No recipient peers configured.';
        return;
      }
      for (const peer of mailState.peers) {
        const opt = element('option', peer);
        opt.value = peer;
        mailRecipient.append(opt);
      }
      if (previous && mailState.peers.includes(previous)) mailRecipient.value = previous;
      mailRecipient.disabled = false;
      if (mailStatus) {
        mailStatus.textContent = mailState.actor
          ? `Signed in as ${mailState.actor}. ${mailState.peers.length} peer${mailState.peers.length === 1 ? '' : 's'} available.`
          : `${mailState.peers.length} peer${mailState.peers.length === 1 ? '' : 's'} available.`;
      }
    } catch {
      mailRecipient.replaceChildren(element('option', 'Peers unavailable'));
      mailRecipient.disabled = true;
      if (mailStatus) mailStatus.textContent = 'Mail peers are unavailable (could not reach server).';
    }
  }

  function renderMailThreads() {
    if (!mailThreadsList) return;
    mailThreadsList.replaceChildren();
    if (!mailState.threads.length) {
      mailThreadsList.append(element('p', 'No threads in this result.', 'meta'));
      return;
    }
    for (const thread of mailState.threads) {
      const btn = element('button', undefined, 'mail-thread-item');
      btn.type = 'button';
      btn.dataset.threadId = thread.thread_id;
      if (thread.thread_id === mailState.selectedThreadId) btn.setAttribute('aria-current', 'true');
      const head = element('div', undefined, 'mail-thread-head');
      head.append(
        element('span', thread.peer || 'Unknown peer', 'mail-thread-peer'),
        element('span', `${thread.message_count || 0} msg · ${formatTime(thread.latest_at) || 'time unknown'}`, 'mail-thread-meta'),
      );
      const latest = thread.latest_message && typeof thread.latest_message === 'object' ? thread.latest_message : null;
      const previewBody = latest && typeof latest.body === 'string'
        ? (latest.body.length > 120 ? `${latest.body.slice(0, 120)}…` : latest.body)
        : '';
      const deliveryState = latest?.delivery?.state || 'unknown';
      const metaLine = element('span', `Thread ${thread.thread_id} · latest: ${deliveryState}`, 'mail-thread-meta');
      btn.append(head, metaLine);
      if (previewBody) btn.append(element('p', previewBody, 'mail-thread-preview'));
      btn.addEventListener('click', () => {
        void selectMailThread(thread.thread_id, thread.peer || null);
      });
      mailThreadsList.append(btn);
    }
  }

  async function loadMailThreads(cursor = null) {
    if (!mailThreadsList || !mailThreadsStatus || !mailThreadsMore) return;
    mailThreadsMore.disabled = true;
    try {
      const res = await mailFetch('/api/mail/threads', { params: cursor ? { cursor } : null });
      if (!res.ok) {
        mailThreadsStatus.textContent = mailErrorMessage(res.status, res.body);
        mailThreadsMore.hidden = true;
        return;
      }
      const page = res.body;
      if (!page || page.source !== 'available' || !Array.isArray(page.threads)) {
        mailThreadsStatus.textContent = 'Threads are unavailable.';
        mailThreadsMore.hidden = true;
        return;
      }
      updateUnavailableStatesNotice(page.unavailable_states);
      if (!cursor) {
        mailState.threads = [];
        mailState.threadsDropped = 0;
        mailState.threadsReasons.clear();
      }
      for (const thread of page.threads) {
        if (!mailState.threads.some((existing) => existing.thread_id === thread.thread_id)) {
          mailState.threads.push(thread);
        }
      }
      mailState.threadsNext = typeof page.next === 'string' && page.next ? page.next : null;
      mailState.threadsDropped += Number(page.dropped) || 0;
      if (Array.isArray(page.incomplete_reasons)) {
        for (const reason of page.incomplete_reasons) {
          if (typeof reason === 'string' && reason) mailState.threadsReasons.add(reason);
        }
      }
      if (!mailState.threadsNext) mailState.threadsReasons.delete('paginated');
      else mailState.threadsReasons.add('paginated');

      renderMailThreads();

      const isComplete = page.complete === true && !mailState.threadsNext && mailState.threadsDropped === 0 && mailState.threadsReasons.size === 0;
      if (isComplete) {
        mailThreadsStatus.textContent = mailState.threads.length
          ? `${mailState.threads.length} thread${mailState.threads.length === 1 ? '' : 's'} shown (complete).`
          : 'No threads yet (complete).';
      } else {
        const reasons = [...mailState.threadsReasons];
        const parts = [`Incomplete thread list${reasons.length ? ` (${reasons.join(', ')})` : ''}.`];
        if (mailState.threadsDropped > 0) {
          parts.push(`${mailState.threadsDropped} corrupt record${mailState.threadsDropped === 1 ? '' : 's'} withheld.`);
        }
        if (mailState.threadsNext) parts.push('More threads available.');
        mailThreadsStatus.textContent = parts.join(' ');
      }
      mailThreadsMore.hidden = !mailState.threadsNext;
      mailThreadsMore.dataset.cursor = mailState.threadsNext || '';
    } catch {
      mailThreadsStatus.textContent = 'Threads are unavailable (could not reach server).';
      mailThreadsMore.hidden = true;
    } finally {
      mailThreadsMore.disabled = false;
    }
  }

  function renderMailMessages() {
    if (!mailThreadMessages) return;
    mailThreadMessages.replaceChildren();
    if (!mailState.messages.length) {
      mailThreadMessages.append(element('p', 'No messages in this thread.', 'meta'));
      return;
    }
    for (const msg of mailState.messages) {
      const card = element('article', undefined, 'mail-message');
      const head = element('div', undefined, 'mail-message-head');
      head.append(
        element('span', `${msg.from || 'unknown'} → ${msg.to || 'unknown'}`, 'mail-message-route'),
        element('span', formatTime(msg.created_at) || 'time unknown'),
      );
      const body = element('p', msg.body == null ? '' : String(msg.body), 'mail-message-body');
      const delivery = msg.delivery && typeof msg.delivery === 'object' ? msg.delivery : {};
      const deliveryState = typeof delivery.state === 'string' && delivery.state ? delivery.state : 'unknown';
      const provenance = typeof delivery.provenance === 'string' && delivery.provenance ? delivery.provenance : 'unknown';
      const observed = formatTime(delivery.observed_at) || 'observation time unknown';
      const deliveryRow = element('div', undefined, 'mail-delivery');
      const stageLabel = mailStageLabel(delivery);
      const badge = element('span', stageLabel, 'mail-delivery-badge');
      badge.dataset.state = deliveryState;
      badge.dataset.stage = stageLabel;
      const stateNote = stageLabel === deliveryState || stageLabel.startsWith(deliveryState)
        ? '' : ` (${deliveryState})`;
      deliveryRow.append(badge, element('span', `${stateNote ? stateNote.trim() + ' · ' : ''}provenance: ${provenance} · observed: ${observed}`));
      const note = element('p', mailDeliveryNote(deliveryState), 'mail-delivery-note');
      card.append(head, body, deliveryRow, note);
      mailThreadMessages.append(card);
    }
  }

  async function selectMailThread(threadId, peer = null) {
    mailState.selectedThreadId = threadId;
    if (peer) mailState.selectedThreadPeer = peer;
    mailState.replyCommandId = null;
    mailState.pendingUncertainReply = null;
    setMailActionStatus(mailReplyStatus, '');
    if (mailThreadTitle) {
      mailThreadTitle.textContent = mailState.selectedThreadPeer
        ? `Thread with ${mailState.selectedThreadPeer} (${threadId})`
        : `Thread ${threadId}`;
    }
    if (mailReplyForm) mailReplyForm.hidden = false;
    renderMailThreads();
    await loadMailThreadHistory(threadId, null);
  }

  async function loadMailThreadHistory(threadId, cursor = null) {
    if (!threadId || !mailThreadMessages || !mailThreadStatus || !mailThreadMore) return;
    const token = ++mailState.historyRequestToken;
    mailThreadMore.disabled = true;
    try {
      const res = await mailFetch(`/api/mail/threads/${encodeURIComponent(threadId)}`, { params: cursor ? { cursor } : null });
      if (token !== mailState.historyRequestToken || mailState.selectedThreadId !== threadId) return;
      if (!res.ok) {
        mailThreadStatus.textContent = mailErrorMessage(res.status, res.body);
        mailThreadMore.hidden = true;
        return;
      }
      const page = res.body;
      if (!page || page.source !== 'available' || !Array.isArray(page.messages)) {
        mailThreadStatus.textContent = 'Thread history is unavailable.';
        mailThreadMore.hidden = true;
        return;
      }
      updateUnavailableStatesNotice(page.unavailable_states);
      if (!cursor) {
        mailState.messages = [];
        mailState.messagesDropped = 0;
        mailState.messagesReasons.clear();
      }
      for (const msg of page.messages) {
        if (!mailState.messages.some((existing) => existing.id === msg.id)) {
          mailState.messages.push(msg);
        }
      }
      if (!mailState.selectedThreadPeer && mailState.messages.length) {
        const last = mailState.messages[mailState.messages.length - 1];
        mailState.selectedThreadPeer = last.from === mailState.actor ? last.to : last.from;
        if (mailThreadTitle && mailState.selectedThreadPeer) {
          mailThreadTitle.textContent = `Thread with ${mailState.selectedThreadPeer} (${threadId})`;
        }
      }
      mailState.messagesNext = typeof page.next === 'string' && page.next ? page.next : null;
      mailState.messagesDropped += Number(page.dropped) || 0;
      if (Array.isArray(page.incomplete_reasons)) {
        for (const reason of page.incomplete_reasons) {
          if (typeof reason === 'string' && reason) mailState.messagesReasons.add(reason);
        }
      }
      if (!mailState.messagesNext) mailState.messagesReasons.delete('paginated');
      else mailState.messagesReasons.add('paginated');

      renderMailMessages();

      const isComplete = page.complete === true && !mailState.messagesNext && mailState.messagesDropped === 0 && mailState.messagesReasons.size === 0;
      if (isComplete) {
        mailThreadStatus.textContent = `${mailState.messages.length} message${mailState.messages.length === 1 ? '' : 's'} shown (complete).`;
      } else {
        const reasons = [...mailState.messagesReasons];
        const parts = [`Incomplete thread history${reasons.length ? ` (${reasons.join(', ')})` : ''}.`];
        if (mailState.messagesDropped > 0) {
          parts.push(`${mailState.messagesDropped} corrupt record${mailState.messagesDropped === 1 ? '' : 's'} withheld.`);
        }
        if (mailState.messagesNext) parts.push('More messages available.');
        mailThreadStatus.textContent = parts.join(' ');
      }
      mailThreadMore.hidden = !mailState.messagesNext;
      mailThreadMore.dataset.cursor = mailState.messagesNext || '';
    } catch {
      if (token !== mailState.historyRequestToken || mailState.selectedThreadId !== threadId) return;
      mailThreadStatus.textContent = 'Thread history is unavailable (could not reach server).';
      mailThreadMore.hidden = true;
    } finally {
      if (token === mailState.historyRequestToken) mailThreadMore.disabled = false;
    }
  }

  async function reconcileUncertainMailCommand(mode, commandId) {
    const isReply = mode === 'reply';
    const textarea = isReply ? mailReplyBody : mailComposeBody;
    const counter = isReply ? mailReplyCount : mailComposeCount;
    const statusNode = isReply ? mailReplyStatus : mailComposeStatus;
    try {
      const probe = await mailFetch(`/api/mail/commands/${encodeURIComponent(commandId)}`);
      if (probe.ok && probe.body && probe.body.receipt) {
        const receipt = probe.body.receipt;
        if (textarea) textarea.value = '';
        updateMailCounter(textarea, counter);
        if (isReply) {
          mailState.replyCommandId = null;
          mailState.pendingUncertainReply = null;
        } else {
          mailState.composeCommandId = null;
          mailState.pendingUncertainCompose = null;
        }
        setMailActionStatus(
          statusNode,
          `Confirmed queued after reconnect (receipt ${receipt.id}). Stored in mail store; delivered and answered states are unavailable.`,
        );
        const threadId = receipt.outcome && typeof receipt.outcome.thread_id === 'string' ? receipt.outcome.thread_id : null;
        const peer = receipt.outcome && typeof receipt.outcome.to === 'string' ? receipt.outcome.to : null;
        if (threadId) {
          mailState.selectedThreadId = threadId;
          if (peer) mailState.selectedThreadPeer = peer;
          if (mailThreadTitle) {
            mailThreadTitle.textContent = mailState.selectedThreadPeer
              ? `Thread with ${mailState.selectedThreadPeer} (${threadId})`
              : `Thread ${threadId}`;
          }
          if (mailReplyForm) mailReplyForm.hidden = false;
        }
        await loadMailThreads(null);
        if (mailState.selectedThreadId) await loadMailThreadHistory(mailState.selectedThreadId, null);
        return 'confirmed';
      }
      if (probe.status === 404) {
        if (isReply) mailState.pendingUncertainReply = null;
        else mailState.pendingUncertainCompose = null;
        setMailActionStatus(
          statusNode,
          `Not recorded by server (command ${commandId} not found). Your draft was kept; you can retry sending.`,
          'error',
        );
        await loadMailThreads(null);
        if (mailState.selectedThreadId) await loadMailThreadHistory(mailState.selectedThreadId, null);
        return 'not-found';
      }
      setMailActionStatus(
        statusNode,
        `Send outcome uncertain: ${mailErrorMessage(probe.status, probe.body)} Draft kept.`,
        'uncertain',
      );
      return 'uncertain';
    } catch {
      setMailActionStatus(
        statusNode,
        `Send outcome remains uncertain (unable to reach server for command ${commandId}). Draft kept; refresh to recheck or retry when reconnected.`,
        'uncertain',
      );
      return 'offline';
    }
  }

  // Pairing a desktop or mobile client (#236). The hub shows a single-use code
  // (also as a QR image) that expires after ten minutes; the device exchanges
  // it for its own token kept in the operating system's secure storage. The hub
  // stores only digests, each device can be revoked, wrong codes are rate
  // limited, and there are no accounts, logins or passwords.
  const pairingPendingApproval = new Set();

  function renderPairingDevices(devices) {
    if (!pairingDevices || !pairingDevicesStatus) return;
    pairingDevices.replaceChildren();
    const list = Array.isArray(devices) ? devices : [];
    if (!list.length) {
      pairingDevicesStatus.textContent = 'No devices paired.';
      return;
    }
    pairingDevicesStatus.textContent = `${list.length} paired device${list.length === 1 ? '' : 's'}.`;
    for (const device of list) {
      const item = element('li', undefined, 'pairing-device');
      const active = device.active === true;
      const canApprove = device.can_approve === true;
      const label = typeof device.label === 'string' && device.label ? device.label : device.id;
      const created = formatTime(device.created_at) || 'unknown';
      const status = device.revoked_at ? `revoked ${formatTime(device.revoked_at) || ''}` : active ? 'active' : 'expired';
      const approvalText = canApprove ? 'may approve' : 'approve off';
      item.append(
        element('span', `${label} · ${status} · ${approvalText} · paired ${created}`, 'pairing-device-detail'),
      );
      if (!device.revoked_at) {
        const actions = element('div', undefined, 'pairing-device-actions');
        if (active) {
          const toggle = element('button', canApprove ? 'Remove approval' : 'Grant approval', 'secondary-button pairing-approval');
          toggle.type = 'button';
          toggle.disabled = pairingPendingApproval.has(device.id);
          toggle.addEventListener('click', () => { void setPairingDeviceApproval(device.id, label, !canApprove, toggle); });
          actions.append(toggle);
        }
        const revoke = element('button', 'Revoke', 'secondary-button pairing-revoke');
        revoke.type = 'button';
        revoke.addEventListener('click', () => { void revokePairingDevice(device.id); });
        actions.append(revoke);
        item.append(actions);
      }
      pairingDevices.append(item);
    }
  }

  async function loadPairingDevices() {
    if (!pairingPanel) return;
    try {
      const res = await mailFetch('/api/pairing/devices');
      if (!res.ok) {
        // Pairing is off unless the server exposes the route (404).
        if (res.status === 404) {
          mailState.pairingAvailable = false;
          pairingPanel.hidden = true;
          return;
        }
        pairingDevicesStatus.textContent = mailErrorMessage(res.status, res.body);
        return;
      }
      mailState.pairingAvailable = true;
      pairingPanel.hidden = false;
      renderPairingDevices(res.body && Array.isArray(res.body.devices) ? res.body.devices : []);
    } catch {
      pairingDevicesStatus.textContent = 'Paired devices are unavailable (could not reach server).';
    }
  }

  async function requestPairingCode() {
    if (!pairingPanel) return;
    if (pairingStatus) pairingStatus.textContent = 'Issuing a pairing code…';
    try {
      const res = await mailFetch('/api/pairing/code', { method: 'POST', jsonBody: {} });
      if (!res.ok) {
        if (pairingStatus) pairingStatus.textContent = mailErrorMessage(res.status, res.body);
        return;
      }
      const body = res.body || {};
      if (pairingCode) pairingCode.textContent = typeof body.hub_address === 'string' && typeof body.qr === 'string' ? body.qr : (typeof body.code === 'string' ? body.code : '—');
      if (pairingExpiry) {
        const expires = formatTime(body.expires_at);
        pairingExpiry.textContent = expires ? `Expires ${expires} · single use` : 'Single use · expires in 10 minutes';
      }
      if (pairingQr && typeof body.qr_svg === 'string' && body.qr_svg.startsWith('<svg')) {
        // The SVG is generated on the server from the code and carries no
        // script or external reference; the CSP allows it as an image source.
        const blob = new Blob([body.qr_svg], { type: 'image/svg+xml' });
        if (pairingQr.dataset.objectUrl) URL.revokeObjectURL(pairingQr.dataset.objectUrl);
        const url = URL.createObjectURL(blob);
        pairingQr.dataset.objectUrl = url;
        pairingQr.src = url;
        pairingQr.hidden = false;
      }
      if (pairingStatus) {
        pairingStatus.textContent = 'Code issued. Scan it in the app or type the code. It works once and expires in 10 minutes.';
      }
      await loadPairingDevices();
    } catch {
      if (pairingStatus) pairingStatus.textContent = 'Pairing code is unavailable (could not reach server).';
    }
  }

  async function setPairingDeviceApproval(deviceId, label, enabled, button) {
    if (typeof deviceId !== 'string' || deviceId === '' || pairingPendingApproval.has(deviceId)) return;
    if (enabled) {
      const confirmed = window.confirm(`Allow "${label}" to approve waiting issues?`);
      if (!confirmed) return;
    }
    pairingPendingApproval.add(deviceId);
    if (button) button.disabled = true;
    let errorMessage = '';
    try {
      const res = await mailFetch(`/api/pairing/devices/${encodeURIComponent(deviceId)}/approval`, {
        method: 'POST',
        jsonBody: { enabled },
      });
      if (!res.ok) {
        errorMessage = mailErrorMessage(res.status, res.body);
      }
    } catch {
      errorMessage = 'Approval update failed (could not reach server).';
    } finally {
      pairingPendingApproval.delete(deviceId);
      await loadPairingDevices();
      if (errorMessage && pairingDevicesStatus) pairingDevicesStatus.textContent = errorMessage;
    }
  }

  async function revokePairingDevice(deviceId) {
    if (typeof deviceId !== 'string' || deviceId === '') return;
    try {
      const res = await mailFetch(`/api/pairing/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
      if (!res.ok) {
        if (pairingDevicesStatus) pairingDevicesStatus.textContent = mailErrorMessage(res.status, res.body);
        return;
      }
      await loadPairingDevices();
    } catch {
      if (pairingDevicesStatus) pairingDevicesStatus.textContent = 'Revoke failed (could not reach server).';
    }
  }

  // One row per recipient for a group or whole-colony message (#236): what
  // really happened to each recipient's copy, never claiming delivery.
  function renderMailFanoutResults(results, receipt) {
    if (!mailFanoutResults || !mailFanoutList) return;
    mailFanoutList.replaceChildren();
    for (const entry of results) {
      const item = element('li', undefined, 'mail-fanout-item');
      item.dataset.ok = entry.ok ? 'true' : 'false';
      const stage = entry.delivery && typeof entry.delivery.stage === 'string' ? entry.delivery.stage : 'unavailable';
      const detail = entry.ok
        ? `${entry.to}: accepted (not delivered)`
        : `${entry.to}: unavailable (${entry.error || 'send-failed'})`;
      item.append(element('span', detail, 'mail-fanout-detail'));
      item.dataset.stage = stage;
      mailFanoutList.append(item);
    }
    mailFanoutResults.hidden = false;
    if (receipt && typeof receipt.id === 'string') mailFanoutResults.dataset.receipt = receipt.id;
  }

  async function submitMailMessage(mode) {
    const isReply = mode === 'reply';
    if (isReply ? mailState.replySending : mailState.composeSending) return;
    const textarea = isReply ? mailReplyBody : mailComposeBody;
    const counter = isReply ? mailReplyCount : mailComposeCount;
    const submitBtn = isReply ? mailReplySubmit : mailComposeSubmit;
    const statusNode = isReply ? mailReplyStatus : mailComposeStatus;
    if (!textarea || !submitBtn || !statusNode) return;

    const body = textarea.value;
    if (!body.trim()) {
      setMailActionStatus(statusNode, 'Message body must not be empty (empty-body).', 'error');
      return;
    }
    if (body.length > MAIL_MAX_BODY_CHARS) {
      setMailActionStatus(
        statusNode,
        `Message body exceeds ${MAIL_MAX_BODY_CHARS.toLocaleString('en-US')} characters (body-too-long). Shorten the message and try again.`,
        'error',
      );
      return;
    }

    let to = '';
    let threadId = null;
    let replyTo = null;
    if (isReply) {
      if (!mailState.selectedThreadId) {
        setMailActionStatus(statusNode, 'Select a thread before replying.', 'error');
        return;
      }
      threadId = mailState.selectedThreadId;
      const latestMsg = mailState.messages.length ? mailState.messages[mailState.messages.length - 1] : null;
      if (latestMsg && typeof latestMsg.id === 'string') replyTo = latestMsg.id;
      to = mailState.selectedThreadPeer || (latestMsg ? (latestMsg.from === mailState.actor ? latestMsg.to : latestMsg.from) : '');
      // A retry of the same command must repeat the same request: reuse the
      // target frozen with the command id, not the refreshed thread's tail.
      const frozen = mailState.replyFrozen;
      if (frozen && mailState.replyCommandId && frozen.commandId === mailState.replyCommandId && frozen.threadId === threadId) {
        replyTo = frozen.replyTo;
        to = frozen.to;
      }
    } else if (mailState.colony) {
      to = '@colony';
    } else if (mailState.group.size > 0) {
      to = [...mailState.group];
    } else {
      to = mailRecipient ? mailRecipient.value : '';
    }

    const isFanout = !isReply && (mailState.colony || (Array.isArray(to) && to.length > 1));
    if (!isReply && Array.isArray(to) && to.length === 1) to = to[0];

    if (!to || (Array.isArray(to) && to.length === 0)) {
      setMailActionStatus(statusNode, 'Select a recipient before sending.', 'error');
      return;
    }

    let commandId = isReply ? mailState.replyCommandId : mailState.composeCommandId;
    if (!commandId) {
      commandId = generateMailCommandId();
      if (isReply) mailState.replyCommandId = commandId;
      else mailState.composeCommandId = commandId;
    }
    if (isReply && (!mailState.replyFrozen || mailState.replyFrozen.commandId !== commandId)) {
      mailState.replyFrozen = { commandId, threadId, replyTo, to };
    }

    if (isReply) mailState.replySending = true;
    else mailState.composeSending = true;
    submitBtn.disabled = true;
    setMailActionStatus(statusNode, 'Sending…');

    const payload = { commandId, to, body };
    if (threadId) payload.threadId = threadId;
    if (replyTo) payload.replyTo = replyTo;

    try {
      const res = await mailFetch('/api/mail/messages', { method: 'POST', jsonBody: payload });
      if (res.ok && res.body && res.body.receipt) {
        const receipt = res.body.receipt;
        textarea.value = '';
        updateMailCounter(textarea, counter);
        if (isFanout && Array.isArray(res.body.results)) {
          renderMailFanoutResults(res.body.results, receipt);
          const accepted = res.body.results.filter((entry) => entry.ok).length;
          setMailActionStatus(
            statusNode,
            `${accepted} of ${res.body.results.length} recipient${res.body.results.length === 1 ? '' : 's'} accepted (receipt ${receipt.id}). Accepted is not delivered, read or answered.`,
          );
          mailState.composeCommandId = null;
          mailState.pendingUncertainCompose = null;
          await loadMailThreads(null);
          return;
        }
        if (isReply) {
          mailState.replyCommandId = null;
          mailState.pendingUncertainReply = null;
        } else {
          mailState.composeCommandId = null;
          mailState.pendingUncertainCompose = null;
        }
        const prefix = receipt.duplicate ? 'Already queued' : 'Queued';
        setMailActionStatus(
          statusNode,
          `${prefix} (receipt ${receipt.id}). Stored in mail store; delivered and answered states are unavailable.`,
        );
        const createdThreadId = receipt.outcome && typeof receipt.outcome.thread_id === 'string' ? receipt.outcome.thread_id : threadId;
        const createdPeer = receipt.outcome && typeof receipt.outcome.to === 'string' ? receipt.outcome.to : to;
        if (createdThreadId) {
          mailState.selectedThreadId = createdThreadId;
          if (createdPeer) mailState.selectedThreadPeer = createdPeer;
          if (mailThreadTitle) {
            mailThreadTitle.textContent = mailState.selectedThreadPeer
              ? `Thread with ${mailState.selectedThreadPeer} (${createdThreadId})`
              : `Thread ${createdThreadId}`;
          }
          if (mailReplyForm) mailReplyForm.hidden = false;
        }
        await loadMailThreads(null);
        if (mailState.selectedThreadId) await loadMailThreadHistory(mailState.selectedThreadId, null);
        return;
      }
      if (res.status === 409) {
        if (isReply) mailState.replyCommandId = null;
        else mailState.composeCommandId = null;
      }
      setMailActionStatus(statusNode, mailErrorMessage(res.status, res.body), 'error');
    } catch {
      if (isReply) mailState.pendingUncertainReply = commandId;
      else mailState.pendingUncertainCompose = commandId;
      setMailActionStatus(
        statusNode,
        `Send outcome uncertain (connection lost or timed out). Checking command ${commandId}…`,
        'uncertain',
      );
      await reconcileUncertainMailCommand(mode, commandId);
    } finally {
      if (isReply) mailState.replySending = false;
      else mailState.composeSending = false;
      submitBtn.disabled = false;
    }
  }

  // ---- Chat rooms (#334) ----------------------------------------------
  // Fixed members and one shared timeline. Every name and message is inserted
  // as text, never as HTML.
  const roomsState = { rooms: [], selected: null, room: null, commandId: null, sending: false };

  function roomsStatus(text, kind = '') {
    const node = $('#rooms-status');
    if (node) setMailActionStatus(node, text, kind);
  }

  async function roomsCall(path, jsonBody = null) {
    const res = await mailFetch(path, jsonBody === null ? {} : { method: 'POST', jsonBody }).catch(() => null);
    return res || { ok: false, status: 0, body: null };
  }

  function renderRoomList() {
    const list = $('#rooms-list');
    if (!list) return;
    list.replaceChildren();
    for (const room of roomsState.rooms) {
      const button = element('button', undefined, 'mail-thread-item');
      button.type = 'button';
      if (room.id === roomsState.selected) button.setAttribute('aria-current', 'true');
      button.append(
        element('span', room.name, 'mail-thread-peer'),
        element('span', `${room.members.length} member(s)${room.unread > 0 ? ` · ${room.unread} unread` : ''}`, 'mail-thread-meta'),
      );
      if (room.latest_body) button.append(element('p', room.latest_body, 'mail-thread-preview'));
      button.addEventListener('click', () => { void openRoom(room.id); });
      list.append(button);
    }
  }

  function renderRoom() {
    const room = roomsState.room;
    const detail = $('#room-detail');
    if (!detail) return;
    detail.hidden = room === null;
    if (room === null) return;
    $('#room-title').textContent = room.name;
    const members = $('#room-members');
    members.replaceChildren();
    for (const member of room.members) {
      const item = element('li', member);
      const remove = element('button', 'Remove', 'secondary-button');
      remove.type = 'button';
      remove.setAttribute('aria-label', `Remove ${member}`);
      remove.addEventListener('click', () => { void changeMember('remove', member); });
      item.append(' ', remove);
      members.append(item);
    }
    const select = $('#room-member-add');
    select.replaceChildren();
    for (const entry of mailState.recipients) {
      if (room.members.includes(entry.id)) continue;
      const option = element('option', entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})`);
      option.value = entry.id;
      select.append(option);
    }
    const box = $('#room-messages');
    box.replaceChildren();
    for (const message of room.messages) {
      const card = element('article', undefined, 'mail-message');
      card.dataset.kind = message.kind;
      card.append(
        element('div', `${message.from} · ${formatTime(message.at) || 'time unknown'}`, 'mail-message-head'),
        element('p', message.body, 'mail-message-body'),
      );
      if (message.deliveries.length > 0) {
        const line = message.deliveries
          .map((entry) => `${entry.member}: ${entry.status === 'failed' ? 'unavailable (failed)' : mailStageLabel(entry.delivery)}`)
          .join(' · ');
        card.append(element('small', `To ${message.members.join(', ')} — ${line}. Accepted is not delivered.`, 'meta'));
      }
      box.append(card);
    }
    box.scrollTop = box.scrollHeight;
  }

  async function loadRooms() {
    const res = await roomsCall('/api/mail/rooms');
    if (!res.ok || !res.body || !Array.isArray(res.body.rooms)) {
      roomsStatus('Rooms unavailable.', 'error');
      return;
    }
    roomsState.rooms = res.body.rooms;
    if (roomsState.selected && !roomsState.rooms.some((room) => room.id === roomsState.selected)) {
      roomsState.selected = null;
      roomsState.room = null;
    }
    roomsStatus(roomsState.rooms.length ? `${roomsState.rooms.length} room(s).` : 'No rooms yet.');
    renderRoomList();
    renderRoom();
    if (roomsState.selected) await openRoom(roomsState.selected, { quiet: true });
  }

  async function openRoom(roomId, { quiet = false } = {}) {
    const res = await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomId)}`);
    if (!res.ok || !res.body || !res.body.room) {
      if (!quiet) roomsStatus('Could not open the room.', 'error');
      return;
    }
    if (roomsState.selected !== roomId) roomsState.commandId = null;
    roomsState.selected = roomId;
    roomsState.room = res.body.room;
    renderRoom();
    await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomId)}/read`, {});
    const summary = roomsState.rooms.find((room) => room.id === roomId);
    if (summary) summary.unread = 0;
    renderRoomList();
  }

  async function changeMember(action, member) {
    if (!roomsState.room) return;
    const res = await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomsState.room.id)}/members/${action}`, { member });
    if (!res.ok) {
      setMailActionStatus($('#room-status'), `Could not change members: ${(res.body && res.body.reason) || res.status}`, 'error');
      return;
    }
    setMailActionStatus($('#room-status'), action === 'add' ? 'Member added.' : 'Member removed.');
    await loadRooms();
  }

  async function sendRoomMessage(event) {
    event.preventDefault();
    if (!roomsState.room || roomsState.sending) return;
    const field = $('#room-send-body');
    if (field.value.trim() === '') {
      setMailActionStatus($('#room-status'), 'Write a message first.', 'error');
      return;
    }
    roomsState.sending = true;
    roomsState.commandId = roomsState.commandId || generateMailCommandId();
    try {
      const res = await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomsState.room.id)}/messages`, {
        commandId: roomsState.commandId, body: field.value,
      });
      if (!res.ok) {
        setMailActionStatus($('#room-status'), `Send failed: ${(res.body && res.body.reason) || res.status}`, 'error');
        return;
      }
      field.value = '';
      roomsState.commandId = null;
      setMailActionStatus($('#room-status'), 'Sent to the room.');
      await loadRooms();
    } finally {
      roomsState.sending = false;
    }
  }

  const roomsCreateForm = $('#rooms-create-form');
  if (roomsCreateForm) {
    roomsCreateForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const field = $('#rooms-create-name');
      const res = await roomsCall('/api/mail/rooms', { name: field.value, members: [] });
      if (!res.ok) {
        roomsStatus(`Could not create the room: ${(res.body && res.body.reason) || res.status}`, 'error');
        return;
      }
      field.value = '';
      roomsState.selected = res.body.room.id;
      await loadRooms();
    });
  }
  const roomSendForm = $('#room-send-form');
  if (roomSendForm) roomSendForm.addEventListener('submit', (event) => { void sendRoomMessage(event); });
  const roomMemberAdd = $('#room-member-add-button');
  if (roomMemberAdd) {
    roomMemberAdd.addEventListener('click', () => {
      const value = $('#room-member-add').value;
      if (value) void changeMember('add', value);
    });
  }
  const roomRename = $('#room-rename');
  if (roomRename) {
    roomRename.addEventListener('click', async () => {
      if (!roomsState.room) return;
      const name = window.prompt('Room name', roomsState.room.name);
      if (name === null) return;
      const res = await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomsState.room.id)}/rename`, { name });
      if (!res.ok) setMailActionStatus($('#room-status'), `Rename failed: ${(res.body && res.body.reason) || res.status}`, 'error');
      await loadRooms();
    });
  }
  const roomDelete = $('#room-delete');
  if (roomDelete) {
    roomDelete.addEventListener('click', async () => {
      if (!roomsState.room || !window.confirm(`Delete the room "${roomsState.room.name}" and its timeline?`)) return;
      await roomsCall(`/api/mail/rooms/${encodeURIComponent(roomsState.room.id)}/delete`, {});
      roomsState.selected = null;
      roomsState.room = null;
      await loadRooms();
    });
  }

  async function loadMailView() {
    if (mailState.pendingUncertainCompose) {
      await reconcileUncertainMailCommand('compose', mailState.pendingUncertainCompose);
    }
    if (mailState.pendingUncertainReply) {
      await reconcileUncertainMailCommand('reply', mailState.pendingUncertainReply);
    }
    await Promise.all([
      loadMailPeers(),
      loadMailRecipients(),
      loadPairingDevices(),
      loadMailThreads(null),
      mailState.selectedThreadId ? loadMailThreadHistory(mailState.selectedThreadId, null) : Promise.resolve(),
    ]);
    await loadRooms();
  }

  if (mailRefresh) {
    mailRefresh.addEventListener('click', () => { void loadMailView(); });
  }
  if (mailComposeBody) {
    mailComposeBody.addEventListener('input', () => {
      updateMailCounter(mailComposeBody, mailComposeCount);
      if (!mailState.composeSending) {
        mailState.composeCommandId = null;
        mailState.pendingUncertainCompose = null;
      }
    });
  }
  if (mailRecipient) {
    mailRecipient.addEventListener('change', () => {
      if (!mailState.composeSending) {
        mailState.composeCommandId = null;
        mailState.pendingUncertainCompose = null;
      }
    });
  }
  if (mailGroupColony) {
    mailGroupColony.addEventListener('change', () => {
      mailState.colony = mailGroupColony.checked;
      if (mailState.colony) {
        mailState.group.clear();
        renderMailGroup();
      }
      if (!mailState.composeSending) {
        mailState.composeCommandId = null;
        mailState.pendingUncertainCompose = null;
      }
    });
  }
  if (pairingNew) {
    pairingNew.addEventListener('click', () => { void requestPairingCode(); });
  }
  if (mailReplyBody) {
    mailReplyBody.addEventListener('input', () => {
      updateMailCounter(mailReplyBody, mailReplyCount);
      if (!mailState.replySending) {
        mailState.replyCommandId = null;
        mailState.pendingUncertainReply = null;
      }
    });
  }
  if (mailComposeForm) {
    mailComposeForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void submitMailMessage('compose');
    });
  }
  if (mailReplyForm) {
    mailReplyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void submitMailMessage('reply');
    });
  }
  if (mailThreadsMore) {
    mailThreadsMore.addEventListener('click', () => {
      if (mailThreadsMore.dataset.cursor) void loadMailThreads(mailThreadsMore.dataset.cursor);
    });
  }
  if (mailThreadMore) {
    mailThreadMore.addEventListener('click', () => {
      if (mailState.selectedThreadId && mailThreadMore.dataset.cursor) {
        void loadMailThreadHistory(mailState.selectedThreadId, mailThreadMore.dataset.cursor);
      }
    });
  }
  const escalationsRefresh = $('#escalations-refresh');
  if (escalationsRefresh) {
    escalationsRefresh.addEventListener('click', () => { void loadEscalations(); });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { clearRefreshTimer(); stopOverview(); return; }
    if (['floor', 'track'].includes(state.view)) startOverview();
    else if (state.view === 'escalations') void loadEscalations();
    else if (state.view === 'project') loadProject();
    else if (state.view === 'review') loadReview();
  });

  if (workspaceLayout) {
    $('#workspace-layout-preview-button').addEventListener('click', () => { void workspaceLayout.preview(); });
    $('#workspace-layout-disable').addEventListener('click', () => { void workspaceLayout.disable(); });
    window.addEventListener('pagehide', () => workspaceLayout.dispose());
    fetch(new URL('/api/workspace-layouts/active', window.location.origin), { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(response => { if (response.status !== 404) document.querySelectorAll('[data-layout-nav]').forEach(node => { node.hidden = false; }); })
      .catch(() => {});
  }
  showView('floor');
  clear(queueList);
  void loadQueue();
  void loadSessions();
  void loadAgents();
  loadEvents(null);
  loadWorks(null);
})();
