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
  const GAME_LABELS = { judgement: 'Judgement', dehla: 'Dehla Pakad' };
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

  const app = window.CardArena;

  function renderHistory(history) {
    const box = el('accountHistory');
    box.textContent = '';
    const recent = (history || []).slice(0, 5);
    if (!recent.length) return;
    const title = document.createElement('p');
    title.className = 'account-history-title';
    title.textContent = 'Recent matches';
    box.appendChild(title);
    for (const m of recent) {
      const row = document.createElement('div');
      row.className = `account-history-row ${m.draw ? 'draw' : m.won ? 'won' : 'lost'}`;
      const left = document.createElement('span');
      left.textContent = `${m.draw ? 'Draw' : m.won ? 'Won' : 'Lost'} · ${GAME_LABELS[m.gameType] || m.gameType}`;
      const right = document.createElement('span');
      const partner = m.partner ? `with ${m.partner}` : '';
      right.textContent = `${m.score ? `${m.score[0]}–${m.score[1]}` : ''} ${partner}`.trim();
      row.append(left, right);
      box.appendChild(row);
    }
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
    setFriendBadges(me ? me.pendingFriendRequests || 0 : 0);
    el('authHint').classList.toggle('hidden', !config.enabled || Boolean(me));
    if (!me) return;

    const name = me.displayName || 'Player';
    el('accountName').textContent = name;
    el('accountAvatar').innerHTML = app.avatarHTML(app.AVATARS[me.avatar] ? me.avatar : app.getAvatar(), 'av-sm');
    el('accountMenuName').textContent = name;
    el('accountMenuEmail').textContent = me.email || '';
    renderStats(me.stats);
    renderHistory(me.history);
  }

  /** The account's saved name/avatar win over this browser's guest profile, but never
   * overwrite a name the player has already typed this visit. */
  function applyProfileToLobby() {
    if (!me) return;
    if (me.displayName) app.setPlayerName(me.displayName, { onlyIfEmpty: true });
    if (me.avatar && app.AVATARS[me.avatar]) app.selectAvatar(me.avatar);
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

  // Save name/avatar to the account whenever the player starts or joins a table.
  document.addEventListener('cardarena:profile', (e) => {
    if (!me) return;
    const { name: displayName, avatar } = e.detail;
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

  function showAuthError(msg, { info = false } = {}) {
    const box = el('authError');
    box.textContent = msg;
    box.classList.toggle('hidden', !msg);
    box.classList.toggle('info', info);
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

  /** `message` is shown in the dialog: an error by default, or a friendly note. */
  function openAuth(message, { info = false } = {}) {
    lastFocus = document.activeElement;
    el('authGoogle').classList.toggle('hidden', !config.google);
    el('authMicrosoft').classList.toggle('hidden', !config.microsoft);
    el('authEmailForm').classList.toggle('hidden', !config.email);
    el('authDivider').classList.toggle('hidden', !(config.email && (config.google || config.microsoft)));
    el('authModal').classList.remove('hidden');
    showStep('choose');
    if (message) showAuthError(message, { info });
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
      handleFriendLink();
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

  // ── Friends & leaderboard ────────────────────────────────────────────────
  // Mutual friendships by friend code; the leaderboard is you + your friends only.

  const ADD_FRIEND_KEY = 'cg_add_friend';
  let friendsData = null;
  let lbGame = 'judgement';
  let friendsPoll = null;
  const toast = (msg) => (typeof showToast === 'function' ? showToast(msg) : undefined);

  function setFriendBadges(count) {
    for (const id of ['friendBadge', 'friendMenuBadge', 'friendTabBadge']) {
      const badge = el(id);
      badge.textContent = count > 9 ? '9+' : String(count);
      badge.classList.toggle('hidden', !count);
    }
  }

  function showFriendsError(msg) {
    const box = el('friendsError');
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }

  function friendItem(f, { sub = '', actions = [], online = null } = {}) {
    const li = document.createElement('li');
    li.className = 'friend-item';
    li.innerHTML = app.avatarHTML(app.AVATARS[f.avatar] ? f.avatar : 'strategist', 'av-sm');
    const body = document.createElement('div');
    body.className = 'friend-body';
    const name = document.createElement('strong');
    name.textContent = f.name;
    body.appendChild(name);
    if (sub) {
      const small = document.createElement('span');
      if (online !== null) {
        const dot = document.createElement('i');
        dot.className = `presence-dot${online ? ' online' : ''}`;
        dot.setAttribute('aria-hidden', 'true');
        small.appendChild(dot);
      }
      small.appendChild(document.createTextNode(sub));
      body.appendChild(small);
    }
    li.appendChild(body);
    const buttons = document.createElement('div');
    buttons.className = 'friend-actions';
    for (const [action, label, style, value] of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn btn-${style || 'ghost'} btn-xs`;
      b.dataset.action = action;
      b.dataset.code = f.code;
      b.dataset.name = f.name;
      if (value) b.dataset.value = value;
      b.textContent = label;
      buttons.appendChild(b);
    }
    li.appendChild(buttons);
    return li;
  }

  function fillList(listId, items, empty) {
    const list = el(listId);
    list.textContent = '';
    if (!items.length && empty) {
      const li = document.createElement('li');
      li.className = 'friend-empty';
      li.textContent = empty;
      list.appendChild(li);
    }
    for (const item of items) list.appendChild(item);
  }

  function record(stats, game) {
    const s = (stats && stats[game]) || { played: 0, won: 0 };
    return { played: s.played || 0, won: s.won || 0, rate: s.played ? Math.round((s.won / s.played) * 100) : 0 };
  }

  function relativeDay(iso) {
    const days = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
    if (!Number.isFinite(days) || days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 30) return `${days} days ago`;
    return 'a while ago';
  }

  function renderLeaderboard() {
    const list = el('leaderboardList');
    list.textContent = '';
    if (!friendsData) return;
    const rows = [{ ...friendsData.me, isMe: true }, ...friendsData.friends]
      .map((p) => ({ ...p, ...record(p.stats, lbGame) }))
      .sort((a, b) => b.won - a.won || b.rate - a.rate || b.played - a.played || a.name.localeCompare(b.name));
    rows.forEach((p, i) => {
      const li = document.createElement('li');
      li.className = `lb-row${p.isMe ? ' me' : ''}${i === 0 && p.won > 0 ? ' top' : ''}`;
      li.innerHTML = `<span class="lb-rank">${i === 0 && p.won > 0 ? '👑' : i + 1}</span>${app.avatarHTML(app.AVATARS[p.avatar] ? p.avatar : 'strategist', 'av-sm')}`;
      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = p.isMe ? `${p.name} (you)` : p.name;
      const stat = document.createElement('span');
      stat.className = 'lb-stat';
      stat.textContent = p.played ? `${p.won} won · ${p.played} played` : 'no matches yet';
      const rate = document.createElement('span');
      rate.className = 'lb-rate';
      rate.textContent = p.played ? `${p.rate}%` : '–';
      li.append(name, stat, rate);
      list.appendChild(li);
    });
    el('leaderboardNote').textContent = friendsData.friends.length
      ? 'Only you and your friends appear here. Ranked by wins, then win rate.'
      : 'Add friends to see how you stack up. Share your friend code from the Friends tab.';
  }

  function renderFriends() {
    if (!friendsData) return;
    const d = friendsData;
    el('myFriendCode').textContent = d.me.code || '······';
    fillList('incomingList', d.incoming.map((f) => friendItem(f, {
      sub: 'wants to be friends',
      actions: [['accept', 'Accept', 'primary'], ['decline', 'Decline']],
    })));
    el('incomingSection').classList.toggle('hidden', !d.incoming.length);
    fillList('friendsList', d.friends.map((f) => {
      const total = Object.values(f.stats || {}).reduce((acc, s) => ({ won: acc.won + (s.won || 0), played: acc.played + (s.played || 0) }), { won: 0, played: 0 });
      return friendItem(f, {
        sub: `${app.presenceText(f.presence)} · ${total.played ? `${total.won} won of ${total.played}` : 'no matches yet'}`,
        online: f.presence && f.presence.online,
        actions: [
          ...(f.presence && f.presence.online && app.canInvite() && f.presence.table !== app.currentTable() ? [['invite', 'Invite', 'secondary']] : []),
          ...(f.presence && f.presence.table && f.presence.table !== app.currentTable() ? [['join', 'Join', 'primary', f.presence.table]] : []),
          ['remove', 'Remove'],
        ],
      });
    }), 'No friends yet. Add someone by their code, or from the players you\'ve played with.');
    fillList('recentList', d.recent.map((f) => friendItem(f, {
      sub: `played ${relativeDay(f.lastPlayed)}`,
      actions: f.status === 'none' ? [['add', 'Add friend', 'secondary']]
        : f.status === 'incoming' ? [['accept', 'Accept', 'primary']]
          : [],
    })).map((li, i) => {
      const status = d.recent[i].status;
      if (status === 'friend' || status === 'requested') {
        const tag = document.createElement('span');
        tag.className = 'friend-status';
        tag.textContent = status === 'friend' ? 'Friends' : 'Requested';
        li.querySelector('.friend-actions').appendChild(tag);
      }
      return li;
    }));
    el('recentSection').classList.toggle('hidden', !d.recent.length);
    fillList('outgoingList', d.outgoing.map((f) => friendItem(f, { sub: 'request sent', actions: [['cancel', 'Cancel']] })));
    el('outgoingSection').classList.toggle('hidden', !d.outgoing.length);
    setFriendBadges(d.incoming.length);
    renderLeaderboard();
  }

  async function loadFriends() {
    try {
      friendsData = await api('GET', '/api/friends');
      showFriendsError('');
      renderFriends();
    } catch (err) {
      showFriendsError(err.message);
    }
  }

  function switchFriendsTab(tab) {
    for (const b of document.querySelectorAll('[data-friends-tab]')) {
      const on = b.dataset.friendsTab === tab;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-selected', String(on));
    }
    el('friendsLeaderboard').hidden = tab !== 'leaderboard';
    el('friendsPanel').hidden = tab !== 'friends';
  }

  function openFriends(tab, prefillCode) {
    if (!me) return openAuth('Sign in to add friends and see the leaderboard.', { info: true });
    switchFriendsTab(tab || ((me.pendingFriendRequests || 0) > 0 ? 'friends' : 'leaderboard'));
    if (prefillCode) el('addFriendCode').value = prefillCode;
    openModal('friendsModal');
    loadFriends();
    // Keep friends' online status fresh while the screen is open.
    clearInterval(friendsPoll);
    friendsPoll = setInterval(() => {
      if (el('friendsModal').classList.contains('hidden')) clearInterval(friendsPoll);
      else loadFriends();
    }, 15000);
  }

  el('btnFriends').addEventListener('click', () => {
    setMenuOpen(false);
    openFriends();
  });
  for (const b of document.querySelectorAll('[data-friends-tab]')) {
    b.addEventListener('click', () => switchFriendsTab(b.dataset.friendsTab));
  }
  for (const b of document.querySelectorAll('[data-lb-game]')) {
    b.addEventListener('click', () => {
      lbGame = b.dataset.lbGame;
      for (const o of document.querySelectorAll('[data-lb-game]')) {
        o.classList.toggle('selected', o === b);
        o.setAttribute('aria-checked', String(o === b));
      }
      renderLeaderboard();
    });
  }

  el('btnCopyFriendLink').addEventListener('click', async () => {
    if (!friendsData || !friendsData.me.code) return;
    const link = `${location.origin}/?friend=${friendsData.me.code}`;
    try {
      await navigator.clipboard.writeText(link);
      toast('Friend link copied. Anyone who opens it can send you a request.');
    } catch (_) {
      toast(`Your friend code is ${friendsData.me.code}`);
    }
  });

  el('addFriendForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = el('addFriendCode');
    const code = input.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      showFriendsError('Friend codes are 6 letters and numbers.');
      input.focus();
      return;
    }
    const btn = el('btnAddFriend');
    btn.disabled = true;
    try {
      const res = await api('POST', '/api/friends/requests', { code });
      friendsData = res;
      input.value = '';
      showFriendsError('');
      renderFriends();
      toast(res.status === 'friend' ? `You and ${res.name} are now friends.` : `Request sent to ${res.name}.`);
    } catch (err) {
      showFriendsError(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  el('friendsPanel').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    const { action, code, name } = b.dataset;
    if (action === 'remove' && !confirm(`Remove ${name} from your friends? You'll each disappear from the other's leaderboard.`)) return;
    b.disabled = true;
    try {
      if (action === 'add') {
        const res = await api('POST', '/api/friends/requests', { code });
        friendsData = res;
        toast(res.status === 'friend' ? `You and ${name} are now friends.` : `Request sent to ${name}.`);
      } else if (action === 'accept') {
        friendsData = await api('POST', `/api/friends/requests/${encodeURIComponent(code)}/accept`);
        toast(`You and ${name} are now friends.`);
      } else if (action === 'decline') {
        friendsData = await api('POST', `/api/friends/requests/${encodeURIComponent(code)}/decline`);
      } else if (action === 'invite') {
        await app.inviteFriend(code, name);
        friendsData = await api('GET', '/api/friends');
      } else if (action === 'join') {
        closeModal('friendsModal');
        app.goToTable(b.dataset.value);
        return;
      } else if (action === 'remove' || action === 'cancel') {
        friendsData = await api('DELETE', `/api/friends/${encodeURIComponent(code)}`);
      }
      showFriendsError('');
      renderFriends();
    } catch (err) {
      showFriendsError(err.message);
      b.disabled = false;
    }
  });

  /** /?friend=CODE (a shared friend link): open "Add a friend" with the code filled in. */
  function handleFriendLink() {
    const params = new URLSearchParams(location.search);
    let code = params.get('friend');
    if (code) {
      params.delete('friend');
      const query = params.toString();
      history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    } else {
      try { code = sessionStorage.getItem(ADD_FRIEND_KEY); } catch (_) { code = null; }
    }
    code = (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (!code) return;
    if (me) {
      try { sessionStorage.removeItem(ADD_FRIEND_KEY); } catch (_) { /* private mode */ }
      openFriends('friends', code);
    } else {
      try { sessionStorage.setItem(ADD_FRIEND_KEY, code); } catch (_) { /* private mode */ }
      openAuth('Sign in to add your friend. It only takes a moment.', { info: true });
    }
  }

  // ── Hooks for the game screens (record line + sign-in nudge at match end) ─

  window.CardArenaAccount = {
    isAvailable: () => Boolean(config.enabled),
    isSignedIn: () => Boolean(me),
    openSignIn: () => openAuth(),
    async getFriends() {
      if (!me) return null;
      try {
        friendsData = await api('GET', '/api/friends');
        setFriendBadges(friendsData.incoming.length);
        return friendsData;
      } catch (_) {
        return null;
      }
    },
    async refresh() {
      try {
        const { user } = await api('GET', '/api/me');
        me = user;
        render();
      } catch (_) {
        /* keep what we had */
      }
      return me;
    },
  };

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
    else handleFriendLink();
  }

  init();
})();
