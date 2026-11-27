'use strict';

/**
 * Optional player accounts: passwordless email codes, Google and Microsoft.
 *
 *   GET    /api/auth/config                     which sign-in methods are available
 *   POST   /api/auth/email/start   {email}      email a 6-digit code
 *   POST   /api/auth/email/verify  {email,code} sign in (creates the account on first use)
 *   GET    /api/auth/oauth/:provider/start      redirect to Google / Microsoft
 *   GET    /api/auth/oauth/:provider/callback   provider redirects back here
 *   POST   /api/auth/logout
 *   GET    /api/me                              the signed-in profile, or { user: null }
 *   PATCH  /api/me  {displayName?, avatar?}     save name / avatar
 *   DELETE /api/me                              delete the account
 *   /api/friends…                                friends and leaderboard (friends.js)
 *
 * The session is an HttpOnly cookie, which the Socket.IO handshake also carries, so
 * the game server knows which seats belong to which accounts (see userIdForSocket).
 */

const crypto = require('crypto');
const express = require('express');
const { authConfig } = require('./config');
const session = require('./session');
const otp = require('./otp');
const oauth = require('./oauth');
const users = require('./users');
const { createDefaultStore } = require('./store');
const { sendSignInCode } = require('./email');
const { mountFriendRoutes } = require('./friends');

// Error codes the OAuth callback hands back to the page (?auth_error=<code>). Codes,
// not messages, so a crafted link can't make the page display arbitrary text.
const OAUTH_ERRORS = { cancelled: 'cancelled', expired: 'expired', conflict: 'conflict', failed: 'failed' };

function createRateLimiter({ windowMs, max }) {
  const hits = new Map(); // key → { count, resetAt }
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs);
  sweep.unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    next();
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * @param {object} [options]
 * @param {object} [options.store]          see store.js (defaults to Cosmos DB, or memory locally)
 * @param {Function} [options.sendCode]     (email, code) => Promise; defaults to ACS Email
 * @param {Function} [options.exchangeCode] OAuth code exchange; overridable for tests
 * @param {Function} [options.config]       () => authConfig shape; overridable for tests
 * @param {string[]} [options.allowedAvatars]
 * @param {Function} [options.presence]     (userId) => { online, activity, … } for friends lists
 */
