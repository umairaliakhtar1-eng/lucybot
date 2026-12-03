const config = require('../config');
const db = require('../db');
const { graphUrl } = require('./send');
const { telegramApi, secretForToken } = require('./telegram');

// Verify a token against the Meta Graph - if the token is valid, we also get
// the account name/ID, which is ideal for showing in the UI.
async function verifyToken(channel, creds) {
  if (!creds || !creds.token) {
    return { ok: false, error: 'Access token missing' };
  }

  if (channel === 'telegram') {
    const result = await telegramApi(creds.token, 'getMe', {});
    if (!result.ok) return { ok: false, error: result.error };
    const bot = result.data || {};
    return {
      ok: true,
      id: bot.id ? String(bot.id) : null,
      name: [bot.first_name, bot.last_name].filter(Boolean).join(' ') || bot.username || null,
      username: bot.username || null,
    };
  }

  const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';
  const node = creds.accountId || 'me';
  try {
    const res = await fetch(
      `${graphUrl(host, node)}?fields=id,name,username&access_token=${encodeURIComponent(creds.token)}`
    );
    const data = await res.json();
    if (data.error) return { ok: false, error: data.error.message };
    if (data.id) {
      return {
        ok: true,
        id: data.id,
        name: data.name || data.username || null,
        username: data.username || null,
      };
    }
    return { ok: false, error: 'Token is valid but no account was found' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Subscribes the webhook to the Meta app (page/instagram/whatsapp).
// Two steps: app-level subscription + page/IG-level subscribe.
async function subscribeWebhook(channel, creds, callbackUrl) {
  if (!creds || !creds.token) return { ok: false, error: 'Access token missing' };
  if (!callbackUrl) return { ok: false, error: 'A public callback URL is required (on the server public host)' };

  // Telegram sets its webhook automatically. We put a hash of the token in the
  // URL so updates reach the right bot in a multi-bot setup, and secret_token
  // confirms the request was sent by Telegram.
  if (channel === 'telegram') {
    // The URL contains a hash of the token, not the connection id. A Render
    // deploy can reset the DB and change the connection id, but as long as the
    // token stays the same the hash stays the same - the webhook still reaches
    // the right place.
    const secret = secretForToken(creds.token);
    const url = `${callbackUrl.replace(/\/$/, '')}/telegram/${secret}`;
    const result = await telegramApi(creds.token, 'setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message'],
      drop_pending_updates: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return {
      ok: true,
      success: true,
      object: 'telegram',
      message: 'Telegram webhook set',
      url,
    };
  }

  if (!creds.appId) return { ok: false, error: 'App ID is missing - it is required for subscription' };

  const objectMap = {
    facebook: 'page',
    instagram: 'instagram',
    whatsapp: 'whatsapp_business_account',
  };
  const object = objectMap[channel];
  if (!object) return { ok: false, error: `Channel ${channel} is not supported` };

  const verifyToken = creds.verifyToken || config.verifyToken;
  if (!verifyToken) return { ok: false, error: 'Verify token missing' };

  // The app-level /subscriptions endpoint only accepts an APP access token
  // ({app-id}|{app-secret}); a page token makes Meta return a
  // "(#15) app access_token" error. The app secret is only available when it
  // has been saved in the connection.
  const appAccessToken = creds.appSecret ? `${creds.appId}|${creds.appSecret}` : creds.token;
  // `messaging_referrals` is what Meta uses for click-to-message ad referral
  // events (the ad id/ref attached to a new conversation).
  const webhookFields =
    channel === 'whatsapp' ? 'messages' : 'messages,messaging_postbacks,messaging_referrals';

  try {
    // Step 1: app-level webhook subscription
    const url =
      `${graphUrl('facebook', `${creds.appId}/subscriptions`)}` +
      `?object=${encodeURIComponent(object)}` +
      `&callback_url=${encodeURIComponent(callbackUrl)}` +
      `&verify_token=${encodeURIComponent(verifyToken)}` +
      `&fields=${encodeURIComponent(webhookFields)}` +
      `&access_token=${encodeURIComponent(appAccessToken)}`;

    const res = await fetch(url, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (data.error) {
      return { ok: false, error: data.error.message || 'Subscription failed' };
    }

    return {
      ok: true,
      success: data.success !== false,
      object,
      message: data.success === false ? 'Subscription failed' : 'Webhook subscribed',
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Links the Page/IG account to the app (page-level subscribe).
async function subscribeAccount(channel, creds) {
  if (!creds || !creds.token) return { ok: false, error: 'Access token missing' };
  // Telegram has no page/IG-style account-level subscribe - the webhook is
  // attached directly to the bot via setWebhook.
  if (channel === 'telegram') return { ok: true, success: true };
  if (!creds.accountId) return { ok: false, error: 'Account ID is missing' };

  // For Instagram, account_id = IG account id; for a Page, the page id.
  const node = channel === 'whatsapp' ? creds.accountId : creds.accountId;
  const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';

  try {
    // Meta requires `subscribed_fields` explicitly, otherwise:
    // "(#100) The parameter subscribed_fields is required."
    const fields =
      channel === 'whatsapp' ? 'messages' : 'messages,messaging_postbacks,messaging_referrals';
    const url =
      `${graphUrl(host, `${node}/subscribed_apps`)}` +
      `?subscribed_fields=${encodeURIComponent(fields)}` +
      `&access_token=${encodeURIComponent(creds.token)}`;
    const res = await fetch(url, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (data.error) return { ok: false, error: data.error.message };
    return { ok: true, success: data.success !== false };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { verifyToken, subscribeWebhook, subscribeAccount };
