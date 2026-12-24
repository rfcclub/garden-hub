// Saved workspace layout (#182): shows the owner-approved panel layout for this workspace, and
// lets the owner preview a proposed one before approving it. Panels are native elements that
// open a built-in view by local navigation; the views fetch their own current data. A reload
// reads the layout only. It never sends an action.
(function () {
  'use strict';
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  };
  const REASONS = {
    revoked: 'Disabled: a data source it reads is no longer granted.',
    invalid: 'Disabled: the saved layout no longer passes validation.',
    'workspace-mismatch': 'Disabled: the saved layout belongs to another workspace.',
    'store-unreadable': 'Saved layouts are unavailable: the layout file cannot be read.',
    'store-in-workspace': 'Saved layouts are off: the layout file must live outside the workspace.',
    'not-configured': 'Saved layouts are off: no session workspace is configured.',
    'auth-not-configured': 'This dashboard is read-only. Saving a layout needs a signed-in owner.',
    'not-previewed': 'The proposal changed since the preview. Preview it again.',
  };

  // els: { panels, status, error, proposal, preview }. navigate(view) opens a built-in view.
  function create(els, { navigate }) {
    let generation = 0;
    let reader = null;
    let pending = null;

    function say(text) { els.status.textContent = text; }
    function fail(text) { els.error.textContent = text; els.error.hidden = !text; }

    // Drops the in-flight read and the panel listeners; any answer still on its way is ignored.
    function dispose() {
      generation++;
      if (reader) reader.abort();
      reader = null;
      pending = null;
      els.panels.replaceChildren();
      els.preview.replaceChildren();
    }

    function render(answer) {
      els.panels.replaceChildren();
      for (const panel of answer.layout.components) {
        const section = node('section', undefined, 'panel workspace-layout-panel');
        const title = node('h2', panel.title);
        title.id = 'workspace-layout-' + panel.id;
        section.setAttribute('aria-labelledby', title.id);
        const open = node('button', 'Open ' + panel.view, 'text-button');
        open.type = 'button';
        open.addEventListener('click', () => navigate(panel.view));
        section.append(title, node('p', 'Reads ' + panel.source, 'meta'), open);
        els.panels.append(section);
      }
      const note = answer.fallback ? ' (newer revision failed validation; showing the last approved one)' : '';
      say('Layout ' + answer.layout.version + ', revision ' + answer.revision + note + '.');
    }

    async function request(path, body) {
      const options = body === undefined
        ? { headers: { accept: 'application/json' }, credentials: 'same-origin' }
        : { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) };
      const response = await fetch(new URL(path, window.location.origin), { ...options, signal: reader?.signal });
      const answer = await response.json().catch(() => null);
      return { ok: response.ok, status: response.status, answer: answer || {} };
    }

    // One read at a time: a new load replaces the previous one, so repeated reloads keep a single subscription.
    async function load() {
      dispose();
      const mine = generation;
      reader = new AbortController();
      say('Loading saved layout…');
      fail('');
      try {
        const { status, answer } = await request('/api/workspace-layouts/active');
        if (mine !== generation) return answer;
        if (status === 404) { say('Saved layouts are off.'); return { status: 'off' }; }
        if (answer.status === 'active') render(answer);
        else if (answer.status === 'none') say('No saved layout for this workspace.');
        else { say('Built-in views only.'); fail(REASONS[answer.reason] || 'Saved layout unavailable.'); }
        return answer;
      } catch (error) {
        if (mine !== generation) return null;
        say('Built-in views only.');
        fail('Saved layout could not be read.');
        return null;
      }
    }

    async function preview() {
      const mine = generation;
      els.preview.replaceChildren();
      pending = null;
      fail('');
      let layout;
      try { layout = JSON.parse(els.proposal.value); } catch { fail('The proposal is not valid JSON.'); return null; }
      try {
        const { answer } = await request('/api/workspace-layouts/preview', { layout });
        if (mine !== generation) return null;
        if (answer.status !== 'valid') { fail(answer.error || REASONS[answer.reason] || 'The proposal was refused.'); return answer; }
        const list = node('dl', undefined, 'workspace-layout-preview');
        const rows = [['Workspace', answer.layout.workspace], ['Version', answer.layout.version],
          ['Data sources', answer.layout.dataSources.join(', ')], ['Action IDs', answer.layout.actionIds.join(', ') || 'none'],
          ['Panels', answer.layout.components.map(panel => panel.title).join(', ')]];
        if (answer.grantsMissing.length) rows.push(['Not granted', answer.grantsMissing.join(', ')]);
        for (const [term, value] of rows) list.append(node('dt', term), node('dd', value));
        els.preview.append(list);
        if (!answer.grantsMissing.length) {
          pending = { layout: answer.layout, digest: answer.digest };
          const approve = node('button', 'Approve this layout', 'secondary-button');
          approve.type = 'button';
          approve.addEventListener('click', () => { void approveNow(); });
          els.preview.append(approve);
        }
        return answer;
      } catch {
        if (mine === generation) fail('The proposal could not be checked.');
        return null;
      }
    }

    async function approveNow() {
      if (!pending) return null;
      const body = pending;
      pending = null;
      const { status, answer } = await request('/api/workspace-layouts/approve', body).catch(() => ({ answer: {} }));
      if (status === 401) { fail('Sign-in expired. The layout was not saved.'); return answer; }
      if (answer.status !== 'active') { fail(answer.error || REASONS[answer.reason] || 'The layout was not saved.'); return answer; }
      await load();
      return answer;
    }

    async function disable() {
      const { status, answer } = await request('/api/workspace-layouts/disable', {}).catch(() => ({ answer: {} }));
      if (status === 401) { fail('Sign-in expired. The layout is still saved.'); return answer; }
      if (answer.status !== 'none') { fail(REASONS[answer.reason] || 'The layout could not be disabled.'); return answer; }
      await load();
      return answer;
    }

    return { load, dispose, preview, approve: approveNow, disable, get generation() { return generation; } };
  }

  window.GhubWorkspaceLayout = { create };
})();
