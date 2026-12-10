const config = require('../config');
const db = require('../db');
const { graphUrl } = require('./send');
const { telegramApi, secretForToken } = require('./telegram');
const metaRate = require('./meta-rate');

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
    if (data.error) {
      if (metaRate.isRateLimitError(data.error)) {
        metaRate.markRateLimited();
        return { ok: false, error: metaRate.friendlyMessage(), rate_limited: true };
      }
      return { ok: false, error: data.error.message };
    }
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

  try {
    // Step 1: app-level webhook subscription. `messaging_referrals` carries the
    // click-to-message ad referral, but if the app/account does not allow it we
    // still subscribe to plain messages so the inbox keeps working.
    const result = await trySubscribe(
      (fields) =>
        `${graphUrl('facebook', `${creds.appId}/subscriptions`)}` +
        `?object=${encodeURIComponent(object)}` +
        `&callback_url=${encodeURIComponent(callbackUrl)}` +
        `&verify_token=${encodeURIComponent(verifyToken)}` +
        `&fields=${encodeURIComponent(fields)}` +
        `&access_token=${encodeURIComponent(appAccessToken)}`,
      fieldSetsFor(channel)
    );
    if (!result.ok) return result;

    return {
      ok: true,
      success: result.success,
      object,
      fields: result.fields,
      message: result.success ? 'Webhook subscribed' : 'Subscription failed',
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Meta accounts differ in which webhook fields they accept. Instagram in
// particular can reject a subscription as a whole if one field (for example
// messaging_referrals) is not enabled for that app/account. The inbox must keep
// working even then, so we try the rich field set first and fall back to plain
// messages. The ad attribution fields are a bonus, not a requirement.
const FULL_FIELDS = 'messages,messaging_postbacks,messaging_referrals';
const BASIC_FIELDS = 'messages,messaging_postbacks';
const MINIMAL_FIELDS = 'messages';

function fieldSetsFor(channel) {
  if (channel === 'whatsapp') return [MINIMAL_FIELDS];
  return [FULL_FIELDS, BASIC_FIELDS, MINIMAL_FIELDS];
}

// Returns the first field set Meta accepts. Only retries when the error looks
// like a field/parameter problem; token/permission errors are returned as-is.
async function trySubscribe(buildUrl, fieldSets) {
  let lastError = null;
  for (const fields of fieldSets) {
    const res = await fetch(buildUrl(fields), { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!data.error) {
      return { ok: true, success: data.success !== false, fields };
    }
    if (metaRate.isRateLimitError(data.error)) {
      metaRate.markRateLimited();
      lastError = metaRate.friendlyMessage();
      break;
    }
    lastError = data.error.message || data.error.type || `Subscription failed (HTTP ${res.status})`;
    const message = String(lastError).toLowerCase();
    if (!/field|parameter|unknown|invalid|not supported|#100|#10\b/.test(message)) break;
  }
  return { ok: false, error: lastError || 'Subscription failed' };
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
    const result = await trySubscribe(
      (fields) =>
        `${graphUrl(host, `${node}/subscribed_apps`)}` +
        `?subscribed_fields=${encodeURIComponent(fields)}` +
        `&access_token=${encodeURIComponent(creds.token)}`,
      fieldSetsFor(channel)
    );
    if (!result.ok) return result;
    return { ok: true, success: result.success, fields: result.fields };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { verifyToken, subscribeWebhook, subscribeAccount };
