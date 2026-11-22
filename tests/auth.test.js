'use strict';

process.env.AUTH_SIGNING_KEY = 'test-signing-key-test-signing-key';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');

const { createAuth } = require('../server/auth');
const { createMemoryStore } = require('../server/auth/store');
const { identityFromClaims } = require('../server/auth/oauth');
const otp = require('../server/auth/otp');

const ALL_ON = () => ({ enabled: true, email: true, google: true, microsoft: true });
const MS_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

/** A throwaway server with the auth router, an in-memory store, captured emails and a
 * fake OAuth token exchange. Returns helpers bound to it. */
async function setup(t, { exchangeIdentity } = {}) {
  const sent = [];
  const store = createMemoryStore();
  const exchanges = [];
  const auth = createAuth({
    store,
    config: ALL_ON,
    allowedAvatars: ['ironman', 'thor'],
    sendCode: async (email, code) => sent.push({ email, code }),
    exchangeCode: async (provider, args) => {
      exchanges.push({ provider, ...args });
      return exchangeIdentity(provider, args);
    },
  });
  const app = express();
  app.use(auth.router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const jar = new Map();
  async function call(method, path, { body, headers = {}, raw = false } = {}) {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: {
        ...(body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const expired = attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim())) || value === '';
      if (expired) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* redirects and plain text */
    }
    return { status: res.status, json, location: res.headers.get('location'), headers: res.headers };
  }

  async function signInWithEmail(email) {
    await call('POST', '/api/auth/email/start', { body: { email } });
    const { code } = sent.filter((m) => m.email === email.toLowerCase()).at(-1);
    return call('POST', '/api/auth/email/verify', { body: { email, code } });
  }

  async function signInWithOAuth(provider) {
    const start = await call('GET', `/api/auth/oauth/${provider}/start`);
    const state = new URL(start.location).searchParams.get('state');
    return call('GET', `/api/auth/oauth/${provider}/callback?code=abc&state=${encodeURIComponent(state)}`);
  }

  return { call, jar, sent, store, auth, exchanges, signInWithEmail, signInWithOAuth };
}

test('config reports the available sign-in methods', async (t) => {
  const { call } = await setup(t);
  const res = await call('GET', '/api/auth/config');
  assert.deepEqual(res.json, { enabled: true, email: true, google: true, microsoft: true });
});

test('email code signs in, creates the account, and the session cookie works', async (t) => {
  const { call, sent, jar } = await setup(t);

  assert.deepEqual((await call('GET', '/api/me')).json, { user: null });

  const start = await call('POST', '/api/auth/email/start', { body: { email: '  Priya@Example.com ' } });
  assert.equal(start.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].email, 'priya@example.com');
  assert.match(sent[0].code, /^\d{6}$/);

  const wrong = String((Number(sent[0].code) + 1) % 1000000).padStart(6, '0');
  assert.equal((await call('POST', '/api/auth/email/verify', { body: { email: 'priya@example.com', code: wrong } })).status, 401);
  assert.equal(jar.has('ca_session'), false);

  const ok = await call('POST', '/api/auth/email/verify', { body: { email: 'PRIYA@example.com', code: sent[0].code } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.email, 'priya@example.com');
  assert.equal(ok.json.user.displayName, 'priya');
  assert.deepEqual(ok.json.user.providers, ['email']);
  const cookieLine = ok.headers.getSetCookie().find((l) => l.startsWith('ca_session='));
  assert.match(cookieLine, /HttpOnly/i);
  assert.match(cookieLine, /SameSite=Lax/i);

  const me = await call('GET', '/api/me');
  assert.equal(me.json.user.email, 'priya@example.com');
  assert.equal('id' in me.json.user, false, 'internal ids stay server-side');

  // Codes are single-use.
  const replay = await call('POST', '/api/auth/email/verify', { body: { email: 'priya@example.com', code: sent[0].code } });
  assert.equal(replay.status, 401);

  await call('POST', '/api/auth/logout');
  assert.deepEqual((await call('GET', '/api/me')).json, { user: null });
});

test('signing in again with email returns the same account', async (t) => {
  const { call, signInWithEmail } = await setup(t);
  await signInWithEmail('sam@example.com');
  await call('PATCH', '/api/me', { body: { displayName: 'Sammy' } });
  await call('POST', '/api/auth/logout');

  const again = await signInWithEmail('sam@example.com');
  assert.equal(again.json.user.displayName, 'Sammy');
});

test('too many wrong guesses burn the code', async (t) => {
  const { call, sent } = await setup(t);
  await call('POST', '/api/auth/email/start', { body: { email: 'a@example.com' } });
  const { code } = sent[0];
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < otp.MAX_ATTEMPTS; i++) {
    assert.equal((await call('POST', '/api/auth/email/verify', { body: { email: 'a@example.com', code: wrong } })).status, 401);
  }
  const late = await call('POST', '/api/auth/email/verify', { body: { email: 'a@example.com', code } });
  assert.equal(late.status, 401);
});

