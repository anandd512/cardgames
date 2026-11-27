'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// CardArena client
//   Screens: home (#lobby) · invite (#joinScreen) · table lobby (#waitingRoom)
//            · game table (#gameTable desktop / #mobileGame phone)
// ═══════════════════════════════════════════════════════════════════════════

const socket = io();

let myRoomId = null;
let mySeat = null;
let amSpectator = false;
let lastState = null;
let selectedGame = 'judgement';
let selectedAvatar = 'strategist';
let selectedRounds = 7;
let selectedTurnSeconds = 30;
let lastTrick = null;          // { round, cards: [{seat, card}], winner }
let liftedCardId = null;       // touch: first tap lifts a card, second tap plays it
let warnedDeadline = null;     // so the 5-second warning fires once per turn
let dealAnimating = false;
let readySent = false;

// ─── Constants ──────────────────────────────────────────────────────────────
const AVATARS = {
  strategist: { emoji: '👩🏽', label: 'The Strategist', bg: '#db2777' },
  bluffer:    { emoji: '🧔🏽', label: 'The Bluffer',    bg: '#0f766e' },
  shark:      { emoji: '👩🏾‍🦱', label: 'The Shark',      bg: '#7c3aed' },
  veteran:    { emoji: '👨🏻‍🦳', label: 'The Veteran',    bg: '#334155' },
  rookie:     { emoji: '👱🏽‍♀️', label: 'The Rookie',     bg: '#0891b2' },
  joker:      { emoji: '🧑🏿', label: 'The Joker',      bg: '#ca8a04' },
  captain:    { emoji: '👳🏽‍♂️', label: 'The Captain',    bg: '#ea580c' },
  calculator: { emoji: '🧕🏽', label: 'The Calculator', bg: '#16a34a' },
  closer:     { emoji: '👨🏾‍🦲', label: 'The Closer',     bg: '#b45309' },
  wildcard:   { emoji: '👩🏻‍🦰', label: 'The Wildcard',   bg: '#be123c' },
  lucky:      { emoji: '🧑🏽‍🦱', label: 'The Lucky One',  bg: '#2563eb' },
  dealer:     { emoji: '👨🏽', label: 'The Dealer',     bg: '#64748b' },
};
const DEFAULT_AVATAR = 'strategist';

const GAME_NAMES = { judgement: 'Judgement', dehla: 'Dehla Pakad' };
const GAME_ICONS = { judgement: '⚖️', dehla: '🔟' };
const SUIT_SYMBOLS = { spades: '♠', hearts: '♥', diamonds: '♦', clubs: '♣' };
const SUIT_NAMES = { spades: 'Spades', hearts: 'Hearts', diamonds: 'Diamonds', clubs: 'Clubs' };
const SUIT_SINGULAR = { spades: 'Spade', hearts: 'Heart', diamonds: 'Diamond', clubs: 'Club' };
const RANK_NAMES = { A: 'Ace', K: 'King', Q: 'Queen', J: 'Jack' };
const RANK_VALUES = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13, A: 14 };
const RED_SUITS = new Set(['hearts', 'diamonds']);
const SEAT_LABELS = ['South', 'West', 'North', 'East'];
const REACTIONS = { laugh: '😂', cry: '😢', well_played: '👏', angry: '😠', waiting: '⏳', fire: '🔥' };
const PHRASES = {
  nice: 'Nice one!',
  thanks: 'Thanks, partner!',
  sorry: 'Sorry, partner',
  oops: 'Oops 😅',
  hurry: 'Your turn! ⏳',
  gg: 'Good game 🤝',
};

const RULES = {
  judgement: {
    summary: 'Two teams of two. Bid on how many tricks your team can take, call trump if your team bids highest, then take enough tricks to hit your target.',
    goal: 'Win more rounds than the other team. A round is won by reaching your trick target first.',
    steps: [
      'Partners sit opposite each other. Everyone gets 13 cards.',
      '<strong>Bid.</strong> Each player bids how many of the 13 tricks they think their team can take, from 6 to 13.',
      '<strong>Trump.</strong> Partners\' bids are added up. The team with the higher total wins the bid, and its higher bidder picks the trump suit.',
      '<strong>Targets.</strong> The bid winners must take as many tricks as their higher bid (not the total). The other team must take the rest: 14 minus that number.',
      '<strong>Play.</strong> The trump picker leads first. Follow the suit that was led if you can; if you can\'t, play anything, including trump.',
      '<strong>Tricks.</strong> The highest trump wins the trick. With no trump in it, the highest card of the led suit wins. The winner leads next.',
      'The round ends as soon as a team reaches its target.',
    ],
    winning: 'Win more than half the rounds (4 of 7, for example) and the match is yours.',
    details: [
      'Tied bid totals go to the team whose player bid first that round.',
      'If partners bid the same, the later bidder picks trump.',
      'Out of time? A bid becomes 6, trump becomes Spades, and a card is played for you.',
    ],
  },
  dehla: {
    summary: 'Two teams of two, no bidding. Capture the tricks that contain the four 10s (dehlas).',
    goal: 'Win a round by capturing at least three of the four 10s.',
    steps: [
      'Partners sit opposite each other. Everyone gets 13 cards.',
      'The player to the dealer\'s right leads. Follow the suit that was led if you can.',
      '<strong>Trump appears mid-round.</strong> There\'s no trump at the start. The first time someone can\'t follow suit, the suit they play becomes trump for the rest of the round.',
      'If another player in that same trick also can\'t follow and plays a different suit, their suit becomes trump instead.',
      'The highest trump wins a trick. With no trump in it, the highest card of the led suit wins. The winner leads next.',
      'Any 10s in a trick go to the team that wins it.',
    ],
    winning: 'Capture 3 or 4 tens to win the round (2–2 is a draw). The team that wins the most rounds takes the match.',
    details: [
      'Out of time? A card is played for you.',
    ],
  },
};

// ─── DOM helpers ────────────────────────────────────────────────────────────
const isMobile = ('ontouchstart' in window || navigator.maxTouchPoints > 0) && window.innerWidth <= 768;
const isTouch = window.matchMedia('(hover: none)').matches;
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
if (isMobile) document.body.classList.add('is-mobile');

/** Game-table elements exist twice (desktop + phone); `$` picks the visible one. */
const $ = (id) => {
  if (isMobile) {
    const el = document.getElementById(`m-${id}`);
    if (el) return el;
  }
  return document.getElementById(id);
};
const byId = (id) => document.getElementById(id);

const screens = {
  lobby: byId('lobby'),
  joinScreen: byId('joinScreen'),
  waitingRoom: byId('waitingRoom'),
  gameTable: byId('gameTable'),
  mobileGame: byId('mobileGame'),
};

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function avatarHTML(id, sizeClass = '') {
  const a = AVATARS[id] || AVATARS[DEFAULT_AVATAR];
  return `<span class="av ${sizeClass}" style="--av-bg:${a.bg}" role="img" aria-label="${a.label}">${a.emoji}</span>`;
}

function suitHTML(suit, withName = false) {
  if (!suit) return '';
  const cls = RED_SUITS.has(suit) ? 'suit-red' : 'suit-black';
  return `<span class="${cls}">${SUIT_SYMBOLS[suit]}</span>${withName ? ` ${SUIT_NAMES[suit]}` : ''}`;
}

function cardName(card) {
  return `${RANK_NAMES[card.rank] || card.rank} of ${SUIT_NAMES[card.suit]}`;
}

function showScreen(name) {
  const effective = (name === 'gameTable' && isMobile) ? 'mobileGame' : name;
  for (const [key, el] of Object.entries(screens)) {
    if (el) el.classList.toggle('active', key === effective);
  }
  window.scrollTo(0, 0);
}

function activeScreen() {
  return Object.keys(screens).find((k) => screens[k] && screens[k].classList.contains('active'));
}

// ─── Toasts ─────────────────────────────────────────────────────────────────
let toastTimer = null;
function showToast(msg, duration = 2600) {
  const el = byId('toast');
  if (!el || !msg) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function showError(id, msg) {
  const el = byId(id);
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function hideError(id) {
  const el = byId(id);
  if (el) el.classList.add('hidden');
}

// ─── Modals (focus handling + Escape) ───────────────────────────────────────
const modalReturnFocus = new Map();

function openModal(id) {
  const modal = byId(id);
  if (!modal) return;
  if (modal.classList.contains('hidden')) modalReturnFocus.set(id, document.activeElement);
  modal.classList.remove('hidden');
  const focusable = modal.querySelector('[data-autofocus], button:not([disabled]), [href], input');
  if (focusable) setTimeout(() => focusable.focus({ preventScroll: true }), 30);
}

function closeModal(id) {
  const modal = byId(id);
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  const back = modalReturnFocus.get(id);
  if (back && back.focus && document.contains(back)) back.focus({ preventScroll: true });
  modalReturnFocus.delete(id);
}

for (const el of document.querySelectorAll('[data-close-modal]')) {
  el.addEventListener('click', () => closeModal(el.closest('.modal').id));
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const id of ['lastTrickModal', 'rulesModal', 'settingsModal']) closeModal(id);
  hideReactionPicker();
});

// ═══════════════════════════════════════════════════════════ PREFERENCES
const SETTINGS_KEY = 'cg_settings';
const settings = { music: false, sfx: true, vibrate: true, felt: 'green', back: 'indigo' };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
} catch (_) { /* defaults */ }

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) { /* private mode */ }
}

function applySettings() {
  document.body.dataset.felt = settings.felt;
  document.body.dataset.back = settings.back;
  byId('setMusic').checked = settings.music;
  byId('setSfx').checked = settings.sfx;
  byId('setVibrate').checked = settings.vibrate;
  for (const [pickerId, key] of [['feltPicker', 'felt'], ['backPicker', 'back']]) {
    for (const b of byId(pickerId).querySelectorAll('[data-value]')) {
      const on = b.dataset.value === settings[key];
      b.classList.toggle('selected', on);
      b.setAttribute('aria-checked', String(on));
    }
  }
  if (settings.music) Music.start();
  else Music.stop();
}

byId('setMusic').addEventListener('change', (e) => { settings.music = e.target.checked; unlockAudio(); saveSettings(); applySettings(); });
byId('setSfx').addEventListener('change', (e) => { settings.sfx = e.target.checked; saveSettings(); });
byId('setVibrate').addEventListener('change', (e) => {
  settings.vibrate = e.target.checked;
  saveSettings();
  if (settings.vibrate) vibrate(30);
});
for (const [pickerId, key] of [['feltPicker', 'felt'], ['backPicker', 'back']]) {
  byId(pickerId).addEventListener('click', (e) => {
    const b = e.target.closest('[data-value]');
    if (!b) return;
    settings[key] = b.dataset.value;
    saveSettings();
    applySettings();
  });
}
for (const b of document.querySelectorAll('[data-open-settings]')) {
  b.addEventListener('click', () => openModal('settingsModal'));
}

