'use strict';

const jwt = require('jsonwebtoken');
const { isProduction, signingKey } = require('./config');

const SESSION_COOKIE = 'ca_session';
const OAUTH_COOKIE = 'ca_oauth';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_MAX_AGE_MS = 10 * 60 * 1000;

// SameSite=Lax: sent on the top-level redirect back from Google/Microsoft, never on
// cross-site fetches, form posts or WebSocket handshakes from other origins.
function cookieOptions(maxAge, path = '/') {
  return { httpOnly: true, secure: isProduction, sameSite: 'lax', maxAge, path };
}

function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function verify(token, purpose) {
  try {
    const payload = jwt.verify(token, signingKey());
    return payload && payload.purpose === purpose ? payload : null;
  } catch {
    return null;
  }
}

// ── Session ──────────────────────────────────────────────────────────────────

function setSessionCookie(res, userId) {
  const token = jwt.sign({ sub: userId, purpose: 'session' }, signingKey(), {
    expiresIn: Math.floor(SESSION_MAX_AGE_MS / 1000),
  });
  res.cookie(SESSION_COOKIE, token, cookieOptions(SESSION_MAX_AGE_MS));
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, cookieOptions(undefined));
}

/** The signed-in user's id from a raw Cookie header, or null. Used by both the HTTP
 * routes and the Socket.IO handshake. */
function userIdFromCookieHeader(header) {
  const token = readCookie(header, SESSION_COOKIE);
  if (!token) return null;
  const payload = verify(token, 'session');
  return payload && typeof payload.sub === 'string' ? payload.sub : null;
}

// ── OAuth flow binding ───────────────────────────────────────────────────────
// The `state` sent to the provider must match one stored in this browser's cookie,
// so a callback can't be replayed into someone else's browser (login CSRF). The
// PKCE verifier rides along in the same signed, HttpOnly cookie.

function setOAuthCookie(res, flow) {
  const token = jwt.sign({ ...flow, purpose: 'oauth' }, signingKey(), {
    expiresIn: Math.floor(OAUTH_MAX_AGE_MS / 1000),
  });
  res.cookie(OAUTH_COOKIE, token, cookieOptions(OAUTH_MAX_AGE_MS, '/api/auth/oauth'));
}

function takeOAuthCookie(req, res) {
  res.clearCookie(OAUTH_COOKIE, cookieOptions(undefined, '/api/auth/oauth'));
  const token = readCookie(req.headers.cookie, OAUTH_COOKIE);
  return token ? verify(token, 'oauth') : null;
}

module.exports = {
  readCookie,
  setSessionCookie,
  clearSessionCookie,
  userIdFromCookieHeader,
  setOAuthCookie,
  takeOAuthCookie,
};
