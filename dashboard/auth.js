// Garden Hub remote authentication client. Strict CSP: no inline scripts or form POSTs.
'use strict';

(function main() {
  const form = document.getElementById('auth-form');
  const tokenInput = document.getElementById('auth-token');
  const submitButton = document.getElementById('auth-submit');
  const logoutButton = document.getElementById('auth-logout');
  const openLink = document.getElementById('auth-open-dashboard');
  const statusEl = document.getElementById('auth-status');

  function setStatus(message, tone = '') {
    statusEl.textContent = message;
    if (tone) statusEl.dataset.tone = tone;
    else delete statusEl.dataset.tone;
  }

  function reasonMessage(status, reason) {
    switch (reason) {
      case 'session-expired':
        return 'Your session expired (401). Enter the access token to sign in again.';
      case 'replayed-session':
        return 'This session was signed out and cannot be reused (410). Sign in again.';
      case 'tampered-session':
        return 'The session cookie is invalid (400). Sign in again.';
      case 'invalid-origin':
        return 'Request origin or host is not allowed by this dashboard (403).';
      case 'invalid-credentials':
        return 'Access token was rejected (401). Check the token and try again.';
      case 'missing-session':
        return 'Enter the dashboard access token to start a session.';
      default:
        return status === 503
          ? 'Authentication is not configured on this server (503).'
          : `Request failed (${status}).`;
    }
  }

  function showSignedIn(active) {
    logoutButton.hidden = !active;
    openLink.hidden = !active;
  }

  async function checkSession() {
    try {
      const response = await fetch(new URL('/api/session', window.location.origin), {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body && body.authenticated === true) {
        showSignedIn(true);
        setStatus('Session active. Open the dashboard or sign out below.', 'ok');
        return;
      }
      showSignedIn(false);
      const reason = body && typeof body.reason === 'string' ? body.reason : '';
      const tone = reason && reason !== 'missing-session' ? 'error' : '';
      setStatus(reasonMessage(response.status, reason), tone);
    } catch {
      showSignedIn(false);
      setStatus('Could not reach the dashboard server.', 'error');
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const token = tokenInput.value;
    tokenInput.value = '';
    if (!token) {
      setStatus('Enter an access token before signing in.', 'error');
      return;
    }
    submitButton.disabled = true;
    setStatus('Signing in…');
    try {
      const response = await fetch(new URL('/api/session', window.location.origin), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ token }),
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body && body.authenticated === true) {
        showSignedIn(true);
        setStatus('Signed in. Opening dashboard…', 'ok');
        window.location.assign('/');
        return;
      }
      showSignedIn(false);
      const reason = body && typeof body.reason === 'string' ? body.reason : '';
      setStatus(reasonMessage(response.status, reason), 'error');
    } catch {
      showSignedIn(false);
      setStatus('Could not reach the dashboard server.', 'error');
    } finally {
      submitButton.disabled = false;
    }
  });

  logoutButton.addEventListener('click', async () => {
    logoutButton.disabled = true;
    setStatus('Signing out…');
    try {
      const response = await fetch(new URL('/api/session/logout', window.location.origin), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      const body = await response.json().catch(() => null);
      if (response.ok) {
        showSignedIn(false);
        setStatus('Signed out. Your previous session cookie has been revoked.', 'ok');
        return;
      }
      const reason = body && typeof body.reason === 'string' ? body.reason : '';
      setStatus(reasonMessage(response.status, reason), 'error');
    } catch {
      setStatus('Could not reach the dashboard server.', 'error');
    } finally {
      logoutButton.disabled = false;
    }
  });

  void checkSession();
})();