function vibrate(pattern) {
  if (settings.vibrate && navigator.vibrate) {
    try { navigator.vibrate(pattern); } catch (_) { /* unsupported */ }
  }
}

// ═══════════════════════════════════════════════════════════════ AUDIO
let audioCtx = null;
let sfxGain = null;
let musicGain = null;

function ensureAudio() {
  if (audioCtx) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  audioCtx = new Ctx();
  sfxGain = audioCtx.createGain();
  sfxGain.gain.value = 0.32;
  sfxGain.connect(audioCtx.destination);
  musicGain = audioCtx.createGain();
  musicGain.gain.value = 0.0;
  const lowpass = audioCtx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 1400;
  musicGain.connect(lowpass);
  lowpass.connect(audioCtx.destination);
}

function unlockAudio() {
  ensureAudio();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (settings.music) Music.start();
}

function tone({ freq, type = 'sine', duration = 0.12, vol = 0.2, when = 0, attack = 0.02, out = null }) {
  if (!audioCtx || audioCtx.state !== 'running') return;
  const t0 = audioCtx.currentTime + when;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(gain);
  gain.connect(out || sfxGain);
  osc.start(t0);
  osc.stop(t0 + duration + 0.05);
}

function playSfx(name) {
  if (!settings.sfx) return;
  switch (name) {
    case 'click': tone({ freq: 680, type: 'triangle', duration: 0.05, vol: 0.06 }); break;
    case 'cardSelf':
      tone({ freq: 410, type: 'triangle', duration: 0.08, vol: 0.12 });
      tone({ freq: 520, type: 'triangle', duration: 0.09, vol: 0.09, when: 0.05 });
      break;
    case 'cardOther': tone({ freq: 300, type: 'triangle', duration: 0.07, vol: 0.09 }); break;
    case 'yourTurn':
      tone({ freq: 660, type: 'sine', duration: 0.16, vol: 0.12 });
      tone({ freq: 880, type: 'sine', duration: 0.2, vol: 0.1, when: 0.1 });
      break;
    case 'warning':
      tone({ freq: 520, type: 'square', duration: 0.08, vol: 0.06 });
      tone({ freq: 520, type: 'square', duration: 0.08, vol: 0.06, when: 0.16 });
      break;
    case 'start':
      tone({ freq: 392, type: 'triangle', duration: 0.14, vol: 0.1 });
      tone({ freq: 523, type: 'triangle', duration: 0.16, vol: 0.09, when: 0.08 });
      tone({ freq: 659, type: 'triangle', duration: 0.18, vol: 0.08, when: 0.15 });
      break;
    case 'trickWin':
      tone({ freq: 350, type: 'triangle', duration: 0.09, vol: 0.1 });
      tone({ freq: 587, type: 'triangle', duration: 0.12, vol: 0.09, when: 0.07 });
      break;
    case 'roundOver':
      tone({ freq: 523, type: 'sine', duration: 0.12, vol: 0.11 });
      tone({ freq: 440, type: 'sine', duration: 0.16, vol: 0.09, when: 0.12 });
      break;
    case 'gameOver':
      tone({ freq: 392, type: 'triangle', duration: 0.18, vol: 0.11 });
      tone({ freq: 523, type: 'triangle', duration: 0.2, vol: 0.11, when: 0.12 });
      tone({ freq: 784, type: 'triangle', duration: 0.26, vol: 0.1, when: 0.23 });
      break;
    case 'reaction': tone({ freq: 760, type: 'sine', duration: 0.06, vol: 0.05 }); break;
    default: break;
  }
}

/** Gentle generative ambience: slow, soft chords. Off by default (Table settings). */
const Music = {
  timer: null,
  step: 0,
  chords: [
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
    [196.0, 246.94, 293.66],
    [164.81, 207.65, 246.94],
  ],
  start() {
    ensureAudio();
    if (!audioCtx || this.timer) return;
    musicGain.gain.cancelScheduledValues(audioCtx.currentTime);
    musicGain.gain.linearRampToValueAtTime(0.05, audioCtx.currentTime + 2);
    const play = () => {
      const chord = this.chords[this.step % this.chords.length];
      for (const f of chord) tone({ freq: f, type: 'sine', duration: 4.6, vol: 0.5, attack: 1.4, out: musicGain });
      const sparkle = chord[(this.step * 2) % chord.length] * 2;
      tone({ freq: sparkle, type: 'triangle', duration: 1.6, vol: 0.18, when: 1.2, attack: 0.3, out: musicGain });
      this.step++;
    };
    play();
    this.timer = setInterval(play, 4200);
  },
  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (audioCtx && musicGain) {
      musicGain.gain.cancelScheduledValues(audioCtx.currentTime);
      musicGain.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.6);
    }
  },
};

document.addEventListener('pointerdown', unlockAudio, { once: true });
document.addEventListener('keydown', unlockAudio, { once: true });
document.addEventListener('click', (e) => {
  if (e.target.closest('.btn, .reaction-btn, .phrase-btn, .bid-chip, .trump-option, .game-option, .avatar-btn')) playSfx('click');
});

// ═══════════════════════════════════════════════════════════════ PROFILE
const PROFILE_KEY = 'cg_profile';

function loadProfile() {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
    return { name: typeof p.name === 'string' ? p.name : '', avatar: AVATARS[p.avatar] ? p.avatar : DEFAULT_AVATAR };
  } catch (_) {
    return { name: '', avatar: DEFAULT_AVATAR };
  }
}

function saveProfile(name, avatar) {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify({ name, avatar })); } catch (_) { /* private mode */ }
  document.dispatchEvent(new CustomEvent('cardarena:profile', { detail: { name, avatar } }));
}

function renderAvatarPicker(container) {
  container.innerHTML = Object.entries(AVATARS).map(([id, a]) => `
    <button type="button" class="avatar-btn" role="radio" aria-checked="false" data-avatar="${id}" aria-label="${a.label}" title="${a.label}">
      <span class="av av-md" style="--av-bg:${a.bg}" aria-hidden="true">${a.emoji}</span>
    </button>`).join('');
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.avatar-btn');
    if (btn) selectAvatar(btn.dataset.avatar);
  });
  container.addEventListener('keydown', (e) => {
    if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const ids = Object.keys(AVATARS);
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = ids[(ids.indexOf(selectedAvatar) + step + ids.length) % ids.length];
    selectAvatar(next);
    container.querySelector(`[data-avatar="${next}"]`).focus();
    e.preventDefault();
  });
}

function selectAvatar(id) {
  if (!AVATARS[id]) return;
  selectedAvatar = id;
  for (const btn of document.querySelectorAll('.avatar-btn')) {
    const on = btn.dataset.avatar === id;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-checked', String(on));
    btn.tabIndex = on ? 0 : -1;
  }
}

function setPlayerName(name, { onlyIfEmpty = false } = {}) {
  for (const input of [byId('playerName'), byId('joinName')]) {
    if (onlyIfEmpty && input.value.trim()) continue;
    input.value = name;
  }
}

/** Validates the name in `inputId`; shows the inline error and returns null if empty. */
function readName(inputId, errorId) {
  const input = byId(inputId);
  const name = input.value.trim();
  byId(errorId).classList.toggle('hidden', Boolean(name));
  input.classList.toggle('input-error', !name);
  if (!name) {
    input.focus();
    return null;
  }
  setPlayerName(name);
  saveProfile(name, selectedAvatar);
  return name;
}

for (const id of ['playerName', 'joinName']) {
  byId(id).addEventListener('input', (e) => {
    e.target.classList.remove('input-error');
    byId(id === 'playerName' ? 'nameError' : 'joinNameError').classList.add('hidden');
  });
}

renderAvatarPicker(byId('avatarPicker'));
renderAvatarPicker(byId('joinAvatarPicker'));
{
  const p = loadProfile();
  setPlayerName(p.name);
  selectAvatar(p.avatar);
}

// Exposed for account.js (signed-in profile) — no other globals are relied on.
window.CardArena = {
  AVATARS,
  avatarHTML,
  selectAvatar,
  setPlayerName,
  getAvatar: () => selectedAvatar,
  // Friends screen hooks (defined further down; called only after load)
  canInvite: () => canInviteFromHere(),
  inviteFriend: (code, name) => inviteFriend(code, name),
  goToTable: (code) => goToTable(code),
  presenceText: (p) => presenceText(p),
  currentTable: () => myRoomId,
};

// ═══════════════════════════════════════════════════════════════ HOME
function segmented(containerId, onChange) {
  const box = byId(containerId);
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-value]');
    if (!b) return;
    for (const other of box.querySelectorAll('[data-value]')) {
      const on = other === b;
      other.classList.toggle('selected', on);
      other.setAttribute('aria-checked', String(on));
    }
    onChange(b.dataset.value);
  });
}

function updateLengthHelp() {
  const n = selectedRounds;
  byId('lengthHelp').textContent = selectedGame === 'judgement'
    ? `${n} rounds. First team to win ${Math.floor(n / 2) + 1} takes the match.`
    : `${n} rounds. The team that wins the most rounds takes the match.`;
}

segmented('lengthPicker', (v) => { selectedRounds = Number(v); updateLengthHelp(); });
segmented('timerPicker', (v) => { selectedTurnSeconds = Number(v); });

for (const option of document.querySelectorAll('.game-option')) {
  option.addEventListener('click', () => {
    selectedGame = option.dataset.game;
    for (const o of document.querySelectorAll('.game-option')) {
      const on = o === option;
      o.classList.toggle('selected', on);
      o.setAttribute('aria-checked', String(on));
    }
    byId('btnHowToPlay').textContent = `How to play ${GAME_NAMES[selectedGame]}`;
    updateLengthHelp();
  });
}
byId('btnHowToPlay').addEventListener('click', () => openRules(selectedGame));
updateLengthHelp();

byId('btnCreate').addEventListener('click', () => {
  const playerName = readName('playerName', 'nameError');
  if (!playerName) return;
  socket.emit('createRoom', {
    playerName, gameType: selectedGame, totalRounds: selectedRounds, avatar: selectedAvatar, turnSeconds: selectedTurnSeconds,
  }, (res) => {
    if (res.error) return showError('lobbyError', res.error);
    hideError('lobbyError');
    enterRoom(res.roomId, res.seat, false);
  });
});

byId('btnPractice').addEventListener('click', () => {
  const playerName = readName('playerName', 'nameError');
  if (!playerName) return;
  socket.emit('createRoom', {
    playerName, gameType: selectedGame, totalRounds: selectedRounds, avatar: selectedAvatar, turnSeconds: selectedTurnSeconds, practice: true,
  }, (res) => {
    if (res.error) return showError('lobbyError', res.error);
    hideError('lobbyError');
    enterRoom(res.roomId, res.seat, false);
  });
});

byId('btnSimulate').addEventListener('click', () => {
  socket.emit('startSimulation', { gameType: selectedGame, totalRounds: selectedRounds }, (res) => {
    if (res.error) return showError('lobbyError', res.error);
    hideError('lobbyError');
    enterRoom(res.roomId, null, true);
  });
});

