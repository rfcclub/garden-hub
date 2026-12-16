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
    queueTimer = window.setInterval(() => { void loadQueue(); void loadOverviewWork(); }, ms);
  }

  function queueUnavailable() {
    if (queueTimer === null) scheduleQueue(60);
    queueStatus.textContent = 'The queue is unavailable. Any displayed items may be stale.';
    queueCategories.textContent = 'The last successful result may be out of date.';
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
    return overview.active && state.view === 'floor' && document.visibilityState !== 'hidden';
  }
  function stopOverview() {
    overview.epoch++;
    if (overview.milestoneTimer !== null) clearTimeout(overview.milestoneTimer);
    overview.milestoneTimer = null;
    overview.repoRequest = null;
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
        overviewRepo.replaceChildren(element('option', 'Repositories unavailable'));
        overviewRepo.disabled = true; $('#overview-milestone-refresh').disabled = false;
        overviewMilestoneStatus.textContent = 'Repositories are unavailable.';
      }
    } finally { if (overview.repoRequest === request) overview.repoRequest = null; }
  }
  function startOverview() {
    if (!overviewVisible()) return;
    restoreWorkOverview();
    void loadOverviewWork();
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
  function showView(view) {
    clearRefreshTimer();
    if (state.view === 'floor' && view !== 'floor') stopOverview();
    state.view = view;
    document.querySelectorAll('[data-view]').forEach(node => { node.hidden = node.dataset.view !== view; });
    document.querySelectorAll('[data-go]').forEach(node => {
      const active = node.dataset.go === view || (view === 'review' && node.dataset.go === 'project');
      if (active) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current');
    });
    if (view === 'floor') startOverview();
    else if (view === 'project') {
      if (!state.reposLoaded && !state.reposLoading) loadRepositories();
      else if (state.reposLoaded) loadProject();
    } else if (view === 'review') loadReview();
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
      for (const session of page.sessions) {
        const row = element('tr');
        const provenance = session.provenance && typeof session.provenance === 'object' ? session.provenance : {};
        row.append(
          cell(typeof session.id === 'string' && session.id ? session.id : 'unidentified'),
          cell(session.state + (session.stale === true ? ' (stale)' : '')),
          cell(typeof session.harness === 'string' ? session.harness : 'Other harness'),
          cell(session.workspace == null ? '—' : String(session.workspace)),
          cell(formatTime(session.observed_at) || 'observation time unknown'),
          cell([
            typeof provenance.source === 'string' ? provenance.source : 'unknown source',
            provenance.complete === true ? 'complete' : 'incomplete',
            typeof provenance.reason === 'string' ? provenance.reason : '',
          ].filter(Boolean).join(' · ')),
        );
        sessionsBody.append(row);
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
    reviewContent.append(intent);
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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { clearRefreshTimer(); stopOverview(); return; }
    if (state.view === 'floor') startOverview();
    else if (state.view === 'project') loadProject();
    else if (state.view === 'review') loadReview();
  });

  showView('floor');
  clear(queueList);
  void loadQueue();
  void loadSessions();
  loadEvents(null);
  loadWorks(null);
})();
