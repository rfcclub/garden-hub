// Garden Hub dashboard - read-only client.
// It renders only the neutral labels and configured names the server already
// decided are safe to show. No event payload text is fetched or rendered.
'use strict';

(function main() {
  const queueList = document.getElementById('queue-list');
  const queueStatus = document.getElementById('queue-status');
  const queueCategories = document.getElementById('queue-categories');
  const eventsBody = document.getElementById('events-body');
  const eventsStatus = document.getElementById('events-status');
  const eventsMore = document.getElementById('events-more');
  const worksBody = document.getElementById('works-body');
  const worksStatus = document.getElementById('works-status');
  const worksMore = document.getElementById('works-more');

  function cell(text) {
    const td = document.createElement('td');
    td.textContent = text === null || text === undefined ? '' : String(text);
    return td;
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
    queueTimer = window.setInterval(() => { void loadQueue(); }, ms);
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

  function formatTime(value) {
    if (typeof value !== 'string') return '';
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
  }

  async function fetchPage(path, cursor, signal) {
    const url = new URL(path, window.location.origin);
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal });
    if (!response.ok) throw new Error('request failed');
    return response.json();
  }

  async function loadEvents(cursor) {
    try {
      const page = await fetchPage('/api/events', cursor);
      if (page.source !== 'available') {
        eventsStatus.textContent = 'Events are unavailable.';
        eventsMore.hidden = true;
        return;
      }
      for (const event of page.events) {
        const row = document.createElement('tr');
        row.append(cell(formatTime(event.ts)), cell(event.type), cell(event.agent), cell(event.project));
        eventsBody.append(row);
      }
      eventsStatus.textContent = 'Events shown newest first.';
      eventsMore.hidden = !page.next;
      eventsMore.dataset.cursor = page.next || '';
    } catch {
      eventsStatus.textContent = 'Events are unavailable.';
      eventsMore.hidden = true;
    }
  }

  async function loadWorks(cursor) {
    try {
      const page = await fetchPage('/api/works', cursor);
      if (page.source !== 'available') {
        worksStatus.textContent = 'Blocked work is unavailable.';
        worksMore.hidden = true;
        return;
      }
      for (const work of page.works) {
        const row = document.createElement('tr');
        const link = document.createElement('td');
        if (typeof work.pr_url === 'string') {
          const a = document.createElement('a');
          a.href = work.pr_url;
          a.rel = 'noopener noreferrer';
          a.textContent = 'Pull request';
          link.append(a);
        }
        row.append(
          cell(work.repository),
          cell(work.issue),
          cell(work.reason),
          link,
          cell(formatTime(work.updated_at)),
        );
        worksBody.append(row);
      }
      worksStatus.textContent = 'Blocked work shown newest first.';
      worksMore.hidden = !page.next;
      worksMore.dataset.cursor = page.next || '';
    } catch {
      worksStatus.textContent = 'Blocked work is unavailable.';
      worksMore.hidden = true;
    }
  }

  eventsMore.addEventListener('click', () => {
    const cursor = eventsMore.dataset.cursor;
    if (cursor) loadEvents(cursor);
  });

  worksMore.addEventListener('click', () => {
    const cursor = worksMore.dataset.cursor;
    if (cursor) loadWorks(cursor);
  });

  clear(queueList);
  clear(eventsBody);
  clear(worksBody);
  void loadQueue();
  loadEvents(null);
  loadWorks(null);
})();
