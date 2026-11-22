'use strict';

// ─── Optional sign-in: email one-time code, Google, Microsoft ────────────────
// Loaded after client.js. Talks to /api/auth/* and /api/me (server/auth/index.js).
// Guests never see more than a "Sign in" button; nothing here blocks playing.
(() => {
  const el = (id) => document.getElementById(id);

  const OAUTH_ERROR_MESSAGES = {
    cancelled: 'Sign-in was cancelled.',
    expired: 'That sign-in took too long or was started in another tab. Please try again.',
    conflict: 'That email already has a CardArena account. Sign in with an email code for that address instead.',
    failed: "Sign-in didn't work this time. Please try again.",
  };
  const GAME_LABELS = { judgement: 'Judgement', dehla: 'Dehla Pakad', spades: 'Spades' };
  const RESEND_COOLDOWN_S = 30;

  let config = { enabled: false, email: false, google: false, microsoft: false };
  let me = null;
  let pendingEmail = '';
  let resendTimer = null;
  let lastFocus = null;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      // Always JSON: the server refuses state-changing requests without it (CSRF guard).
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }

  // ── Header / profile rendering ───────────────────────────────────────────

  function avatarSrc(id) {
    return (typeof AVATAR_IMG !== 'undefined' && AVATAR_IMG[id]) || AVATAR_IMG.ironman;
  }

  function renderStats(stats) {
    const box = el('accountStats');
    box.textContent = '';
    const rows = Object.entries(stats || {}).filter(([, s]) => s && s.played > 0);
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'account-stats-empty';
      empty.textContent = 'No matches yet. Finish a game to start your record.';
      box.appendChild(empty);
      return;
    }
    for (const [game, s] of rows) {
      const row = document.createElement('div');
      row.className = 'account-stat-row';
      const name = document.createElement('span');
      name.textContent = GAME_LABELS[game] || game;
      const value = document.createElement('span');
      value.textContent = `${s.won} won · ${s.played} played`;
      row.append(name, value);
      box.appendChild(row);
    }
  }

  function render() {
    el('accountArea').classList.toggle('hidden', !config.enabled);
    el('btnSignIn').classList.toggle('hidden', Boolean(me));
    el('accountChipWrap').classList.toggle('hidden', !me);
    el('authHint').classList.toggle('hidden', !config.enabled || Boolean(me));
    if (!me) return;

    const name = me.displayName || 'Player';
    el('accountName').textContent = name;
    el('accountAvatar').src = avatarSrc(me.avatar || 'ironman');
    el('accountMenuName').textContent = name;
    el('accountMenuEmail').textContent = me.email || '';
    renderStats(me.stats);
  }

  /** Puts the saved name/avatar into the lobby, without overwriting anything the
   * player has already typed or picked this visit. */
  function applyProfileToLobby() {
    if (!me) return;
    const nameInput = el('playerName');
    if (nameInput && !nameInput.value.trim() && me.displayName) nameInput.value = me.displayName;
    if (me.avatar) {
      const btn = document.querySelector(`.avatar-btn[data-avatar="${CSS.escape(me.avatar)}"]`);
      const current = document.querySelector('.avatar-btn.selected');
      if (btn && current && current.dataset.avatar === 'ironman') btn.click();
    }
  }

  function setMe(user) {
    me = user;
    render();
    applyProfileToLobby();
  }

  // The Socket.IO connection identifies the player from the session cookie at
  // handshake time, so it has to reconnect to pick up a sign-in or sign-out.
  function refreshSocketIdentity() {
    if (typeof socket === 'undefined' || (typeof myRoomId !== 'undefined' && myRoomId)) return;
    socket.disconnect();
    socket.connect();
  }

  // ── Account menu ─────────────────────────────────────────────────────────

  function setMenuOpen(open) {
    el('accountMenu').classList.toggle('hidden', !open);
    el('btnAccount').setAttribute('aria-expanded', String(open));
  }

  el('btnAccount').addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(el('accountMenu').classList.contains('hidden'));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#accountChipWrap')) setMenuOpen(false);
  });

  el('btnSignOut').addEventListener('click', async () => {
    setMenuOpen(false);
    try {
      await api('POST', '/api/auth/logout');
    } catch (_) {
      /* the cookie is cleared server-side; nothing useful to show */
    }
    setMe(null);
    refreshSocketIdentity();
  });

  el('btnDeleteAccount').addEventListener('click', async () => {
    setMenuOpen(false);
    const ok = confirm('Delete your CardArena account? Your saved name, avatar and match record will be erased. This cannot be undone.');
    if (!ok) return;
    try {
      await api('DELETE', '/api/me');
      setMe(null);
      refreshSocketIdentity();
    } catch (err) {
      alert(err.message);
    }
  });

  // Save name/avatar to the account when the player moves past the Avatar step.
  el('btnStep2Next').addEventListener('click', () => {
    if (!me) return;
    const displayName = el('playerName').value.trim();
    const avatar = document.querySelector('.avatar-btn.selected')?.dataset.avatar;
    if (!displayName || (displayName === me.displayName && avatar === me.avatar)) return;
    api('PATCH', '/api/me', { displayName, avatar })
      .then(({ user }) => {
        me = user;
        render();
      })
      .catch(() => {
        /* not worth interrupting the game flow over */
      });
  });

  // ── Sign-in modal ────────────────────────────────────────────────────────

  function showAuthError(msg) {
    const box = el('authError');
    box.textContent = msg;
    box.classList.toggle('hidden', !msg);
  }

  function setBusy(button, busy, busyLabel) {
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.disabled = busy;
    button.textContent = busy ? busyLabel : button.dataset.label;
  }

  function showStep(step) {
    el('authStepChoose').classList.toggle('hidden', step !== 'choose');
    el('authStepCode').classList.toggle('hidden', step !== 'code');
    showAuthError('');
    setTimeout(() => (step === 'code' ? el('authCode') : el('authEmail')).focus(), 50);
  }

  function openAuth(errorMsg) {
    lastFocus = document.activeElement;
    el('authGoogle').classList.toggle('hidden', !config.google);
    el('authMicrosoft').classList.toggle('hidden', !config.microsoft);
    el('authEmailForm').classList.toggle('hidden', !config.email);
    el('authDivider').classList.toggle('hidden', !(config.email && (config.google || config.microsoft)));
    el('authModal').classList.remove('hidden');
    showStep('choose');
    if (errorMsg) showAuthError(errorMsg);
  }

  function closeAuth() {
    el('authModal').classList.add('hidden');
    clearInterval(resendTimer);
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  el('btnSignIn').addEventListener('click', () => openAuth());
  el('btnSignInHint').addEventListener('click', () => openAuth());
  for (const node of document.querySelectorAll('[data-auth-close]')) node.addEventListener('click', closeAuth);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el('authModal').classList.contains('hidden')) closeAuth();
  });

  function startResendCooldown() {
    const btn = el('authResend');
    let left = RESEND_COOLDOWN_S;
    btn.disabled = true;
    btn.textContent = `Resend code (${left}s)`;
    clearInterval(resendTimer);
    resendTimer = setInterval(() => {
      left -= 1;
      if (left > 0) {
        btn.textContent = `Resend code (${left}s)`;
        return;
      }
      clearInterval(resendTimer);
      btn.disabled = false;
      btn.textContent = 'Resend code';
    }, 1000);
  }

  async function requestCode(email) {
    await api('POST', '/api/auth/email/start', { email });
    pendingEmail = email;
    el('authEmailEcho').textContent = email;
    el('authCode').value = '';
    startResendCooldown();
  }

  el('authEmailForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = el('authEmail').value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showAuthError('Enter a valid email address.');
      el('authEmail').focus();
      return;
    }
    const btn = el('authEmailSubmit');
    setBusy(btn, true, 'Sending…');
    try {
      await requestCode(email);
      showStep('code');
    } catch (err) {
      showAuthError(err.message);
    } finally {
      setBusy(btn, false);
    }
  });

  el('authCode').addEventListener('input', () => {
    const input = el('authCode');
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value.length === 6) el('authCodeForm').requestSubmit();
  });

  el('authCodeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = el('authCode').value.trim();
    if (!/^\d{6}$/.test(code)) {
      showAuthError('Enter the 6-digit code from the email.');
      return;
    }
    const btn = el('authCodeSubmit');
    if (btn.disabled) return;
    setBusy(btn, true, 'Signing in…');
    try {
      const { user } = await api('POST', '/api/auth/email/verify', { email: pendingEmail, code });
      closeAuth();
      setMe(user);
      refreshSocketIdentity();
    } catch (err) {
      showAuthError(err.message);
      el('authCode').select();
    } finally {
      setBusy(btn, false);
    }
  });

  el('authResend').addEventListener('click', async () => {
    showAuthError('');
    try {
      await requestCode(pendingEmail);
      el('authCode').focus();
    } catch (err) {
      showAuthError(err.message);
    }
  });

  el('authChangeEmail').addEventListener('click', () => {
    clearInterval(resendTimer);
    showStep('choose');
  });

  // ── Boot ─────────────────────────────────────────────────────────────────

  async function init() {
    const params = new URLSearchParams(location.search);
    const oauthError = params.get('auth_error');
    if (oauthError) {
      params.delete('auth_error');
      const query = params.toString();
      history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    }

    try {
      config = await api('GET', '/api/auth/config');
    } catch (_) {
      return; // sign-in unavailable: the lobby works exactly as before
    }
    if (!config.enabled) return render();

    try {
      const { user } = await api('GET', '/api/me');
      setMe(user);
    } catch (_) {
      setMe(null);
    }
    if (oauthError) openAuth(OAUTH_ERROR_MESSAGES[oauthError] || OAUTH_ERROR_MESSAGES.failed);
  }

  init();
})();