function readJoinCode() {
  const code = byId('joinCode').value.trim().toUpperCase();
  if (code.length < 4) {
    showError('lobbyError', 'Enter the table code your friend shared (6 letters and numbers).');
    byId('joinCode').focus();
    return null;
  }
  return code;
}

byId('btnJoin').addEventListener('click', () => {
  const code = readJoinCode();
  if (!code) return;
  const playerName = readName('playerName', 'nameError');
  if (!playerName) return;
  socket.emit('joinRoom', { roomId: code, playerName, avatar: selectedAvatar }, (res) => {
    if (res.error) return showError('lobbyError', res.error);
    hideError('lobbyError');
    enterRoom(res.roomId, res.seat, false);
  });
});

byId('btnWatch').addEventListener('click', () => {
  const code = readJoinCode();
  if (!code) return;
  watchTable(code, 'lobbyError');
});

byId('joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('btnJoin').click(); });
byId('playerName').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('btnCreate').click(); });

function watchTable(code, errorId) {
  socket.emit('watchRoom', { roomId: code }, (res) => {
    if (res.error) return showError(errorId, res.error);
    hideError(errorId);
    enterRoom(res.roomId, null, true);
  });
}

// ═══════════════════════════════════════════════════════════ INVITE / JOIN
let joinCode = null;

async function showJoinScreen(code) {
  joinCode = code;
  showScreen('joinScreen');
  const title = byId('joinTitle');
  const meta = byId('joinMeta');
  const form = byId('joinForm');
  const watch = byId('btnJoinWatch');
  form.classList.add('hidden');
  watch.classList.add('hidden');
  hideError('joinError');

  let room;
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
    room = res.ok ? await res.json() : null;
  } catch (_) {
    room = null;
  }
  if (!room) {
    byId('joinEyebrow').textContent = `Table ${code}`;
    title.textContent = 'This table has closed';
    meta.textContent = 'The game may have finished, or the code is wrong. Ask your friend for a new link.';
    return;
  }

  const host = room.hostName ? `${room.hostName}'s` : 'This';
  const game = GAME_NAMES[room.gameType] || 'Card game';
  const details = `${game} · ${plural(room.totalRounds, 'round')} · ${room.turnSeconds}s turns`;
  byId('joinEyebrow').textContent = "You're invited";
  if (room.status === 'waiting' && room.openSeats > 0) {
    title.textContent = `Join ${host} table`;
    meta.textContent = `${details} · ${plural(room.openSeats, 'seat')} open`;
    form.classList.remove('hidden');
    watch.classList.remove('hidden');
    byId('joinName').focus();
    // Accepted a friend's invite: take the seat straight away if we know your name.
    // The signed-in name can arrive a moment after the page loads, so wait briefly for it.
    const params = new URLSearchParams(location.search);
    if (params.get('autojoin') === '1') {
      history.replaceState(null, '', location.pathname);
      const started = Date.now();
      const tryJoin = () => {
        if (activeScreen() !== 'joinScreen') return;
        if (byId('joinName').value.trim()) byId('btnJoinTable').click();
        else if (Date.now() - started < 4000) setTimeout(tryJoin, 200);
      };
      tryJoin();
    }
  } else if (room.status === 'over') {
    title.textContent = `${host} game has finished`;
    meta.textContent = details;
  } else {
    title.textContent = room.status === 'waiting' ? `${host} table is full` : `${host} game is under way`;
    meta.textContent = `${details}. You can watch.`;
    watch.classList.remove('hidden');
  }
}

byId('btnJoinTable').addEventListener('click', () => {
  const playerName = readName('joinName', 'joinNameError');
  if (!playerName) return;
  socket.emit('joinRoom', { roomId: joinCode, playerName, avatar: selectedAvatar }, (res) => {
    if (res.error) {
      showError('joinError', res.error);
      byId('btnJoinWatch').classList.remove('hidden');
      return;
    }
    enterRoom(res.roomId, res.seat, false);
  });
});
byId('joinName').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('btnJoinTable').click(); });
byId('btnJoinWatch').addEventListener('click', () => watchTable(joinCode, 'joinError'));

// ═══════════════════════════════════════════════════════════ ROOM SESSION
function persistSession(name) {
  try {
    sessionStorage.setItem('cg_room', myRoomId || '');
    sessionStorage.setItem('cg_name', name || '');
  } catch (_) { /* private mode */ }
}

function clearSession() {
  try {
    sessionStorage.removeItem('cg_room');
    sessionStorage.removeItem('cg_name');
  } catch (_) { /* private mode */ }
}

function enterRoom(roomId, seat, spectator) {
  myRoomId = roomId;
  mySeat = spectator ? null : seat;
  amSpectator = Boolean(spectator);
  lastState = null;
  lastTrick = null;
  readySent = false;
  if (!spectator) persistSession(byId('playerName').value.trim() || byId('joinName').value.trim());
  history.replaceState(null, '', `/t/${roomId}`);
  byId('spectatorPill').classList.toggle('hidden', !spectator);
  closeModal('gameOverModal');
  // The first gameState decides between the table lobby and the game table.
  showScreen('waitingRoom');
}

/** Really leave: tell the server (so no AI-held seat waits for us), forget the session. */
function leaveTable({ confirmFirst } = {}) {
  if (confirmFirst && !amSpectator && lastState && lastState.phase !== 'waiting' && lastState.phase !== 'game_over') {
    if (!confirm('Leave the table? An AI player will take over your seat.')) return;
  }
  clearSession();
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    location.href = '/';
  };
  socket.emit('leaveRoom', {}, go);
  setTimeout(go, 800);
}

byId('btnLeaveWaiting').addEventListener('click', () => leaveTable());
byId('btnLeaveGame').addEventListener('click', () => leaveTable({ confirmFirst: true }));
byId('m-btnLeaveGame').addEventListener('click', () => leaveTable({ confirmFirst: true }));

// ═══════════════════════════════════════════════════════════ TABLE LOBBY
function visualDir(seat) {
  const ref = mySeat !== null ? mySeat : 0;
  return SEAT_LABELS[(seat - ref + 4) % 4];
}

function seatAtDir(dir) {
  const ref = mySeat !== null ? mySeat : 0;
  return (ref + SEAT_LABELS.indexOf(dir)) % 4;
}

function myTeam() {
  return mySeat === null ? 0 : mySeat % 2;
}

/** "You & Meera" for your team, "Kabir & Zoya" for theirs. */
function teamName(state, team) {
  const names = [team, team + 2].map((s) => {
    const p = state.players[s];
    if (s === mySeat) return 'You';
    return p ? p.name : 'Open seat';
  });
  if (names[1] === 'You') names.reverse();
  return `${names[0]} & ${names[1]}`;
}

function inviteURL() {
  return `${location.origin}/t/${myRoomId}`;
}

function renderWaitingRoom(state) {
  const host = state.hostSeat !== null ? state.players[state.hostSeat] : null;
  const iAmHost = state.hostSeat !== null && state.hostSeat === mySeat;
  const open = state.players.filter((p) => p === null).length;
  const game = GAME_NAMES[state.gameType];

  byId('tlTitle').textContent = iAmHost ? 'Your table' : `${host ? host.name : 'The'}'s table`;
  byId('tlMeta').textContent = `${game} · ${plural(state.totalRounds, 'round')} · ${state.turnSeconds}s turns`;
  byId('waitingCenterIcon').textContent = GAME_ICONS[state.gameType];
  byId('displayRoomCode').textContent = myRoomId;
  byId('inviteLink').value = inviteURL();
  byId('btnWhatsApp').href = `https://wa.me/?text=${encodeURIComponent(`Join my ${game} table on CardArena: ${inviteURL()}`)}`;
  byId('btnShare').classList.toggle('hidden', !navigator.share);
  byId('inviteCard').classList.toggle('hidden', open === 0 && !iAmHost);

  for (const tile of document.querySelectorAll('.seat-tile')) {
    const seat = seatAtDir(tile.dataset.pos);
    const p = state.players[seat];
    const sameTeam = seat % 2 === myTeam();
    tile.className = `seat-tile seat-pos-${tile.dataset.pos.toLowerCase()} ${sameTeam ? 'team-mine' : 'team-theirs'}${p ? '' : ' empty'}`;
    if (!p) {
      const canSit = !amSpectator && mySeat !== null;
      tile.innerHTML = `
        <div class="seat-empty-icon" aria-hidden="true">+</div>
        <div class="seat-name">Open seat</div>
        <div class="seat-actions">
          ${canSit ? `<button class="btn btn-ghost btn-xs" type="button" data-sit="${seat}">Sit here</button>` : ''}
          ${iAmHost ? `<button class="btn btn-secondary btn-xs" type="button" data-addbot="${seat}">Add AI</button>` : ''}
        </div>`;
      continue;
    }
    const badges = [
      seat === mySeat ? '<span class="tag tag-you">You</span>' : '',
      seat === state.hostSeat ? '<span class="tag tag-host">Host</span>' : '',
      p.isBot ? '<span class="tag tag-ai">AI</span>' : '',
      seat === (mySeat + 2) % 4 && mySeat !== null ? '<span class="tag tag-partner">Partner</span>' : '',
    ].join('');
    tile.innerHTML = `
      ${avatarHTML(p.avatar, 'av-lg')}
      <div class="seat-name">${escapeHTML(p.name)}</div>
      <div class="seat-badges">${badges}</div>
      ${iAmHost && p.isBot ? `<div class="seat-actions"><button class="btn btn-ghost btn-xs" type="button" data-removebot="${seat}">Remove</button></div>` : ''}`;
  }

  const partner = mySeat !== null ? state.players[(mySeat + 2) % 4] : null;
  byId('teamNote').textContent = mySeat === null
    ? 'Partners sit opposite each other.'
    : partner ? `${partner.name} is your partner (opposite you).` : 'Whoever sits opposite you is your partner.';

  const fill = byId('btnFillBots');
  const start = byId('btnStartGame');
  fill.classList.toggle('hidden', !iAmHost || open === 0);
  start.classList.toggle('hidden', !iAmHost);
  start.disabled = open > 0;
  let status;
  if (amSpectator) status = 'You\'re watching. The game starts when the host is ready.';
  else if (iAmHost) status = open > 0 ? `Waiting for friends: ${plural(open, 'seat')} open. Share the link, or add AI players.` : 'Everyone\'s here. Start when you\'re ready.';
  else status = `Waiting for ${host ? host.name : 'the host'} to start the game.`;
  byId('tlStatus').textContent = status;
}

byId('waitingRoom').addEventListener('click', (e) => {
  const sit = e.target.closest('[data-sit]');
  const add = e.target.closest('[data-addbot]');
  const remove = e.target.closest('[data-removebot]');
  const done = (res) => {
    if (res && res.error) showError('waitingError', res.error);
    else hideError('waitingError');
  };
  if (sit) socket.emit('changeSeat', { seat: Number(sit.dataset.sit) }, (res) => {
    if (res && res.ok) mySeat = res.seat;
    done(res);
    if (lastState) renderWaitingRoom(lastState);
  });
  if (add) socket.emit('addBot', { seat: Number(add.dataset.addbot) }, done);
  if (remove) socket.emit('removeBot', { seat: Number(remove.dataset.removebot) }, done);
});

