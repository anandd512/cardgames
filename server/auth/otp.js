'use strict';

/**
 * Emailed one-time sign-in codes. There is no password: the code IS the credential,
 * so guessing is capped on several axes:
 *   - a code expires after CODE_TTL_MINUTES and works once;
 *   - MAX_ATTEMPTS wrong guesses burn it;
 *   - a new code can't be requested within RESEND_COOLDOWN_MS of the last one, and at
 *     most MAX_SENDS_PER_WINDOW codes per address per SEND_WINDOW_MS.
 * Worst case that's 25 guesses an hour against a 1-in-1,000,000 code.
 *
 * Only an HMAC of the code is stored, and the doc id is a hash of the address (Cosmos
 * ids can't contain '/', '?' or '#', all of which are legal in an email local part).
 */

const crypto = require('crypto');
const { signingKey } = require('./config');

const CODE_TTL_MINUTES = 10;
const CODE_TTL_MS = CODE_TTL_MINUTES * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;

class OtpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function codeDocId(email) {
  return crypto.createHash('sha256').update(`signin:${email}`).digest('hex');
}

function hashCode(email, code) {
  return crypto.createHmac('sha256', signingKey()).update(`${email}:${code}`).digest('hex');
}

/** Seconds Cosmos should keep the doc from now: long enough for both the code and the
 * send-rate window to run out. */
function ttlFor(doc, now) {
  const until = Math.max(doc.expiresAt, doc.windowStart + SEND_WINDOW_MS);
  return Math.max(1, Math.ceil((until - now) / 1000));
}

/** Creates the pending code for this address and returns it for the caller to send. */
async function issueCode(store, email, now = Date.now()) {
  const id = codeDocId(email);
  const existing = await store.getCode(id);

  if (existing && now - existing.issuedAt < RESEND_COOLDOWN_MS) {
    throw new OtpError(429, 'A code was just sent. Wait a few seconds before asking for another.');
  }
  const inWindow = existing && now - existing.windowStart < SEND_WINDOW_MS;
  const windowStart = inWindow ? existing.windowStart : now;
  const sends = inWindow ? existing.sends : 0;
  if (sends >= MAX_SENDS_PER_WINDOW) {
    throw new OtpError(429, 'Too many codes requested for this email. Try again in a little while.');
  }

  const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0');
  const doc = {
    id,
    codeHash: hashCode(email, code),
    attempts: 0,
    issuedAt: now,
    expiresAt: now + CODE_TTL_MS,
    windowStart,
    sends: sends + 1,
  };
  doc.ttl = ttlFor(doc, now);
  await store.putCode(doc);
  return code;
}

/** True exactly once for a correct, unexpired code. Returns the same `false` whether
 * the code never existed, expired, was burned by wrong guesses, or just doesn't match. */
async function consumeCode(store, email, rawCode, now = Date.now()) {
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s+/g, '') : '';
  if (!/^\d{6}$/.test(code)) return false;

  const doc = await store.getCode(codeDocId(email));
  if (!doc || !doc.codeHash || doc.expiresAt <= now) return false;

  const expected = Buffer.from(doc.codeHash, 'hex');
  const actual = Buffer.from(hashCode(email, code), 'hex');
  const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  // The doc is kept (minus the hash) rather than deleted so the send-rate window survives.
  const attempts = match ? doc.attempts : doc.attempts + 1;
  const spent = match || attempts >= MAX_ATTEMPTS;
  const next = { ...doc, attempts, codeHash: spent ? null : doc.codeHash };
  // Once a code has worked, asking for another (e.g. signing back in on another device)
  // needn't wait out the resend cooldown; the hourly send cap still applies.
  if (match) next.issuedAt = 0;
  next.ttl = ttlFor(next, now);
  await store.putCode(next);
  return match;
}

module.exports = { issueCode, consumeCode, OtpError, CODE_TTL_MINUTES, MAX_ATTEMPTS };
