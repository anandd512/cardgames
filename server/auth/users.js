'use strict';

const crypto = require('crypto');

class AccountConflictError extends Error {}

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  // Deliberately loose: the real check is whether the emailed code arrives.
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** Same rules the game server applies to player names. */
function cleanDisplayName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[<>"'&]/g, '').slice(0, 20).trim();
}

function defaultNameFor(identity) {
  const fromProvider = cleanDisplayName(identity.name ? identity.name.split(/\s+/)[0] : '');
  if (fromProvider) return fromProvider;
  return identity.email ? cleanDisplayName(identity.email.split('@')[0]) : '';
}

function storedIdentity(identity) {
  return { provider: identity.provider, subject: identity.subject, email: identity.email };
}

/**
 * Resolves a sign-in to an account, creating one on first sign-in.
 *
 * 1. Same provider + subject seen before: that account.
 * 2. Otherwise, if the provider *verified* the email and an account already has that
 *    email: link this sign-in method to it. So Google, Microsoft and email codes for
 *    the same address all land in one account.
 * 3. Otherwise: a new account.
 *
 * An unverified email (e.g. a Microsoft work account whose tenant doesn't vouch for
 * the domain) is never used to link, never stored as the account's `email`, and can't
 * create an account that collides with an existing address. Otherwise anyone who can
 * set an arbitrary email claim on an identity provider could walk into, or squat on,
 * somebody else's account.
 */
async function findOrCreateUser(store, identity, now = new Date().toISOString()) {
  const touch = (u) => ({ ...u, lastSignInAt: now });

  const known = await store.findUserByIdentity(identity.provider, identity.subject);
  if (known) return (await store.updateUser(known.id, touch)) || known;

  const verifiedEmail = identity.emailVerified ? identity.email : null;
  if (verifiedEmail) {
    const byEmail = await store.findUserByEmail(verifiedEmail);
    if (byEmail) {
      const linked = await store.updateUser(byEmail.id, (u) =>
        touch({ ...u, identities: [...(u.identities || []), storedIdentity(identity)] }),
      );
      return linked || byEmail;
    }
  } else if (identity.email && (await store.findUserByEmail(identity.email))) {
    throw new AccountConflictError(
      `A CardArena account already uses ${identity.email}. Sign in with an email code for that address instead.`,
    );
  }

  return store.createUser({
    id: crypto.randomUUID(),
    email: verifiedEmail,
    identities: [storedIdentity(identity)],
    displayName: defaultNameFor(identity),
    avatar: null,
    stats: {},
    createdAt: now,
    lastSignInAt: now,
  });
}

/** What the browser gets to see about its own account. */
function publicProfile(user) {
  if (!user) return null;
  return {
    email: user.email || (user.identities || []).find((i) => i.email)?.email || null,
    displayName: user.displayName || '',
    avatar: user.avatar || null,
    providers: [...new Set((user.identities || []).map((i) => i.provider))],
    stats: user.stats || {},
  };
}

function applyGameResult(user, gameType, won) {
  const stats = user.stats || {};
  const current = stats[gameType] || { played: 0, won: 0 };
  return {
    ...user,
    stats: { ...stats, [gameType]: { played: current.played + 1, won: current.won + (won ? 1 : 0) } },
  };
}

module.exports = {
  AccountConflictError,
  normalizeEmail,
  cleanDisplayName,
  findOrCreateUser,
  publicProfile,
  applyGameResult,
};