byId('btnFillBots').addEventListener('click', () => socket.emit('fillBots', {}, (res) => res && res.error && showError('waitingError', res.error)));
byId('btnStartGame').addEventListener('click', () => socket.emit('startGame', {}, (res) => res && res.error && showError('waitingError', res.error)));

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch (_) {
    showToast(`Copy this: ${text}`, 5000);
  }
}

byId('btnCopyLink').addEventListener('click', () => copyText(inviteURL(), 'Invite link copied. Paste it in your group chat.'));
byId('inviteLink').addEventListener('focus', (e) => e.target.select());
byId('btnShare').addEventListener('click', () => {
  navigator.share({ title: 'CardArena', text: `Join my ${GAME_NAMES[selectedGame]} table on CardArena`, url: inviteURL() }).catch(() => {});
});

let qrLibrary = null;
function loadQRLibrary() {
  if (!qrLibrary) {
    qrLibrary = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';
      s.onload = () => resolve(window.qrcode);
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  return qrLibrary;
}

byId('btnShowQR').addEventListener('click', async () => {
  const box = byId('inviteQR');
  const btn = byId('btnShowQR');
  const show = box.classList.contains('hidden');
  box.classList.toggle('hidden', !show);
  btn.setAttribute('aria-expanded', String(show));
  btn.textContent = show ? 'Hide QR code' : 'QR code';
  if (!show) return;
  try {
    const qrcode = await loadQRLibrary();
    const qr = qrcode(0, 'M');
    qr.addData(inviteURL());
    qr.make();
    box.innerHTML = `${qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })}<p>Scan with a phone camera to join.</p>`;
  } catch (_) {
    box.innerHTML = '<p>Couldn\'t load the QR code. Use Copy link instead.</p>';
  }
});

// ═══════════════════════════════════════════════════ FRIENDS AT THE TABLE
// Signed-in players see their friends' status in the table lobby and can invite
// online friends; an invited friend gets a pop-up and joins in one tap.

function presenceText(p) {
  if (!p || !p.online) return 'Offline';
  const game = p.gameType ? GAME_NAMES[p.gameType] : '';
  switch (p.activity) {
    case 'lobby': return p.table === myRoomId ? 'At your table' : `Setting up a ${game || 'game'}`;
    case 'playing': return `Playing ${game}`.trim();
    case 'watching': return 'Watching a game';
    default: return 'Online';
  }
}

function canInviteFromHere() {
  return Boolean(myRoomId && !amSpectator && lastState && lastState.phase === 'waiting' && lastState.players.some((p) => p === null));
}

const recentlyInvited = new Map(); // friend code → timestamp

function inviteFriend(code, name) {
  return new Promise((resolve) => {
    socket.emit('inviteFriend', { code }, (res) => {
      if (res && res.ok) {
        recentlyInvited.set(code, Date.now());
        showToast(`Invite sent to ${res.name || name}.`);
        resolve(true);
      } else {
        showToast((res && res.error) || 'Could not send the invite.');
        resolve(false);
      }
    });
  });
}

/** Leave whatever table we're at (really leaving) and go join `code`. */
function goToTable(code) {
  const busy = myRoomId && !amSpectator && lastState && !['waiting', 'game_over'].includes(lastState.phase);
  if (busy && !confirm('Leave your current game to join your friend? An AI player will take your seat.')) return;
  const go = () => { location.href = `/t/${code}?autojoin=1`; };
  if (myRoomId) {
    clearSession();
    socket.emit('leaveRoom', {}, go);
    setTimeout(go, 800);
  } else {
    go();
  }
}

let friendInviteTimer = null;

async function refreshFriendInvites() {
  const section = byId('friendsInvite');
  const account = window.CardArenaAccount;
  if (!account || !account.isSignedIn() || amSpectator || !lastState || lastState.phase !== 'waiting') {
    section.classList.add('hidden');
    return;
  }
  const data = await account.getFriends();
  if (!data) return;
  section.classList.remove('hidden');
  const list = byId('friendInviteList');
  list.textContent = '';
  if (!data.friends.length) {
    list.innerHTML = '<li class="friend-empty">Add friends from your account menu (Friends &amp; leaderboard), and they\'ll show up here to invite.</li>';
    return;
  }
  const order = { lobby: 0, idle: 1, watching: 2, playing: 3, offline: 4 };
  const friends = [...data.friends].sort((a, b) => (order[a.presence.activity] ?? 5) - (order[b.presence.activity] ?? 5) || a.name.localeCompare(b.name));
  const openSeats = lastState.players.filter((p) => p === null).length;
  for (const f of friends) {
    const li = document.createElement('li');
    li.className = 'friend-item';
    const atMyTable = f.presence.table === myRoomId;
    const invitedAt = recentlyInvited.get(f.code) || 0;
    const justInvited = Date.now() - invitedAt < 20000;
    li.innerHTML = `${avatarHTML(AVATARS[f.avatar] ? f.avatar : DEFAULT_AVATAR, 'av-sm')}
      <div class="friend-body"><strong>${escapeHTML(f.name)}</strong>
      <span><i class="presence-dot ${f.presence.online ? 'online' : ''}" aria-hidden="true"></i>${escapeHTML(presenceText(f.presence))}</span></div>
      <div class="friend-actions"></div>`;
    const actions = li.querySelector('.friend-actions');
    if (atMyTable) {
      actions.innerHTML = '<span class="friend-status">Here</span>';
    } else {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-secondary btn-xs';
      b.textContent = justInvited ? 'Invited ✓' : 'Invite';
      b.disabled = !f.presence.online || justInvited || openSeats === 0;
      b.title = !f.presence.online ? `${f.name} is offline. Share the link instead.` : '';
      b.addEventListener('click', async () => {
        b.disabled = true;
        if (await inviteFriend(f.code, f.name)) b.textContent = 'Invited ✓';
        else b.disabled = false;
      });
      actions.appendChild(b);
    }
    list.appendChild(li);
  }
}

function startFriendInvitePolling() {
  if (friendInviteTimer) return;
  refreshFriendInvites();
  friendInviteTimer = setInterval(() => {
    if (activeScreen() !== 'waitingRoom') {
      clearInterval(friendInviteTimer);
      friendInviteTimer = null;
      byId('friendsInvite').classList.add('hidden');
      return;
    }
    refreshFriendInvites();
  }, 10000);
}

// ─── Receiving an invite ────────────────────────────────────────────────────
let pendingInvite = null;
let invitePopTimer = null;

function hideInvitePop() {
  byId('invitePop').classList.add('hidden');
  pendingInvite = null;
  clearTimeout(invitePopTimer);
}

socket.on('tableInvite', (invite) => {
  if (!invite || invite.roomId === myRoomId) return;
  pendingInvite = invite;
  byId('invitePopAvatar').innerHTML = avatarHTML(invite.fromAvatar, 'av-md');
  byId('invitePopTitle').textContent = `${invite.from} invited you to ${GAME_NAMES[invite.gameType] || 'a game'}`;
  byId('invitePopMeta').textContent = `${plural(invite.totalRounds, 'round')} · ${plural(invite.openSeats, 'seat')} open`;
  byId('invitePop').classList.remove('hidden');
  playSfx('yourTurn');
  vibrate([30, 50, 30]);
  clearTimeout(invitePopTimer);
  invitePopTimer = setTimeout(hideInvitePop, 45000);
  if (!isTouch) byId('btnInviteJoin').focus({ preventScroll: true });
});

byId('btnInviteJoin').addEventListener('click', () => {
  const invite = pendingInvite;
  hideInvitePop();
  if (invite) goToTable(invite.roomId);
});
byId('btnInviteDismiss').addEventListener('click', hideInvitePop);

// ═══════════════════════════════════════════════════════════ GAME STATE
socket.on('gameState', (state) => {
  const prev = lastState;
  lastState = state;
  selectedGame = state.gameType || selectedGame;

  if (state.phase === 'waiting') {
    if (activeScreen() !== 'waitingRoom') showScreen('waitingRoom');
    renderWaitingRoom(state);
    startFriendInvitePolling();
    const filledBefore = prev && prev.phase === 'waiting' ? prev.players.filter(Boolean).length : -1;
    if (filledBefore !== -1 && filledBefore !== state.players.filter(Boolean).length) refreshFriendInvites();
    return;
  }
  if (activeScreen() !== 'gameTable' && activeScreen() !== 'mobileGame') showScreen('gameTable');

  handleTransitions(prev, state);
  renderTable(state);
});

socket.on('gameOver', ({ winningTeam, scores }) => renderGameOver(winningTeam, scores));

socket.on('rematchStarted', ({ by, swapped }) => {
  closeModal('gameOverModal');
  lastTrick = null;
  showToast(`${by} started a rematch${swapped ? ' with partners swapped' : ''}. Good luck!`, 3200);
});

function handleTransitions(prev, next) {
  if (!prev || prev.phase === 'waiting' || prev.phase === 'game_over' || prev.roundNumber !== next.roundNumber) {
    if (next.phase === 'bidding' || next.phase === 'playing') {
      playSfx('start');
      triggerDealAnimation();
      lastTrick = null;
      readySent = false;
    }
  }
  if (!prev) return;

  // Card sounds
  const before = (prev.currentTrick || []).length;
  const after = (next.currentTrick || []).length;
  if (after > before) {
    const last = next.currentTrick[after - 1];
    if (!(mySeat !== null && last && last.seat === mySeat)) playSfx('cardOther');
  }

  // Capture each completed trick for "Last trick"
  if (next.phase === 'trick_pause' && next.currentTrick && next.currentTrick.length === 4) {
    lastTrick = { round: next.roundNumber, cards: next.currentTrick.map((t) => ({ ...t })), winner: next.lastTrickWinner };
    if (prev.phase !== 'trick_pause') {
      playSfx('trickWin');
      const winner = next.players[next.lastTrickWinner];
      showBanner(`${next.lastTrickWinner === mySeat ? 'You take' : `${escapeHTML(winner ? winner.name : 'They')} takes`} the trick`, 1500);
    }
  }

  // Bid announcements
  if (next.bids && prev.bids) {
    for (let seat = 0; seat < 4; seat++) {
      if ((prev.bids[seat] === null || prev.bids[seat] === undefined) && next.bids[seat] !== null && next.bids[seat] !== undefined) {
        const who = seat === mySeat ? 'You bid' : `${escapeHTML(next.players[seat].name)} bids`;
        showBanner(`${who} <strong>${next.bids[seat]}</strong>`, 1400);
      }
    }
  }

  if (next.gameType === 'judgement') {
    if (prev.phase !== 'trump_selection' && next.phase === 'trump_selection') {
      const seat = next.trumpChooserSeat ?? next.lastBidWinnerSeat;
      const who = seat === mySeat ? 'You' : (next.players[seat] ? escapeHTML(next.players[seat].name) : 'They');
      const team = teamName(next, seat % 2);
      showBanner(`${escapeHTML(team)} won the bid. ${who} ${seat === mySeat ? 'choose' : 'chooses'} trump.`, 2600);
    }
    if (prev.phase === 'trump_selection' && next.phase === 'playing') {
      showBanner(`Trump is ${suitHTML(next.trumpSuit, true)}<br><small>${escapeHTML(teamName(next, next.contractTeam))} need ${next.contractTarget} · ${escapeHTML(teamName(next, next.defenderTeam))} need ${next.defenderTarget}</small>`, 3000);
    }
  }
  if (next.gameType === 'dehla' && !prev.trumpSuit && next.trumpSuit) {
    showBanner(`Trump is now ${suitHTML(next.trumpSuit, true)}`, 2600);
  }

  if (prev.phase !== 'round_end' && next.phase === 'round_end') playSfx('roundOver');

  // Your turn: chime + vibration
  const myTurnNow = next.currentSeat === mySeat && ['bidding', 'playing', 'trump_selection'].includes(next.phase);
  const myTurnBefore = prev.currentSeat === mySeat && prev.phase === next.phase;
  if (mySeat !== null && myTurnNow && !myTurnBefore) {
    playSfx('yourTurn');
    vibrate(35);
  }
  if (next.currentSeat !== mySeat) liftedCardId = null;
}

// ─── Table rendering ────────────────────────────────────────────────────────
function renderTable(state) {
  renderScores(state);
  renderRoundPanel(state);
  renderPlayers(state);
  renderOpponentHands(state);
  renderTrickArea(state);
  renderMyHand(state);
  renderTurnLine(state);
  renderTurnClocks(state);
  renderActionSheet(state);
  renderRoundEnd(state);
  if (state.phase !== 'game_over') closeModal('gameOverModal');
  const hasLast = Boolean(lastTrick && lastTrick.round === state.roundNumber);
  for (const id of ['btnLastTrick', 'm-btnLastTrick']) byId(id).disabled = !hasLast;
}

function teamScores(state) {
  return state.roundWins || state.teamScore || [0, 0];
}

function renderScores(state) {
  const scores = teamScores(state);
  $('teamLabelNS').textContent = teamName(state, 0);
  $('teamLabelEW').textContent = teamName(state, 1);
  $('scoreNS').textContent = scores[0];
  $('scoreEW').textContent = scores[1];
  for (const id of ['teamLabelNS', 'scoreNS', 'm-teamLabelNS', 'm-scoreNS']) byId(id).closest('.score-team, .m-team-info').classList.toggle('team-mine', myTeam() === 0);
  for (const id of ['teamLabelEW', 'scoreEW', 'm-teamLabelEW', 'm-scoreEW']) byId(id).closest('.score-team, .m-team-info').classList.toggle('team-mine', myTeam() === 1);
  byId('scoreGoal').textContent = state.gameType === 'judgement'
    ? `Rounds won · first to ${state.maxRoundWinsToClinch || Math.floor(state.totalRounds / 2) + 1} takes the match`
    : `Rounds won · most after ${plural(state.totalRounds, 'round')} takes the match`;
}

function teamTricks(state, team) {
  return (state.tricks[team] || 0) + (state.tricks[team + 2] || 0);
}

function progressRow(label, tag, value, target, unit, mine) {
  const pct = target ? Math.min(100, Math.round((value / target) * 100)) : 0;
  return `
    <div class="pr-row${mine ? ' mine' : ''}">
      <div class="pr-top"><span class="pr-name">${escapeHTML(label)}${tag ? ` <span class="tag tag-role">${tag}</span>` : ''}</span><span class="pr-value">${value} / ${target} ${unit}</span></div>
      <div class="pr-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${target}" aria-valuenow="${value}" aria-label="${escapeHTML(label)}"><span style="width:${pct}%"></span></div>
    </div>`;
}

function renderRoundPanel(state) {
  const round = `Round ${state.roundNumber} of ${state.totalRounds}`;
  $('roundLabel').textContent = isMobile ? `R${state.roundNumber}/${state.totalRounds}` : round;
  const trump = $('trumpLabel');
  let note = '';
  let progressHTML = '';
  let compact = '';

  if (state.gameType === 'judgement') {
    if (state.trumpSuit) trump.innerHTML = `${suitHTML(state.trumpSuit, true)} trump`;
    else trump.textContent = state.phase === 'trump_selection' ? 'Choosing trump…' : 'Bidding';
    if (state.contractTarget) {
      const c = state.contractTeam;
      const d = state.defenderTeam;
      const cv = teamTricks(state, c);
      const dv = teamTricks(state, d);
      progressHTML = progressRow(teamName(state, c), 'Called trump', cv, state.contractTarget, 'tricks', c === myTeam())
        + progressRow(teamName(state, d), 'Defending', dv, state.defenderTarget, 'tricks', d === myTeam());
      compact = `${escapeHTML(teamName(state, c))} <strong>${cv}/${state.contractTarget}</strong> · ${escapeHTML(teamName(state, d))} <strong>${dv}/${state.defenderTarget}</strong>`;
      note = 'The first team to reach its target wins the round.';
    } else {
      const bids = state.bids || [];
      const sums = [0, 1].map((t) => [t, t + 2].map((s) => bids[s]).filter((b) => b !== null && b !== undefined));
      progressHTML = [0, 1].map((t) => `
        <div class="pr-row${t === myTeam() ? ' mine' : ''}"><div class="pr-top"><span class="pr-name">${escapeHTML(teamName(state, t))}</span>
        <span class="pr-value">${sums[t].length ? `bid ${sums[t].join(' + ')}` : 'no bids yet'}</span></div></div>`).join('');
      compact = 'Bidding: the higher team total picks trump';
      note = 'Each player bids 6–13. The team with the higher total picks trump.';
    }
  } else {
    if (state.trumpSuit) trump.innerHTML = `${suitHTML(state.trumpSuit, true)} trump`;
    else if (state.potentialTrumpSuit) trump.innerHTML = `${suitHTML(state.potentialTrumpSuit)} may become trump`;
    else trump.textContent = 'No trump yet';
    const tens = state.teamTensCaptured || [0, 0];
    progressHTML = [0, 1].map((t) => progressRow(teamName(state, t), '', tens[t], 3, 'tens', t === myTeam())).join('');
    compact = `${escapeHTML(teamName(state, 0))} <strong>${plural(tens[0], 'ten')}</strong> · ${escapeHTML(teamName(state, 1))} <strong>${plural(tens[1], 'ten')}</strong>`;
    note = 'Capture 3 of the four 10s to win the round. 2–2 is a draw.';
  }

  if (isMobile) byId('m-roundProgress').innerHTML = compact;
  else byId('roundProgress').innerHTML = progressHTML;
  byId('roundNote').textContent = note;
}

function renderPlayers(state) {
  for (let s = 0; s < 4; s++) {
    const dir = visualDir(s);
    const zone = $(`zone${dir}`);
    const p = state.players[s];
    if (!zone) continue;
    const bid = state.bids ? state.bids[s] : null;
    const tricks = state.tricks ? state.tricks[s] || 0 : 0;
    const stat = [
      state.gameType === 'judgement' && bid !== null && bid !== undefined ? `Bid ${bid}` : '',
      ['bidding'].includes(state.phase) ? '' : plural(tricks, 'trick'),
    ].filter(Boolean).join(' · ');
    const tags = [
      s === mySeat ? '' : (mySeat !== null && s === (mySeat + 2) % 4 ? '<span class="tag tag-partner">Partner</span>' : ''),
      p && p.isBot ? '<span class="tag tag-ai">AI</span>' : '',
    ].join('');
    const name = s === mySeat ? 'You' : (p ? p.name : 'Open seat');
    const sig = `${name}|${p && p.avatar}|${stat}|${tags}`;
    if (zone.dataset.sig !== sig) {
      zone.dataset.sig = sig;
      const reactable = s !== mySeat;
      zone.innerHTML = `
        <${reactable ? 'button type="button"' : 'div'} class="pz-avatar" data-seat="${s}" ${reactable ? `aria-label="Send ${escapeHTML(name)} a reaction"` : ''}>${avatarHTML(p ? p.avatar : DEFAULT_AVATAR, isMobile ? 'av-sm' : 'av-lg')}</${reactable ? 'button' : 'div'}>
        <div class="pz-info">
          <div class="pz-name">${escapeHTML(name)}${tags}</div>
          <div class="pz-stat">${stat}</div>
        </div>
        <div class="turn-clock" id="${isMobile ? 'm-' : ''}clock${dir}" aria-hidden="true"><div class="clock-ring"></div></div>`;
    }
    zone.classList.toggle('team-mine', s % 2 === myTeam());
    zone.classList.toggle('team-theirs', s % 2 !== myTeam());
    zone.classList.toggle('active-seat', state.currentSeat === s && ['playing', 'bidding', 'trump_selection'].includes(state.phase));
  }
}

function renderOpponentHands(state) {
  if (isMobile) return;
  for (const dir of ['West', 'North', 'East']) {
    const seat = seatAtDir(dir);
    const el = byId(`hand${dir}`);
    const count = state.handCounts[seat] || 0;
    if (el.childElementCount === count) continue;
    el.innerHTML = '<div class="card-back"></div>'.repeat(count);
  }
}

function renderTrickArea(state) {
  const trickEl = $('trickArea');
  const winner = state.phase === 'trick_pause' ? state.lastTrickWinner : null;
  const sig = `${(state.currentTrick || []).map((t) => `${t.seat}:${t.card && t.card.rank}${t.card && t.card.suit}`).join(',')}|${winner}|${state.trumpSuit}`;
  if (trickEl.dataset.sig !== sig) {
    trickEl.dataset.sig = sig;
    for (const dir of SEAT_LABELS) $(`trick${dir}`).innerHTML = '';
    for (const item of state.currentTrick || []) {
      if (!item || !item.card || item.card.hidden) continue;
      const slot = $(`trick${visualDir(item.seat)}`);
      const p = state.players[item.seat];
      const c = buildCardElement(item.card, { playable: false, inTrick: true });
      c.classList.add('trick-card');
      if (winner === item.seat) c.classList.add('winner');
      slot.appendChild(c);
      const tag = document.createElement('span');
      tag.className = 'trick-name';
      tag.textContent = item.seat === mySeat ? 'You' : (p ? p.name : '');
      slot.appendChild(tag);
    }
  }
  const center = trickEl.querySelector('.center-suit');
  if (center) center.textContent = state.trumpSuit ? SUIT_SYMBOLS[state.trumpSuit] : GAME_ICONS[state.gameType] === '⚖️' ? '⚖' : '10';
  applyTrickFlyAnimation(state);
}

function applyTrickFlyAnimation(state) {
  const trickArea = $('trickArea');
  trickArea.classList.remove('fly-south', 'fly-west', 'fly-north', 'fly-east');
  if (state.phase !== 'trick_pause' || state.lastTrickWinner === null || state.lastTrickWinner === undefined) return;
  trickArea.classList.add(`fly-${visualDir(state.lastTrickWinner).toLowerCase()}`);
}

/** Trump first, then suits alternating colour; high to low within a suit. */
function sortHand(hand, trump) {
  const base = ['spades', 'hearts', 'clubs', 'diamonds'];
  let order = base;
  if (trump) {
    const rest = base.filter((s) => s !== trump);
    const trumpRed = RED_SUITS.has(trump);
    const opposite = rest.filter((s) => RED_SUITS.has(s) !== trumpRed);
    const same = rest.filter((s) => RED_SUITS.has(s) === trumpRed);
    order = [trump, opposite[0], same[0], opposite[1]].filter(Boolean);
  }
  return [...hand].sort((a, b) => order.indexOf(a.suit) - order.indexOf(b.suit) || RANK_VALUES[b.rank] - RANK_VALUES[a.rank]);
}

function buildCardElement(card, { playable = false, dimmed = false, inTrick = false } = {}) {
  const el = document.createElement('div');
  el.className = `card ${card.suit}`;
  if (dimmed) el.classList.add('illegal');
  const sym = SUIT_SYMBOLS[card.suit];
  el.innerHTML = `
    <div class="rank"><span>${card.rank}</span><span class="suit-mini">${sym}</span></div>
    <div class="pip-center">${sym}</div>
    <div class="rank rank-bottom"><span>${card.rank}</span><span class="suit-mini">${sym}</span></div>`;
  el.setAttribute('role', inTrick ? 'img' : 'button');
  el.setAttribute('aria-label', cardName(card) + (dimmed ? ' (can\'t play now)' : ''));
  if (!inTrick) {
    el.tabIndex = playable ? 0 : -1;
    el.setAttribute('aria-disabled', String(!playable));
  }
  return el;
}

function ledSuit(state) {
  return state.currentTrick && state.currentTrick.length ? state.currentTrick[0].card.suit : null;
}

function renderMyHand(state) {
  const handEl = $('handSouth');
  const seatToShow = mySeat === null ? 0 : mySeat;
  const hand = sortHand((state.hands[seatToShow] || []).filter((c) => !c.hidden), state.trumpSuit);
  const legal = new Set(state.legalCards || []);
  const isMyTurn = mySeat !== null && state.currentSeat === mySeat && state.phase === 'playing';
  const twoRows = isMobile && hand.length > 8;

  const sig = `${hand.map((c) => c.rank + c.suit).join(',')}|${isMyTurn ? [...legal].sort().join(',') : state.phase}|${liftedCardId}|${twoRows}|${amSpectator}`;
  if (handEl.dataset.sig === sig) return;
  handEl.dataset.sig = sig;
  handEl.innerHTML = '';
  handEl.classList.toggle('two-rows', twoRows);
  handEl.classList.toggle('my-turn', isMyTurn);

  const rows = twoRows ? [hand.slice(0, Math.ceil(hand.length / 2)), hand.slice(Math.ceil(hand.length / 2))] : [hand];
  for (const rowCards of rows) {
    const row = document.createElement('div');
    row.className = 'hand-row';
    let prevSuit = null;
    for (const card of rowCards) {
      const id = `${card.rank}_${card.suit}`;
      const playable = isMyTurn && legal.has(id);
      const dimmed = isMyTurn && !playable;
      const c = buildCardElement(card, { playable, dimmed });
      c.dataset.id = id;
      if (prevSuit && prevSuit !== card.suit) c.classList.add('suit-break');
      if (playable) c.classList.add('playable');
      if (liftedCardId === id) c.classList.add('lifted');
      prevSuit = card.suit;
      c.addEventListener('click', () => onCardTap(card, playable, state));
      c.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCardTap(card, playable, state, true);
        }
      });
      row.appendChild(c);
    }
    handEl.appendChild(row);
  }
}