test('a new code cannot be requested straight away, nor too often per hour', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('POST', '/api/auth/email/start', { body: { email: 'b@example.com' } })).status, 200);
  const again = await call('POST', '/api/auth/email/start', { body: { email: 'b@example.com' } });
  assert.equal(again.status, 429);

  const store = createMemoryStore();
  let now = Date.now();
  for (let i = 0; i < 5; i++, now += 31_000) await otp.issueCode(store, 'c@example.com', now);
  await assert.rejects(otp.issueCode(store, 'c@example.com', now), (err) => err.status === 429);
  // ...but the window resets after an hour.
  await otp.issueCode(store, 'c@example.com', now + 60 * 60 * 1000);
});

test('codes expire', async () => {
  const store = createMemoryStore();
  const now = Date.now();
  const code = await otp.issueCode(store, 'd@example.com', now);
  assert.equal(await otp.consumeCode(store, 'd@example.com', code, now + 11 * 60 * 1000), false);
});

test('only a hash of the code is stored', async () => {
  const store = createMemoryStore();
  let saved;
  const spy = { ...store, putCode: async (doc) => ((saved = doc), store.putCode(doc)) };
  const code = await otp.issueCode(spy, 'e@example.com');
  assert.equal(JSON.stringify(saved).includes(code), false);
  assert.equal(/[/?#]/.test(saved.id), false, 'doc id is safe for Cosmos');
});

test('state-changing requests must be same-origin JSON', async (t) => {
  const { call } = await setup(t);
  const crossSite = await call('POST', '/api/auth/email/start', {
    body: { email: 'x@example.com' },
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(crossSite.status, 403);

  const form = await call('POST', '/api/auth/email/start', {
    body: 'email=x%40example.com',
    raw: true,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(form.status, 415);
});

test('invalid emails are rejected', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('POST', '/api/auth/email/start', { body: { email: 'not-an-email' } })).status, 400);
  assert.equal((await call('POST', '/api/auth/email/start', { body: {} })).status, 400);
});

test('profile updates are validated', async (t) => {
  const { call, signInWithEmail } = await setup(t);
  assert.equal((await call('PATCH', '/api/me', { body: { displayName: 'X' } })).status, 401);
  await signInWithEmail('f@example.com');

  const ok = await call('PATCH', '/api/me', { body: { displayName: '<b>Thor fan</b> with a very long name', avatar: 'thor' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.displayName, 'bThor fan/b with a v'); // tags stripped, 20 chars max
  assert.equal(ok.json.user.avatar, 'thor');

  assert.equal((await call('PATCH', '/api/me', { body: { avatar: 'batman' } })).status, 400);
  assert.equal((await call('PATCH', '/api/me', { body: { displayName: '   ' } })).status, 400);
});

test('OAuth start binds state + PKCE to the browser; callback signs in', async (t) => {
  const ctx = await setup(t, {
    exchangeIdentity: (provider) => ({ provider, subject: 'g-123', email: 'gia@gmail.com', emailVerified: true, name: 'Gia Rossi' }),
  });
  const start = await ctx.call('GET', '/api/auth/oauth/google/start');
  assert.equal(start.status, 302);
  const url = new URL(start.location);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('redirect_uri'), /\/api\/auth\/oauth\/google\/callback$/);
  assert.ok(ctx.jar.has('ca_oauth'));

  const state = url.searchParams.get('state');
  const cb = await ctx.call('GET', `/api/auth/oauth/google/callback?code=abc&state=${encodeURIComponent(state)}`);
  assert.equal(cb.status, 302);
  assert.equal(cb.location, '/');
  assert.equal(ctx.jar.has('ca_oauth'), false, 'flow cookie is one-shot');

  // The verifier handed to the token exchange matches the challenge sent to Google.
  const { verifier } = ctx.exchanges[0];
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));

  const me = await ctx.call('GET', '/api/me');
  assert.equal(me.json.user.email, 'gia@gmail.com');
  assert.equal(me.json.user.displayName, 'Gia');
  assert.deepEqual(me.json.user.providers, ['google']);
});

test('OAuth callback with a mismatched or missing state is refused', async (t) => {
  const ctx = await setup(t, { exchangeIdentity: () => assert.fail('must not exchange') });
  await ctx.call('GET', '/api/auth/oauth/google/start');
  const bad = await ctx.call('GET', '/api/auth/oauth/google/callback?code=abc&state=forged');
  assert.equal(bad.location, '/?auth_error=expired');

  ctx.jar.clear(); // a different browser: no flow cookie at all
  const noCookie = await ctx.call('GET', '/api/auth/oauth/google/callback?code=abc&state=whatever');
  assert.equal(noCookie.location, '/?auth_error=expired');
  assert.equal(ctx.jar.has('ca_session'), false);

  const cancelled = await ctx.call('GET', '/api/auth/oauth/microsoft/callback?error=access_denied');
  assert.equal(cancelled.location, '/?auth_error=cancelled');
});

test('Google/Microsoft with a verified email link to the existing email account', async (t) => {
  let next;
  const ctx = await setup(t, { exchangeIdentity: () => next });
  await ctx.signInWithEmail('lee@outlook.com');
  await ctx.call('PATCH', '/api/me', { body: { displayName: 'Lee' } });
  await ctx.call('POST', '/api/auth/logout');

  next = { provider: 'microsoft', subject: 'ms-1', email: 'lee@outlook.com', emailVerified: true, name: 'Lee K' };
  await ctx.signInWithOAuth('microsoft');
  const me = await ctx.call('GET', '/api/me');
  assert.equal(me.json.user.displayName, 'Lee', 'same account, not a new one');
  assert.deepEqual(me.json.user.providers.sort(), ['email', 'microsoft']);
});

test('an unverified provider email cannot take over an existing account', async (t) => {
  let next;
  const ctx = await setup(t, { exchangeIdentity: () => next });
  await ctx.signInWithEmail('boss@contoso.com');
  await ctx.call('POST', '/api/auth/logout');

  next = { provider: 'microsoft', subject: 'ms-evil', email: 'boss@contoso.com', emailVerified: false, name: 'Mallory' };
  const res = await ctx.signInWithOAuth('microsoft');
  assert.equal(res.location, '/?auth_error=conflict');
  assert.equal(ctx.jar.has('ca_session'), false);
});

test('game results accumulate on the account', async (t) => {
  const ctx = await setup(t);
  await ctx.signInWithEmail('stats@example.com');
  const user = await ctx.store.findUserByEmail('stats@example.com');

  await ctx.auth.recordGameResult(user.id, 'judgement', true);
  await ctx.auth.recordGameResult(user.id, 'judgement', false);
  await ctx.auth.recordGameResult(user.id, 'dehla', true);

  const me = await ctx.call('GET', '/api/me');
  assert.deepEqual(me.json.user.stats, { judgement: { played: 2, won: 1 }, dehla: { played: 1, won: 1 } });
});

test('deleting the account signs out and erases it', async (t) => {
  const ctx = await setup(t);
  await ctx.signInWithEmail('bye@example.com');
  assert.equal((await ctx.call('DELETE', '/api/me')).status, 200);
  assert.equal(ctx.jar.has('ca_session'), false);
  assert.equal(await ctx.store.findUserByEmail('bye@example.com'), null);
});

test('userIdForSocket reads the session from the handshake cookie', async (t) => {
  const ctx = await setup(t);
  await ctx.signInWithEmail('sock@example.com');
  const user = await ctx.store.findUserByEmail('sock@example.com');
  const socket = { request: { headers: { cookie: `other=1; ca_session=${ctx.jar.get('ca_session')}` } } };
  assert.equal(ctx.auth.userIdForSocket(socket), user.id);
  assert.equal(ctx.auth.userIdForSocket({ request: { headers: { cookie: 'ca_session=forged.token.here' } } }), null);
  assert.equal(ctx.auth.userIdForSocket({ request: { headers: {} } }), null);
});

test('disabled methods are not reachable', async (t) => {
  const auth = createAuth({ store: createMemoryStore(), config: () => ({ enabled: true, email: true, google: false, microsoft: false }) });
  const app = express();
  app.use(auth.router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/oauth/google/start`, { redirect: 'manual' });
  assert.equal(res.status, 404);
});

test('ID token claims: issuer, audience and email verification rules', () => {
  const now = 1_700_000_000;
  const google = { iss: 'https://accounts.google.com', aud: 'gid', exp: now + 60, sub: 's1', email: 'A@Gmail.com', email_verified: true, given_name: 'Ann' };
  assert.deepEqual(identityFromClaims('google', google, 'gid', now), {
    provider: 'google', subject: 's1', email: 'a@gmail.com', emailVerified: true, name: 'Ann',
  });
  assert.equal(identityFromClaims('google', { ...google, email_verified: false }, 'gid', now).emailVerified, false);
  assert.throws(() => identityFromClaims('google', { ...google, aud: 'other' }, 'gid', now));
  assert.throws(() => identityFromClaims('google', { ...google, exp: now - 3600 }, 'gid', now));
  assert.throws(() => identityFromClaims('google', { ...google, iss: 'https://evil.example' }, 'gid', now));

  const consumer = {
    iss: `https://login.microsoftonline.com/${MS_CONSUMER_TENANT}/v2.0`, tid: MS_CONSUMER_TENANT,
    aud: 'mid', exp: now + 60, sub: 'm1', email: 'x@outlook.com', name: 'Xu Li',
  };
  assert.equal(identityFromClaims('microsoft', consumer, 'mid', now).emailVerified, true);

  const work = { ...consumer, tid: 'tenant-2', iss: 'https://login.microsoftonline.com/tenant-2/v2.0', email: 'x@contoso.com' };
  assert.equal(identityFromClaims('microsoft', work, 'mid', now).emailVerified, false, 'work tenant without xms_edov');
  assert.equal(identityFromClaims('microsoft', { ...work, xms_edov: true }, 'mid', now).emailVerified, true);
  assert.throws(() => identityFromClaims('microsoft', { ...work, iss: `https://login.microsoftonline.com/${MS_CONSUMER_TENANT}/v2.0` }, 'mid', now));
});
