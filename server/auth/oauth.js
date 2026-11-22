'use strict';

/**
 * Google and Microsoft sign-in, using the authorization-code flow with PKCE.
 *
 * The browser goes to the provider and comes back to /api/auth/oauth/<provider>/callback
 * on this server, which exchanges the code using a client secret that only lives in
 * app settings. The ID token comes straight from the provider's token endpoint over
 * TLS, so per OIDC Core §3.1.3.7 (6) its issuer is established by TLS rather than by
 * re-checking the signature; issuer, audience and expiry are still checked below.
 */

const crypto = require('crypto');

// Microsoft's fixed tenant id for personal (outlook.com / hotmail / live) accounts.
// Microsoft verifies those addresses itself. Work/school tenants can put any address
// in the `email` claim unless they've proven the domain (`xms_edov`).
const MICROSOFT_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

const PROVIDERS = {
  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdVar: 'GOOGLE_CLIENT_ID',
    clientSecretVar: 'GOOGLE_CLIENT_SECRET',
  },
  microsoft: {
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    clientIdVar: 'MICROSOFT_CLIENT_ID',
    clientSecretVar: 'MICROSOFT_CLIENT_SECRET',
  },
};

const SCOPE = 'openid email profile';

class OAuthError extends Error {}

function isOAuthProvider(value) {
  return value === 'google' || value === 'microsoft';
}

function credentials(provider) {
  const p = PROVIDERS[provider];
  return { ...p, clientId: process.env[p.clientIdVar], clientSecret: process.env[p.clientSecretVar] };
}

/** A fresh PKCE pair (RFC 7636, S256) and an unguessable state value. */
function newFlowSecrets() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  return { verifier, challenge, state };
}

function authorizeUrl(provider, { callbackUrl, state, challenge }) {
  const c = credentials(provider);
  const url = new URL(c.authorizeUrl);
  url.searchParams.set('client_id', c.clientId);
  url.searchParams.set('redirect_uri', callbackUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'select_account');
  if (provider === 'microsoft') url.searchParams.set('response_mode', 'query');
  return url.toString();
}

function decodeJwtPayload(token) {
  const part = typeof token === 'string' ? token.split('.')[1] : null;
  if (!part) throw new OAuthError('The sign-in provider returned a malformed token');
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf-8'));
}

function displayNameFrom(claims) {
  const name = [claims.given_name, claims.name].find((v) => typeof v === 'string' && v.trim());
  return name ? name.trim() : null;
}

/** Validates an ID token's claims and turns them into a sign-in identity. Exported
 * separately so the validation rules can be tested without a network call. */
function identityFromClaims(provider, claims, clientId, now = Math.floor(Date.now() / 1000)) {
  if (claims.aud !== clientId || typeof claims.exp !== 'number' || claims.exp < now - 60) {
    throw new OAuthError('The sign-in token failed validation');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) throw new OAuthError('The sign-in token has no subject');

  const rawEmail =
    typeof claims.email === 'string'
      ? claims.email
      : provider === 'microsoft' && typeof claims.preferred_username === 'string' && claims.preferred_username.includes('@')
        ? claims.preferred_username
        : null;
  const email = rawEmail ? rawEmail.trim().toLowerCase() : null;
  const name = displayNameFrom(claims);

  if (provider === 'google') {
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
      throw new OAuthError('The sign-in token failed validation');
    }
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    return { provider, subject: claims.sub, email, emailVerified: Boolean(email) && verified, name };
  }

  const tid = typeof claims.tid === 'string' ? claims.tid : '';
  if (claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) {
    throw new OAuthError('The sign-in token failed validation');
  }
  const edov = claims.xms_edov === true || claims.xms_edov === 'true' || claims.xms_edov === 1;
  return {
    provider,
    // `sub` is pairwise (unique per user per app registration) and stable.
    subject: claims.sub,
    email,
    emailVerified: Boolean(email) && typeof claims.email === 'string' && (tid === MICROSOFT_CONSUMER_TENANT || edov),
    name,
  };
}

async function exchangeCode(provider, { code, callbackUrl, verifier }) {
  const c = credentials(provider);
  const response = await fetch(c.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl,
      client_id: c.clientId,
      client_secret: c.clientSecret,
      code_verifier: verifier,
      ...(provider === 'microsoft' ? { scope: SCOPE } : {}),
    }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.id_token) {
    console.error(`[auth] ${provider} token exchange failed:`, json.error, json.error_description);
    throw new OAuthError('The sign-in provider rejected the request. Please try again.');
  }
  return identityFromClaims(provider, decodeJwtPayload(json.id_token), c.clientId);
}

module.exports = { isOAuthProvider, newFlowSecrets, authorizeUrl, exchangeCode, identityFromClaims, OAuthError };