function onCardTap(card, playable, state, fromKeyboard = false) {
  if (amSpectator || mySeat === null) return;
  const id = `${card.rank}_${card.suit}`;
  if (!playable) {
    if (state.phase === 'playing' && state.currentSeat === mySeat) {
      const led = ledSuit(state);
      if (led) showToast(`You have a ${SUIT_SINGULAR[led]}, so you must follow suit.`);
    } else if (state.phase === 'playing') {
      showToast('Wait for your turn.');
    }
    return;
  }
  // On touch screens the first tap lifts the card; the second plays it.
  if (isTouch && !fromKeyboard && liftedCardId !== id) {
    liftedCardId = id;
    renderMyHand(state);
    return;
  }
  liftedCardId = null;
  playSfx('cardSelf');
  socket.emit('playCard', { cardId: id }, (res) => {
    if (res && res.error) showToast(res.error);
  });
}

document.addEventListener('click', (e) => {
  if (liftedCardId && !e.target.closest('.card')) {
    liftedCardId = null;
    if (lastState) renderMyHand(lastState);
  }
});

function secondsLeft(state) {
  if (!state.turnDeadlineTs) return null;
  return Math.max(0, Math.ceil((state.turnDeadlineTs - Date.now()) / 1000));
}

function turnLineText(state) {
  const p = (s) => state.players[s];
  const name = (s) => (s === mySeat ? 'You' : (p(s) ? p(s).name : SEAT_LABELS[s]));
  const mine = mySeat !== null && state.currentSeat === mySeat;
  switch (state.phase) {
    case 'bidding': return mine ? 'Your bid' : `${name(state.currentSeat)} is bidding…`;
    case 'bidding_pause': return 'Adding up the bids…';
    case 'trump_selection': return mine ? 'Choose trump' : `${name(state.currentSeat)} is choosing trump…`;
    case 'trick_pause': return state.lastTrickWinner === mySeat ? 'You take the trick' : `${name(state.lastTrickWinner)} takes the trick`;
    case 'round_end': return 'Round over';
    case 'game_over': return 'Match over';
    case 'playing': {
      if (!mine) return `${name(state.currentSeat)} is playing…`;
      const led = ledSuit(state);
      if (!led) return 'Your turn: lead any card';
      const hand = state.hands[mySeat] || [];
      return hand.some((c) => c.suit === led)
        ? `Your turn: follow ${SUIT_SYMBOLS[led]} ${SUIT_NAMES[led]}`
        : `Your turn: no ${SUIT_NAMES[led]}, so play any card`;
    }
    default: return '';
  }
}

