'use strict';

/**
 * Sign-in codes go out through Azure Communication Services Email, using its free
 * Azure Managed Domain sender (DoNotReply@<guid>.azurecomm.net). That needs no
 * domain purchase or DNS work, and SPF/DKIM/DMARC are already set up the moment
 * the domain resource finishes provisioning. See infra/main.bicep.
 *
 * Locally, with ACS not configured, the code is printed to the server console.
 */

const { isProduction } = require('./config');
const { CODE_TTL_MINUTES } = require('./otp');

let client = null;

function getClient() {
  if (!client) {
    const { EmailClient } = require('@azure/communication-email');
    client = new EmailClient(process.env.ACS_CONNECTION_STRING);
  }
  return client;
}

function messageFor(code) {
  const subject = `${code} is your CardArena sign-in code`;
  const plainText = [
    `Your CardArena sign-in code is ${code}.`,
    '',
    `It expires in ${CODE_TTL_MINUTES} minutes and can be used once.`,
    '',
    "If you didn't ask for this, you can ignore this email. Nobody can sign in without the code.",
  ].join('\n');
  // `code` is always exactly six digits (see otp.js), so it's safe to interpolate.
  const html = `<div style="font-family:Segoe UI,Helvetica,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#1b2340">
  <p style="font-size:18px;margin:0 0 4px"><strong>&spades; CardArena</strong></p>
  <p style="margin:16px 0 8px">Your sign-in code is</p>
  <p style="font-size:32px;font-weight:700;letter-spacing:8px;margin:0 0 16px">${code}</p>
  <p style="margin:0 0 16px">It expires in ${CODE_TTL_MINUTES} minutes and can be used once.</p>
  <p style="color:#6b7390;font-size:13px;margin:0">If you didn't ask for this, you can ignore this email. Nobody can sign in without the code.</p>
</div>`;
  return { subject, plainText, html };
}

async function sendSignInCode(email, code) {
  const configured = process.env.ACS_CONNECTION_STRING && process.env.ACS_SENDER_ADDRESS;
  if (!configured) {
    if (isProduction) throw new Error('ACS_CONNECTION_STRING / ACS_SENDER_ADDRESS are not configured');
    console.log(`[auth] (dev) sign-in code for ${email}: ${code}`);
    return;
  }
  // beginSend resolves once ACS has accepted the message; delivery is then tracked in
  // the background so the player isn't left waiting on the poll before typing the code.
  const poller = await getClient().beginSend({
    senderAddress: process.env.ACS_SENDER_ADDRESS,
    content: messageFor(code),
    recipients: { to: [{ address: email }] },
  });
  poller.pollUntilDone().catch((err) => console.error('[auth] sign-in email delivery failed:', err.message));
}

module.exports = { sendSignInCode, messageFor };