function createAuth(options = {}) {
  const store = options.store || createDefaultStore();
  const sendCode = options.sendCode || sendSignInCode;
  const exchangeCode = options.exchangeCode || oauth.exchangeCode;
  const getConfig = options.config || authConfig;
  const allowedAvatars = new Set(options.allowedAvatars || []);
  const presence = typeof options.presence === 'function' ? options.presence : () => null;

  const router = express.Router();
  const json = express.json({ limit: '4kb' });
  const emailStartLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
  const emailVerifyLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
  const friendRequestLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 40 });

  router.use(['/api/auth', '/api/me', '/api/friends'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const requireFeature = (feature) => (req, res, next) => {
    if (getConfig()[feature]) return next();
    res.status(404).json({ error: 'This sign-in method is not available.' });
  };

  // State-changing requests must be JSON from this same origin. Together with
  // SameSite=Lax cookies that rules out cross-site request forgery: a foreign page
  // can't send application/json without a CORS preflight, which this server refuses.
  function sameOriginJson(req, res, next) {
    const origin = req.get('origin');
    if (origin) {
      let host = null;
      try {
        host = new URL(origin).host;
      } catch {
        /* malformed: refused below */
      }
      if (host !== req.get('host')) return res.status(403).json({ error: 'Cross-origin request refused.' });
    }
    if (!(req.get('content-type') || '').toLowerCase().startsWith('application/json')) {
      return res.status(415).json({ error: 'Expected application/json.' });
    }
    next();
  }

  async function currentUser(req) {
    if (!getConfig().enabled) return null;
    const userId = session.userIdFromCookieHeader(req.headers.cookie);
    return userId ? store.getUser(userId) : null;
  }

  async function requireUser(req, res) {
    const user = await currentUser(req);
    if (!user) res.status(401).json({ error: 'Not signed in.' });
    return user;
  }

  function baseUrl(req) {
    const configured = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    return configured || `${req.protocol}://${req.get('host')}`;
  }

  // ── Discovery ──────────────────────────────────────────────────────────────

  router.get('/api/auth/config', (req, res) => {
    const c = getConfig();
    res.json({ enabled: c.enabled, email: c.email, google: c.google, microsoft: c.microsoft });
  });

  // ── Profile ────────────────────────────────────────────────────────────────

  router.get('/api/me', async (req, res) => {
    const user = await currentUser(req);
    if (!user && req.headers.cookie && session.readCookie(req.headers.cookie, 'ca_session')) {
      session.clearSessionCookie(res); // stale cookie (account deleted, or key rotated)
    }
    res.json({ user: users.publicProfile(user) });
  });

  router.patch('/api/me', sameOriginJson, json, async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const body = req.body || {};
    const changes = {};
    if (body.displayName !== undefined) {
      const name = users.cleanDisplayName(body.displayName);
      if (!name) return res.status(400).json({ error: 'Enter a name.' });
      changes.displayName = name;
    }
    if (body.avatar !== undefined) {
      if (!allowedAvatars.has(body.avatar)) return res.status(400).json({ error: 'Unknown avatar.' });
      changes.avatar = body.avatar;
    }
    const updated = await store.updateUser(user.id, (u) => ({ ...u, ...changes }));
    res.json({ user: users.publicProfile(updated) });
  });

  router.delete('/api/me', sameOriginJson, async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    await friends.forget(user);
    await store.deleteUser(user.id);
    session.clearSessionCookie(res);
    res.json({ ok: true });
  });

  router.post('/api/auth/logout', sameOriginJson, (req, res) => {
    session.clearSessionCookie(res);
    res.json({ ok: true });
  });

  // ── Email one-time code ────────────────────────────────────────────────────

  // Same response whether or not the address already has an account, so this can't
  // be used to find out who plays here.
  router.post('/api/auth/email/start', requireFeature('email'), emailStartLimit, sameOriginJson, json, async (req, res) => {
    const email = users.normalizeEmail(req.body && req.body.email);
    if (!email) return res.status(400).json({ error: 'Enter a valid email address.' });

    const code = await otp.issueCode(store, email);
    try {
      await sendCode(email, code);
    } catch (err) {
      console.error('[auth] could not send sign-in email:', err.message);
      return res.status(502).json({ error: "We couldn't send the email just now. Try again in a few minutes, or use Google or Microsoft." });
    }
    res.json({ ok: true });
  });

  router.post('/api/auth/email/verify', requireFeature('email'), emailVerifyLimit, sameOriginJson, json, async (req, res) => {
    const email = users.normalizeEmail(req.body && req.body.email);
    if (!email) return res.status(400).json({ error: 'Enter a valid email address.' });

    if (!(await otp.consumeCode(store, email, req.body.code))) {
      return res.status(401).json({ error: 'That code is incorrect or has expired.' });
    }
    const user = await users.findOrCreateUser(store, { provider: 'email', subject: email, email, emailVerified: true });
    session.setSessionCookie(res, user.id);
    res.json({ user: users.publicProfile(user) });
  });

  // ── Google / Microsoft ─────────────────────────────────────────────────────

  const requireProvider = (req, res, next) => {
    const { provider } = req.params;
    if (oauth.isOAuthProvider(provider) && getConfig()[provider]) return next();
    res.status(404).send('This sign-in method is not available.');
  };

  const callbackUrlFor = (req, provider) => `${baseUrl(req)}/api/auth/oauth/${provider}/callback`;

  router.get('/api/auth/oauth/:provider/start', requireProvider, (req, res) => {
    const { provider } = req.params;
    const { verifier, challenge, state } = oauth.newFlowSecrets();
    session.setOAuthCookie(res, { provider, state, verifier });
    res.redirect(oauth.authorizeUrl(provider, { callbackUrl: callbackUrlFor(req, provider), state, challenge }));
  });

  router.get('/api/auth/oauth/:provider/callback', requireProvider, async (req, res) => {
    const { provider } = req.params;
    const fail = (code) => res.redirect(`/?auth_error=${code}`);
    const flow = session.takeOAuthCookie(req, res);
    const { code, state, error } = req.query;

    if (error) return fail(error === 'access_denied' ? OAUTH_ERRORS.cancelled : OAUTH_ERRORS.failed);
    if (!flow || flow.provider !== provider || typeof state !== 'string' || !safeEqual(state, flow.state)) {
      return fail(OAUTH_ERRORS.expired);
    }
    if (typeof code !== 'string' || !code) return fail(OAUTH_ERRORS.failed);

    let user;
    try {
      const identity = await exchangeCode(provider, { code, callbackUrl: callbackUrlFor(req, provider), verifier: flow.verifier });
      user = await users.findOrCreateUser(store, identity);
    } catch (err) {
      if (err instanceof users.AccountConflictError) return fail(OAUTH_ERRORS.conflict);
      if (!(err instanceof oauth.OAuthError)) console.error(`[auth] ${provider} sign-in failed:`, err);
      return fail(OAUTH_ERRORS.failed);
    }
    session.setSessionCookie(res, user.id);
    res.redirect('/');
  });

  // ── Friends & leaderboard ──────────────────────────────────────────────────

  const friends = mountFriendRoutes(router, { store, requireUser, sameOriginJson, json, limiter: friendRequestLimit, presence });

  // ── Errors ─────────────────────────────────────────────────────────────────

  // Express 5 forwards rejected promises from async handlers here.
  // eslint-disable-next-line no-unused-vars
  router.use(['/api/auth', '/api/me', '/api/friends'], (err, req, res, next) => {
    if (err instanceof otp.OtpError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error('[auth] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  // ── Hooks for the game server ──────────────────────────────────────────────

  /** The account id behind a Socket.IO connection, from its handshake cookie. */
  function userIdForSocket(socket) {
    if (!getConfig().enabled) return null;
    return session.userIdFromCookieHeader(socket.request.headers.cookie);
  }

  /** Adds a finished match to a player's record. Never throws: a storage hiccup must
   * not disturb the game. */
  function recordGameResult(userId, gameType, won, details) {
    if (!userId || !getConfig().enabled) return Promise.resolve();
    return store
      .updateUser(userId, (u) => users.applyGameResult(u, gameType, won, details))
      .catch((err) => console.error('[auth] could not record game result:', err.message));
  }

  /** For table invites: the friend with this code, only if they're on the user's list. */
  function friendByCode(userId, code) {
    if (!userId || !getConfig().enabled) return Promise.resolve(null);
    return friends.findFriend(userId, code);
  }

  return { router, userIdForSocket, recordGameResult, friendByCode, store };
}

module.exports = { createAuth };