function renderTurnLine(state) {
  const el = $('turnIndicator');
  const text = turnLineText(state);
  const mine = mySeat !== null && state.currentSeat === mySeat && ['playing', 'bidding', 'trump_selection'].includes(state.phase);
  const secs = mine ? secondsLeft(state) : null;
  el.innerHTML = text ? `<span>${escapeHTML(text)}</span>${secs !== null ? `<span class="turn-secs">${secs}s</span>` : ''}` : '';
  el.classList.toggle('mine', mine);
  el.classList.toggle('urgent', mine && secs !== null && secs <= 5);
  el.classList.toggle('visible', Boolean(text));

  if (mine && secs !== null && secs <= 5 && warnedDeadline !== state.turnDeadlineTs) {
    warnedDeadline = state.turnDeadlineTs;
    playSfx('warning');
    vibrate([40, 60, 40]);
  }
}

function renderTurnClocks(state) {
  const limit = state.turnDurationMs || 30000;
  const remain = state.turnDeadlineTs ? Math.max(0, state.turnDeadlineTs - Date.now()) : limit;
  const progress = Math.max(0, Math.min(1, remain / limit));
  for (let s = 0; s < 4; s++) {
    const el = $(`clock${visualDir(s)}`);
    if (!el) continue;
    const active = state.currentSeat === s && ['bidding', 'playing', 'trump_selection'].includes(state.phase);
    el.classList.toggle('active', active);
    el.classList.toggle('urgent', active && remain <= 5000);
    el.style.setProperty('--progress', active ? String(progress) : '1');
  }
}

