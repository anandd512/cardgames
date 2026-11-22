'use strict';

const crypto = require('crypto');

// App Service always sets WEBSITE_SITE_NAME, so a deploy counts as production even
// if NODE_ENV was never configured there.
const isProduction = Boolean(process.env.WEBSITE_SITE_NAME) || process.env.NODE_ENV === 'production';

let devSigningKey = null;

/** HMAC key for session cookies, OAuth state and stored code hashes. Locally, a
 * random per-process key keeps `npm start` working with zero setup (sessions just
 * reset on restart). In production it must be configured, or sign-in stays off. */
function signingKey() {
  const key = process.env.AUTH_SIGNING_KEY;
  if (key) return key;
  if (isProduction) throw new Error('AUTH_SIGNING_KEY is not configured');
  if (!devSigningKey) {
    devSigningKey = crypto.randomBytes(32).toString('base64');
    console.warn('[auth] AUTH_SIGNING_KEY not set: using a temporary key, sessions reset on restart');
  }
  return devSigningKey;
}

function has(...names) {
  return names.every((n) => Boolean(process.env[n]));
}

/** Which sign-in methods are usable right now. In production every piece must be
 * really configured (an in-memory user store would lose accounts on each restart,
 * and codes logged to the console would never reach anyone). Locally they fall back
 * to in-memory storage and console-logged codes. */
function authConfig() {
  const storeReady = has('COSMOS_CONNECTION_STRING') || !isProduction;
  const keyReady = has('AUTH_SIGNING_KEY') || !isProduction;
  const enabled = storeReady && keyReady;
  return {
    enabled,
    email: enabled && (has('ACS_CONNECTION_STRING', 'ACS_SENDER_ADDRESS') || !isProduction),
    google: enabled && has('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'),
    microsoft: enabled && has('MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'),
  };
}

module.exports = { isProduction, signingKey, authConfig };
