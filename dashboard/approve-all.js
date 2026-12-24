// "Approve all": lists every waiting issue with a tick box, then approves the ticked ones one by one.
(function () {
  'use strict';
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  };
  const WORDS = {
    closed: 'closed', 'pull-request': 'is a pull request', 'already-approved': 'already approved', parked: 'parked',
    'not-requested': 'no longer asking', changed: 'changed since listed', 'auth-failed': 'GitHub login failed',
    forbidden: 'GitHub refused', unavailable: 'GitHub unavailable',
  };

  async function send(row) {
    try {
      const response = await fetch(new URL('/api/github/approve', window.location.origin), {
        method: 'POST', credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ repo: row.repo, number: row.number, updatedAt: row.updatedAt }),
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.status === 'approved') return { ok: true, word: 'approved' };
      return { ok: false, word: WORDS[body?.reason] || 'failed (' + response.status + ')' };
    } catch {
      return { ok: false, word: 'no answer, check the issue' };
    }
  }

  // rows: [{ repo, number, title, updatedAt }] as listed right now. onDone runs after the last answer.
  function panel(rows, { onDone, onClose }) {
    const box = node('div', undefined, 'colony-approve-all');
    const open = node('button', 'Approve all (' + rows.length + ')', 'colony-approve-open');
    open.type = 'button';
    box.append(open);
    let started = false;
    open.addEventListener('click', () => {
      open.hidden = true;
      const list = node('ul', undefined, 'colony-approve-rows');
      const entries = rows.map(row => {
        const item = node('li');
        const label = node('label');
        const tick = node('input');
        tick.type = 'checkbox';
        tick.checked = true;
        const state = node('b');
        label.append(tick, node('span', row.repo.split('/').pop() + ' #' + row.number + ' ' + row.title), state);
        item.append(label);
        list.append(item);
        return { row, tick, state, item };
      });
      const summary = node('p', undefined, 'meta');
      summary.setAttribute('role', 'status');
      const confirm = node('button', undefined, 'colony-approve-confirm');
      const cancel = node('button', 'Cancel', 'colony-approve-cancel');
      confirm.type = cancel.type = 'button';
      const count = () => {
        const n = entries.filter(entry => entry.tick.checked).length;
        confirm.textContent = 'Approve ' + n + (n === 1 ? ' issue' : ' issues');
        confirm.disabled = n === 0;
      };
      list.addEventListener('change', count);
      count();
      cancel.addEventListener('click', () => {
        box.replaceChildren(open);
        open.hidden = false;
        if (started) onClose();
      });
      confirm.addEventListener('click', async () => {
        if (started) return;
        started = true;
        confirm.hidden = cancel.hidden = true;
        const chosen = entries.filter(entry => entry.tick.checked);
        entries.forEach(entry => { entry.tick.disabled = true; });
        let approved = 0;
        for (const [index, entry] of chosen.entries()) {
          summary.textContent = 'Approving ' + (index + 1) + ' of ' + chosen.length;
          const result = await send(entry.row);
          entry.item.dataset.k = result.ok ? 'ok' : 'no';
          entry.state.textContent = result.word;
          if (result.ok) approved++;
        }
        summary.textContent = approved + ' approved' + (approved < chosen.length ? ', ' + (chosen.length - approved) + ' not (see rows)' : '');
        cancel.textContent = 'Close';
        cancel.hidden = false;
        onDone();
      });
      box.append(list, summary, confirm, cancel);
    });
    return box;
  }

  window.GhubApproveAll = { panel };
})();