// ─── Banner in the middle of the felt ───────────────────────────────────────
let bannerTimer = null;
function showBanner(html, ms = 2000) {
  const el = $('tableBanner');
  if (!el) return;
  el.innerHTML = html;
  el.classList.remove('hidden');
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ─── Bid / trump action sheets (leave the table and hand visible) ───────────
function renderActionSheet(state) {
  const sheet = $('actionSheet');
  const mine = mySeat !== null && state.currentSeat === mySeat;
  const mode = mine && state.phase === 'bidding' ? 'bid' : (mine && state.phase === 'trump_selection' && state.gameType === 'judgement' ? 'trump' : null);
  if (!mode) {
    sheet.classList.add('hidden');
    sheet.dataset.mode = '';
    return;
  }
  const key = `${mode}|${state.roundNumber}|${JSON.stringify(state.bids)}|${JSON.stringify(state.hint)}`;
  if (sheet.dataset.mode === key) return;
  sheet.dataset.mode = key;
  sheet.innerHTML = mode === 'bid' ? bidSheetHTML(state) : trumpSheetHTML(state);
  sheet.classList.remove('hidden');
  const first = sheet.querySelector('.suggested') || sheet.querySelector('button');
  if (first && !isTouch) first.focus({ preventScroll: true });
}

function bidSheetHTML(state) {
  const bids = state.bids || [];
  const partnerSeat = (mySeat + 2) % 4;
  const others = [partnerSeat, (mySeat + 1) % 4, (mySeat + 3) % 4].map((s) => {
    const who = s === partnerSeat ? `Partner ${state.players[s].name}` : state.players[s].name;
    const b = bids[s];
    return b === null || b === undefined ? `${escapeHTML(who)}: not yet` : `${escapeHTML(who)}: <strong>${b}</strong>`;
  }).join(' · ');
  const hint = state.hint && state.hint.bid;
  const chips = [];
  for (let b = 6; b <= 13; b++) {
    chips.push(`<button type="button" class="bid-chip${hint === b ? ' suggested' : ''}" data-bid="${b}">${b}${hint === b ? '<small>suggested</small>' : ''}</button>`);
  }
  return `
    <div class="as-head"><h3 id="actionTitle">Your bid</h3><span class="as-secs" data-secs></span></div>
    <p class="as-context">${others}</p>
    <p class="as-help">How many of the 13 tricks can your team take? Partners' bids are added: the higher team picks trump.</p>
    <div class="as-options bid-options">${chips.join('')}</div>
    <div class="as-timer"><span data-timer-fill></span></div>
    <p class="as-foot">No bid in time counts as 6.${hint ? ' Practice tip: the suggestion is what an AI player would bid with your hand.' : ''}</p>`;
}

function trumpSheetHTML(state) {
  const hand = state.hands[mySeat] || [];
  const bids = state.bids || [];
  const target = Math.max(bids[mySeat] || 0, bids[(mySeat + 2) % 4] || 0);
  const hint = state.hint && state.hint.trump;
  const options = ['spades', 'hearts', 'diamonds', 'clubs'].map((suit) => {
    const count = hand.filter((c) => c.suit === suit).length;
    return `<button type="button" class="trump-option${hint === suit ? ' suggested' : ''}" data-suit="${suit}">
      <span class="to-sym ${RED_SUITS.has(suit) ? 'suit-red' : 'suit-black'}">${SUIT_SYMBOLS[suit]}</span>
      <span class="to-name">${SUIT_NAMES[suit]}</span>
      <span class="to-count">${plural(count, 'card')}${hint === suit ? ' · suggested' : ''}</span>
    </button>`;
  }).join('');
  return `
    <div class="as-head"><h3 id="actionTitle">Choose trump</h3><span class="as-secs" data-secs></span></div>
    <p class="as-context">Your team won the bid and needs <strong>${target}</strong> tricks. Pick the suit you're strongest in.</p>
    <div class="as-options trump-options">${options}</div>
    <div class="as-timer"><span data-timer-fill></span></div>
    <p class="as-foot">No choice in time means Spades.</p>`;
}

for (const sheetId of ['actionSheet', 'm-actionSheet']) {
  byId(sheetId).addEventListener('click', (e) => {
    const bid = e.target.closest('[data-bid]');
    const suit = e.target.closest('[data-suit]');
    if (bid) {
      byId(sheetId).classList.add('hidden');
      socket.emit('placeBid', { bid: Number(bid.dataset.bid) }, (res) => res && res.error && showToast(res.error));
    }
    if (suit) {
      byId(sheetId).classList.add('hidden');
      socket.emit('chooseTrump', { suit: suit.dataset.suit }, (res) => res && res.error && showToast(res.error));
    }
  });
}

function tickActionSheet(state) {
  const sheet = $('actionSheet');
  if (!sheet || sheet.classList.contains('hidden')) return;
  const limit = state.turnDurationMs || 60000;
  const remain = state.turnDeadlineTs ? Math.max(0, state.turnDeadlineTs - Date.now()) : limit;
  const fill = sheet.querySelector('[data-timer-fill]');
  const secs = sheet.querySelector('[data-secs]');
  if (fill) fill.style.width = `${(remain / limit) * 100}%`;
  if (secs) secs.textContent = `${Math.ceil(remain / 1000)}s`;
  sheet.classList.toggle('urgent', remain <= 5000);
}

// ─── Round results (stay up until the next round; Ready skips the wait) ─────
function renderRoundEnd(state) {
  const modal = byId('roundEndModal');
  if (state.phase !== 'round_end') {
    if (!modal.classList.contains('hidden')) closeModal('roundEndModal');
    return;
  }
  const summary = state.lastRoundSummary || {};
  const winner = summary.roundWinnerTeam;
  const scores = teamScores(state);
  byId('roundEndEyebrow').textContent = `Round ${state.roundNumber} of ${state.totalRounds}`;
  let title;
  if (winner === null || winner === undefined) title = 'Round drawn';
  else if (!amSpectator && winner === myTeam()) title = `${teamName(state, winner)} won the round!`;
  else title = `${teamName(state, winner)} won the round`;
  byId('roundEndTitle').textContent = title.replace(/^You & /, 'You and ');

  const rows = [];
  if (state.gameType === 'judgement' && state.contractTarget) {
    for (const [team, target, role] of [[state.contractTeam, state.contractTarget, 'called trump'], [state.defenderTeam, state.defenderTarget, 'defending']]) {
      const took = teamTricks(state, team);
      const hit = took >= target;
      rows.push(`<div class="re-row${team === myTeam() ? ' mine' : ''}"><span>${escapeHTML(teamName(state, team))} <small>${role}</small></span><span>needed ${target}, took ${took} <b class="${hit ? 'ok' : 'miss'}">${hit ? '✓' : '✗'}</b></span></div>`);
    }
  } else if (state.gameType === 'dehla') {
    const tens = summary.teamTensCaptured || state.teamTensCaptured || [0, 0];
    for (const team of [0, 1]) {
      rows.push(`<div class="re-row${team === myTeam() ? ' mine' : ''}"><span>${escapeHTML(teamName(state, team))}</span><span>${plural(tens[team], 'ten')} · ${plural(teamTricks(state, team), 'trick')}</span></div>`);
    }
  }
  const players = [0, 1, 2, 3].map((s) => {
    const p = state.players[s];
    const bid = state.bids && state.bids[s];
    return `<li>${avatarHTML(p.avatar, 'av-xs')}<span>${s === mySeat ? 'You' : escapeHTML(p.name)}</span><span>${state.gameType === 'judgement' && bid ? `bid ${bid} · ` : ''}${plural(state.tricks[s] || 0, 'trick')}</span></li>`;
  }).join('');
  byId('roundScores').innerHTML = `
    ${rows.join('')}
    <ul class="re-players">${players}</ul>
    <div class="re-match"><span>Match</span><span>${escapeHTML(teamName(state, 0))} <strong>${scores[0]}</strong> – <strong>${scores[1]}</strong> ${escapeHTML(teamName(state, 1))}</span></div>`;

  const btn = byId('btnReady');
  const humans = state.players.filter((p) => p && !p.isBot).length;
  const ready = (state.readySeats || []).length;
  btn.classList.toggle('hidden', amSpectator || mySeat === null);
  btn.disabled = readySent;
  btn.textContent = readySent ? (humans > 1 ? `Waiting for others (${ready} of ${humans})` : 'Dealing…') : 'Ready for next round';
  if (modal.classList.contains('hidden')) openModal('roundEndModal');
  tickRoundEnd(state);
}

function tickRoundEnd(state) {
  if (state.phase !== 'round_end') return;
  const node = byId('roundNextCountdown');
  if (!state.nextRoundAt) {
    node.textContent = '';
    return;
  }
  const secs = Math.max(0, Math.ceil((state.nextRoundAt - Date.now()) / 1000));
  node.textContent = `Next round in ${secs}s`;
}

byId('btnReady').addEventListener('click', () => {
  readySent = true;
  socket.emit('readyNextRound', {}, () => {});
  if (lastState) renderRoundEnd(lastState);
});

// ─── Match over ─────────────────────────────────────────────────────────────
function renderGameOver(winningTeam, scores) {
  const state = lastState;
  if (!state) return;
  closeModal('roundEndModal');
  playSfx('gameOver');
  const draw = winningTeam !== 0 && winningTeam !== 1;
  const iWon = !draw && !amSpectator && winningTeam === myTeam();
  const winners = draw ? '' : teamName(state, winningTeam);
  let title;
  let emoji;
  if (draw) { title = "It's a draw"; emoji = '🤝'; }
  else if (amSpectator) { title = `${winners} win the match`; emoji = '🏆'; }
  else if (iWon) { title = `${winners.replace(/^You & /, 'You and ')} won!`; emoji = '🏆'; }
  else { title = `${winners} took this one`; emoji = '🃏'; }
  byId('gameOverTitle').textContent = title;
  byId('gameOverEmoji').textContent = emoji;
  const mine = amSpectator ? 0 : myTeam();
  const unit = 'rounds';
  byId('gameOverSub').textContent = draw
    ? `${GAME_NAMES[state.gameType]} · ${scores[0]}–${scores[1]} in ${unit}`
    : `${GAME_NAMES[state.gameType]} · ${Math.max(scores[0], scores[1])}–${Math.min(scores[0], scores[1])} in ${unit}${!amSpectator && !iWon ? '. So close.' : ''}`;

  const top = [0, 1, 2, 3].reduce((best, s) => ((state.tricks[s] || 0) > (state.tricks[best] || 0) ? s : best), 0);
  const tens = state.teamTensCaptured || state.lastRoundSummary?.teamTensCaptured;
  byId('finalScores').innerHTML = `
    ${[mine, 1 - mine].map((t) => `<div class="round-score-row${t === winningTeam ? ' winner' : ''}"><span>${escapeHTML(teamName(state, t))}</span><span>${plural(scores[t], 'round')}</span></div>`).join('')}
    <div class="round-score-row muted"><span>Most tricks last round</span><span>${top === mySeat ? 'You' : escapeHTML(state.players[top].name)} (${state.tricks[top] || 0})</span></div>
    ${state.gameType === 'dehla' && tens ? `<div class="round-score-row muted"><span>Tens in the last round</span><span>${tens[mine]} – ${tens[1 - mine]}</span></div>` : ''}`;

  const playerActions = !amSpectator && mySeat !== null;
  byId('btnRematch').classList.toggle('hidden', !playerActions);
  byId('btnSwapRematch').classList.toggle('hidden', !playerActions);
  byId('btnPlayAgain').textContent = playerActions ? 'Leave table' : 'Back to home';
  renderRecordLine(state, iWon);
  openModal('gameOverModal');
  if (iWon && !prefersReducedMotion.matches) spawnConfetti();
}

function renderRecordLine(state, iWon) {
  const box = byId('gameOverRecord');
  box.classList.add('hidden');
  const account = window.CardArenaAccount;
  if (!account || amSpectator) return;
  if (account.isSignedIn()) {
    setTimeout(async () => {
      const me = await account.refresh();
      const s = me && me.stats && me.stats[state.gameType];
      if (!s) return;
      box.innerHTML = `Your ${GAME_NAMES[state.gameType]} record: <strong>${s.won} won</strong> of ${plural(s.played, 'match', 'matches')}`;
      box.classList.remove('hidden');
    }, 900);
  } else if (account.isAvailable()) {
    box.innerHTML = `${iWon ? 'Nice win!' : 'Good game.'} <button type="button" class="auth-link" id="btnRecordSignIn">Sign in</button> to keep a record of your matches.`;
    box.classList.remove('hidden');
    byId('btnRecordSignIn').addEventListener('click', () => account.openSignIn());
  }
}

byId('btnRematch').addEventListener('click', () => socket.emit('rematch', { swapPartners: false }, (res) => res && res.error && showToast(res.error)));
byId('btnSwapRematch').addEventListener('click', () => socket.emit('rematch', { swapPartners: true }, (res) => res && res.error && showToast(res.error)));
byId('btnPlayAgain').addEventListener('click', () => leaveTable());

function spawnConfetti() {
  const colors = ['#ff8a3d', '#ffd166', '#59f4c5', '#ff5d8f', '#c9d6ff', '#fff'];
  const layer = byId('reactionsLayer');
  for (let i = 0; i < 48; i++) {
    const p = document.createElement('div');
    p.className = 'confetti-particle';
    p.style.cssText = [
      `left:${Math.random() * 100}vw`, 'top:-12px',
      `background:${colors[Math.floor(Math.random() * colors.length)]}`,
      `animation-delay:${(Math.random() * 1.8).toFixed(2)}s`,
      `animation-duration:${(1.5 + Math.random() * 2).toFixed(2)}s`,
      `width:${Math.round(6 + Math.random() * 8)}px`, `height:${Math.round(6 + Math.random() * 8)}px`,
    ].join(';');
    layer.appendChild(p);
    setTimeout(() => p.remove(), 4200);
  }
}

// ─── Last trick ─────────────────────────────────────────────────────────────
function showLastTrick() {
  if (!lastTrick || !lastState) return;
  const state = lastState;
  const winner = state.players[lastTrick.winner];
  byId('lastTrickSub').textContent = `${lastTrick.winner === mySeat ? 'You' : (winner ? winner.name : '')} took it.`;
  const box = byId('lastTrickCards');
  box.innerHTML = '';
  for (const { seat, card } of lastTrick.cards) {
    const wrap = document.createElement('figure');
    wrap.className = `lt-card${seat === lastTrick.winner ? ' winner' : ''}`;
    wrap.appendChild(buildCardElement(card, { inTrick: true }));
    const cap = document.createElement('figcaption');
    const p = state.players[seat];
    cap.textContent = seat === mySeat ? 'You' : (p ? p.name : '');
    wrap.appendChild(cap);
    box.appendChild(wrap);
  }
  openModal('lastTrickModal');
}
byId('btnLastTrick').addEventListener('click', showLastTrick);
byId('m-btnLastTrick').addEventListener('click', showLastTrick);

// ─── How to play ────────────────────────────────────────────────────────────
function openRules(game) {
  const tabs = document.querySelectorAll('[data-rules]');
  for (const t of tabs) {
    const on = t.dataset.rules === game;
    t.classList.toggle('selected', on);
    t.setAttribute('aria-selected', String(on));
  }
  const r = RULES[game];
  byId('rulesBody').innerHTML = `
    <p class="rules-summary">${r.summary}</p>
    <h4>Goal</h4><p>${r.goal}</p>
    <h4>How a round works</h4><ol>${r.steps.map((s) => `<li>${s}</li>`).join('')}</ol>
    <h4>Winning the match</h4><p>${r.winning}</p>
    <details><summary>Fine print</summary><ul>${r.details.map((d) => `<li>${d}</li>`).join('')}</ul></details>`;
  openModal('rulesModal');
}
for (const t of document.querySelectorAll('[data-rules]')) t.addEventListener('click', () => openRules(t.dataset.rules));
for (const b of document.querySelectorAll('[data-open-rules]')) {
  b.addEventListener('click', () => openRules(lastState ? lastState.gameType : selectedGame));
}

// ─── Deal animation ─────────────────────────────────────────────────────────
function triggerDealAnimation() {
  const overlay = $('dealOverlay');
  if (!overlay || dealAnimating || prefersReducedMotion.matches) return;
  dealAnimating = true;
  const hand = $('handSouth');
  hand.classList.add('dealing');
  overlay.classList.remove('hidden', 'shuffling', 'dealing', 'done');
  const label = $('dealLabel');
  label.textContent = 'Shuffling…';
  const deck = $('dealDeck');
  deck.replaceWith(deck.cloneNode(true));
  overlay.classList.add('shuffling');
  setTimeout(() => {
    label.textContent = 'Dealing…';
    overlay.classList.remove('shuffling');
    overlay.classList.add('dealing');
    setTimeout(() => {
      overlay.classList.add('done');
      hand.classList.remove('dealing');
      setTimeout(() => {
        overlay.classList.add('hidden');
        overlay.classList.remove('dealing', 'done');
        dealAnimating = false;
      }, 380);
    }, 950);
  }, 900);
}

// ═══════════════════════════════════════════════════════ REACTIONS & CHAT
function seatPosition(seat) {
  if (seat === null || seat === undefined) {
    const felt = $('feltTable').getBoundingClientRect();
    return { x: felt.left + felt.width / 2, y: felt.top + felt.height / 2 };
  }
  const zone = $(`zone${visualDir(seat)}`);
  const avatar = zone && (zone.querySelector('.pz-avatar') || zone);
  const r = avatar.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function sendReaction(reaction, toSeat = null) {
  socket.emit('sendReaction', { reaction, toSeat }, (res) => res && res.error && showToast(res.error));
}

for (const button of document.querySelectorAll('.reaction-btn')) {
  button.addEventListener('click', () => {
    sendReaction(button.dataset.reaction);
    closeMobileChat();
  });
}

for (const panel of document.querySelectorAll('.phrase-panel')) {
  panel.innerHTML = Object.entries(PHRASES).map(([id, text]) => `<button type="button" class="phrase-btn" data-phrase="${id}">${text}</button>`).join('');
  panel.addEventListener('click', (e) => {
    const b = e.target.closest('[data-phrase]');
    if (!b) return;
    socket.emit('sendPhrase', { phrase: b.dataset.phrase }, (res) => res && res.error && showToast(res.error));
    closeMobileChat();
  });
}

socket.on('reactionEvent', ({ reaction, seat, toSeat }) => {
  playSfx('reaction');
  const layer = byId('reactionsLayer');
  const bubble = document.createElement('div');
  bubble.className = 'reaction-float';
  bubble.textContent = REACTIONS[reaction] || '✨';
  const from = seatPosition(seat);
  bubble.style.left = `${from.x}px`;
  bubble.style.top = `${from.y}px`;
  layer.appendChild(bubble);
  if (toSeat !== null && toSeat !== undefined && !prefersReducedMotion.matches) {
    const to = seatPosition(toSeat);
    bubble.classList.add('aimed');
    bubble.animate([
      { transform: 'translate(-50%, -50%) scale(0.6)', opacity: 0 },
      { transform: 'translate(-50%, -50%) scale(1.1)', opacity: 1, offset: 0.15 },
      { transform: `translate(calc(-50% + ${to.x - from.x}px), calc(-50% + ${to.y - from.y}px)) scale(1)`, opacity: 1, offset: 0.75 },
      { transform: `translate(calc(-50% + ${to.x - from.x}px), calc(-50% + ${to.y - from.y - 30}px)) scale(1.2)`, opacity: 0 },
    ], { duration: 1800, easing: 'cubic-bezier(0.3, 0.7, 0.3, 1)', fill: 'forwards' });
  }
  setTimeout(() => bubble.remove(), 2800);
});

socket.on('phraseEvent', ({ phrase, seat, name }) => {
  const text = PHRASES[phrase];
  if (!text) return;
  playSfx('reaction');
  const layer = byId('reactionsLayer');
  const bubble = document.createElement('div');
  bubble.className = 'speech-bubble';
  bubble.textContent = text;
  const pos = seatPosition(seat);
  bubble.style.left = `${pos.x}px`;
  bubble.style.top = `${pos.y - 40}px`;
  bubble.setAttribute('aria-label', `${name}: ${text}`);
  layer.appendChild(bubble);
  setTimeout(() => bubble.remove(), 3200);
});

// Click a player's avatar → pick a reaction aimed at them
const picker = byId('reactionPicker');
picker.innerHTML = Object.entries(REACTIONS).filter(([id]) => id !== 'waiting').map(([id, emoji]) => `<button type="button" role="menuitem" data-reaction="${id}" aria-label="${id.replace('_', ' ')}">${emoji}</button>`).join('');
let pickerSeat = null;

function hideReactionPicker() {
  picker.classList.add('hidden');
  pickerSeat = null;
}

document.addEventListener('click', (e) => {
  const avatar = e.target.closest('.pz-avatar[data-seat]');
  if (avatar && avatar.tagName === 'BUTTON') {
    pickerSeat = Number(avatar.dataset.seat);
    const r = avatar.getBoundingClientRect();
    picker.style.left = `${Math.min(window.innerWidth - 230, Math.max(8, r.left + r.width / 2 - 110))}px`;
    picker.style.top = `${r.bottom + 6}px`;
    picker.classList.remove('hidden');
    picker.querySelector('button').focus({ preventScroll: true });
    return;
  }
  const choice = e.target.closest('#reactionPicker [data-reaction]');
  if (choice && pickerSeat !== null) {
    sendReaction(choice.dataset.reaction, pickerSeat);
    hideReactionPicker();
    return;
  }
  if (!e.target.closest('#reactionPicker')) hideReactionPicker();
});

const mReactToggle = byId('m-reactToggle');
const mReactionsInner = byId('m-reactionsInner');
function closeMobileChat() {
  mReactionsInner.classList.remove('open');
  mReactToggle.setAttribute('aria-expanded', 'false');
}
mReactToggle.addEventListener('click', () => {
  const open = mReactionsInner.classList.toggle('open');
  mReactToggle.setAttribute('aria-expanded', String(open));
});

// ═══════════════════════════════════════════════════════════ TICKER
setInterval(() => {
  const state = lastState;
  if (!state || state.phase === 'waiting') return;
  const s = activeScreen();
  if (s !== 'gameTable' && s !== 'mobileGame') return;
  renderTurnClocks(state);
  renderTurnLine(state);
  tickActionSheet(state);
  tickRoundEnd(state);
}, 250);

// ═══════════════════════════════════════════════════════════ CONNECTION
let reconnecting = false;

socket.on('disconnect', () => {
  if (myRoomId) {
    reconnecting = true;
    showToast('Connection lost. Reconnecting…', 8000);
  }
});

socket.on('connect', () => {
  if (myRoomId) {
    // Mid-session drop: re-register with the server.
    if (amSpectator) {
      socket.emit('watchRoom', { roomId: myRoomId }, () => {});
    } else {
      socket.emit('reconnectRoom', { roomId: myRoomId, playerName: sessionStorage.getItem('cg_name') || '' }, (res) => {
        if (!res || res.error) showToast('Couldn\'t rejoin. The game may have ended.', 4000);
        else if (reconnecting) showToast('Back in the game!');
        reconnecting = false;
      });
    }
  }
});

/** First load: route /t/CODE to the table (reconnecting if this tab was already in it). */
function route() {
  const match = location.pathname.match(/^\/t\/([A-Za-z0-9]{4,8})\/?$/);
  let savedRoom = null;
  let savedName = '';
  try {
    savedRoom = sessionStorage.getItem('cg_room');
    savedName = sessionStorage.getItem('cg_name') || '';
  } catch (_) { /* private mode */ }

  if (!match) {
    clearSession(); // going home means leaving; never auto-rejoin from here
    return;
  }
  const code = match[1].toUpperCase();
  if (savedRoom === code && savedName) {
    const tryReconnect = () => socket.emit('reconnectRoom', { roomId: code, playerName: savedName }, (res) => {
      if (res && res.ok) {
        myRoomId = res.roomId;
        mySeat = res.seat;
        amSpectator = false;
        history.replaceState(null, '', `/t/${res.roomId}`);
        showScreen('waitingRoom');
      } else {
        clearSession();
        showJoinScreen(code);
      }
    });
    if (socket.connected) tryReconnect();
    else socket.once('connect', tryReconnect);
    return;
  }
  showJoinScreen(code);
}

applySettings();
route();

// Installable app (works as a home-screen icon); never caches live game traffic.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
