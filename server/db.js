const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const config = require('./config');
const { encrypt, decrypt, mask } = require('./services/crypto');
const dbSnapshot = require('./services/db-snapshot');

// Schedule an R2 snapshot (debounced) right after every message write, so
// agent attribution and the new message are persisted before a deploy.
function touchSnapshot() {
  try {
    dbSnapshot.requestSnapshot();
  } catch {}
}

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
const db = new DatabaseSync(config.dbFile);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT 'Unknown',
  status TEXT NOT NULL DEFAULT 'open',
  assigned_agent_id INTEGER REFERENCES agents(id),
  unread INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversations(channel);
CREATE INDEX IF NOT EXISTS idx_conv_status ON conversations(status);
CREATE INDEX IF NOT EXISTS idx_conv_last_msg ON conversations(last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conv_agent ON conversations(assigned_agent_id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'text',
  meta_id TEXT,
  agent_id INTEGER REFERENCES agents(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_latest ON messages(conversation_id, id DESC);

CREATE TABLE IF NOT EXISTS connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  app_id TEXT,
  app_secret_enc TEXT,
  account_id TEXT,
  token_enc TEXT,
  verify_token_enc TEXT,
  api_host TEXT NOT NULL DEFAULT 'facebook',
  extra TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_conn_channel ON connections(channel, enabled);

CREATE TABLE IF NOT EXISTS scripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by INTEGER REFERENCES agents(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_scripts_created ON scripts(created_at DESC);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

// -------------------------------------------------- additive migrations
const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
if (!agentCols.includes('role')) {
  db.exec(`ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'`);
}
if (!agentCols.includes('photo')) {
  db.exec(`ALTER TABLE agents ADD COLUMN photo TEXT`);
}
const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
if (!convCols.includes('note')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN note TEXT`);
}
if (!convCols.includes('photo')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN photo TEXT`);
}
const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
if (!msgCols.includes('media_type')) {
  db.exec(`ALTER TABLE messages ADD COLUMN media_type TEXT`);
}
if (!msgCols.includes('media_url')) {
  db.exec(`ALTER TABLE messages ADD COLUMN media_url TEXT`);
}
if (!msgCols.includes('sender')) {
  db.exec(`ALTER TABLE messages ADD COLUMN sender TEXT DEFAULT 'customer'`);
}
if (!msgCols.includes('reply_to_id')) {
  db.exec(`ALTER TABLE messages ADD COLUMN reply_to_id INTEGER`);
}
// "Edit" feature: Meta cannot change an already-sent message, so the
// corrected text becomes a new message and the old one is marked here
// (shown as "(edited)" in the UI).
if (!msgCols.includes('edited_at')) {
  db.exec(`ALTER TABLE messages ADD COLUMN edited_at INTEGER`);
}
if (!msgCols.includes('superseded_by')) {
  db.exec(`ALTER TABLE messages ADD COLUMN superseded_by INTEGER`);
}
if (!convCols.includes('connection_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN connection_id INTEGER REFERENCES connections(id)`);
}
// Assignment highlight: when an admin assigns a chat to an agent, the flag
// becomes 1; when the assigned agent opens that chat themselves, it becomes 0
// (until then it stays red in the list).
if (!convCols.includes('assign_pending')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN assign_pending INTEGER NOT NULL DEFAULT 0`);
}
if (!convCols.includes('blocked')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0`);
}
if (!msgCols.includes('deleted_at')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_at INTEGER`);
}
if (!msgCols.includes('deleted_by')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_by INTEGER`);
}
if (!msgCols.includes('deleted_by_name')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_by_name TEXT`);
}
if (!msgCols.includes('deleted_body')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_body TEXT`);
}
if (!msgCols.includes('deleted_media_type')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_media_type TEXT`);
}
if (!msgCols.includes('deleted_media_url')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_media_url TEXT`);
}
if (!convCols.includes('pinned_message_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN pinned_message_id INTEGER REFERENCES messages(id)`);
}
if (!convCols.includes('archived')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
}
if (!convCols.includes('pinned_at')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN pinned_at INTEGER`);
}
if (!convCols.includes('deleted_at')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_at INTEGER`);
}
if (!convCols.includes('deleted_by')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_by INTEGER`);
}
if (!convCols.includes('deleted_by_name')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_by_name TEXT`);
}
// Telegram customer identity. Telegram does not expose a phone number unless
// the user explicitly shares a contact, so these fields are best-effort.
if (!convCols.includes('telegram_user_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_user_id TEXT`);
}
if (!convCols.includes('telegram_username')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_username TEXT`);
}
if (!convCols.includes('telegram_phone')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_phone TEXT`);
}
if (!convCols.includes('telegram_photo_checked')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_photo_checked INTEGER NOT NULL DEFAULT 0`);
}
// Click-to-message ad attribution. Meta sends referral data on the first
// message (Messenger/Instagram) or on the CTWA message (WhatsApp). We keep
// the first useful value so later messages in the same thread do not
// overwrite the source of the conversation.
const adColumns = {
  ad_id: 'TEXT',
  ad_ref: 'TEXT',
  ad_source: 'TEXT',
  ad_campaign: 'TEXT',
  ad_title: 'TEXT',
  ad_content: 'TEXT',
  ad_raw: 'TEXT',
};
for (const [column, type] of Object.entries(adColumns)) {
  if (!convCols.includes(column)) {
    db.exec(`ALTER TABLE conversations ADD COLUMN ${column} ${type}`);
  }
}

// The original schema had UNIQUE(channel, external_id), which meant one person
// could not have a chat with two accounts on the same channel (for example the
// same Telegram user talking to two different bots - the second webhook insert
// hit the old constraint and the chat was silently dropped). Rebuild the table
// once without that constraint; uniqueness is now per connection.
const convTableSql = db
  .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
  .get();
if (convTableSql && /UNIQUE\s*\(\s*channel\s*,\s*external_id\s*\)/i.test(convTableSql.sql)) {
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    db.exec(`
      CREATE TABLE conversations_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        external_id TEXT NOT NULL,
        contact_name TEXT NOT NULL DEFAULT 'Unknown',
        status TEXT NOT NULL DEFAULT 'open',
        assigned_agent_id INTEGER REFERENCES agents(id),
        unread INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        photo TEXT,
        connection_id INTEGER REFERENCES connections(id),
        assign_pending INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        pinned_message_id INTEGER REFERENCES messages(id),
        archived INTEGER NOT NULL DEFAULT 0,
        pinned_at INTEGER,
        deleted_at INTEGER,
        deleted_by INTEGER,
        deleted_by_name TEXT,
        telegram_user_id TEXT,
        telegram_username TEXT,
        telegram_phone TEXT,
        telegram_photo_checked INTEGER NOT NULL DEFAULT 0,
        ad_id TEXT,
        ad_ref TEXT,
        ad_source TEXT,
        ad_campaign TEXT,
        ad_title TEXT,
        ad_content TEXT,
        ad_raw TEXT
      )
    `);
    db.exec(`
      INSERT INTO conversations_new (
        id, channel, external_id, contact_name, status, assigned_agent_id, unread,
        last_message_at, created_at, note, photo, connection_id, assign_pending, blocked,
        pinned_message_id, archived, pinned_at, deleted_at, deleted_by, deleted_by_name,
        telegram_user_id, telegram_username, telegram_phone, telegram_photo_checked,
        ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw
      )
      SELECT
        id, channel, external_id, contact_name, status, assigned_agent_id, unread,
        last_message_at, created_at, note, photo, connection_id, assign_pending, blocked,
        pinned_message_id, archived, pinned_at, deleted_at, deleted_by, deleted_by_name,
        telegram_user_id, telegram_username, telegram_phone, telegram_photo_checked,
        ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw
      FROM conversations
    `);
    db.exec('DROP TABLE conversations');
    db.exec('ALTER TABLE conversations_new RENAME TO conversations');
    db.exec('COMMIT');
    console.log('[db] conversations table rebuilt: uniqueness is now per connection');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('[db] conversations table rebuild failed:', e.message);
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
// The 4 listing indexes are dropped with the old table during the rebuild, so
// they are (re)created here; the two identity indexes replace the old UNIQUE.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversations(channel);
  CREATE INDEX IF NOT EXISTS idx_conv_status ON conversations(status);
  CREATE INDEX IF NOT EXISTS idx_conv_last_msg ON conversations(last_message_at DESC);
  CREATE INDEX IF NOT EXISTS idx_conv_agent ON conversations(assigned_agent_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_identity
    ON conversations(channel, external_id, connection_id)
    WHERE connection_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_identity_legacy
    ON conversations(channel, external_id)
    WHERE connection_id IS NULL;
`);

db.prepare(`UPDATE agents SET role = 'admin' WHERE email = ? AND role != 'owner'`).run(config.adminEmail);

// With emoji/sticker messages, Meta sometimes sends a profile picture CDN URL
// in attachments. It used to be mistakenly saved into media_url, producing a
// long "📄 https://scontent...stp=cp0_dst-jpg..." in chat. Clean up such old
// rows (it was not a media URL, so the message text remains).
try {
  const cleaned = db
    .prepare(
      `UPDATE messages
          SET media_url = NULL, media_type = NULL
        WHERE media_url LIKE '%stp=cp0_dst-jpg%'
           OR media_url LIKE '%platform-lookaside.fbsbx.com%'
           OR media_type IN ('fallback', 'share', 'template', 'story_mention')`
    )
    .run();
  if (cleaned.changes) {
    console.log(`[db] cleaned ${cleaned.changes} old emoji/profile-pic media rows`);
  }
} catch (e) {
  console.warn('[db] media cleanup skip:', e.message);
}

// Old Instagram connections that have a Facebook Login token (EAA...) but
// api_host set to 'instagram' - move them to graph.facebook.com.
try {
  const igRows = db
    .prepare("SELECT id, token_enc FROM connections WHERE channel = 'instagram' AND api_host = 'instagram'")
    .all();
  for (const row of igRows) {
    const token = decrypt(row.token_enc);
    if (token && !token.startsWith('IGAA')) {
      db.prepare("UPDATE connections SET api_host = 'facebook' WHERE id = ?").run(row.id);
      console.log(`[db] moved Instagram connection ${row.id} to the facebook host`);
    }
  }
} catch (e) {
  console.warn(`[db] instagram api_host migration fail: ${e.message}`);
}

const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- agents
// Admin account (below the owner). Email/password stay in sync with config
// (env), so changing ADMIN_EMAIL / ADMIN_PASSWORD also affects an existing DB.
// We only touch the seeded admin — other admins created by the owner are left
// as they are.
const LEGACY_ADMIN_EMAIL = 'admin@omnichannel.local';

function seedAdmin() {
  const target = findAgentByEmail(config.adminEmail) || findAgentByEmail(LEGACY_ADMIN_EMAIL);

  if (!target) {
    // No agents at all? Create a new admin. If the owner deleted the seeded
    // admin, do not bring it back to life.
    const any = db.prepare('SELECT id FROM agents LIMIT 1').get();
    if (any) return;
    db.prepare("INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, 'admin', ?)")
      .run(config.adminEmail, config.adminName, bcrypt.hashSync(config.adminPassword, 10));
    console.log(`[db] Seeded admin agent: ${config.adminEmail}`);
    return;
  }

  if (target.role === 'owner') return; // do not touch the owner account

  if (target.email !== config.adminEmail) {
    db.prepare('UPDATE agents SET email = ? WHERE id = ?').run(config.adminEmail, target.id);
    console.log(`[db] Admin email updated: ${config.adminEmail}`);
  }
  if (target.role !== 'admin') {
    db.prepare("UPDATE agents SET role = 'admin' WHERE id = ?").run(target.id);
  }
  const current = db.prepare('SELECT password_hash FROM agents WHERE id = ?').get(target.id);
  if (!current || !bcrypt.compareSync(config.adminPassword, current.password_hash)) {
    db.prepare('UPDATE agents SET password_hash = ? WHERE id = ?')
      .run(bcrypt.hashSync(config.adminPassword, 10), target.id);
    console.log('[db] Admin password synced from config');
  }
}

// The owner is a separate account. If an agent with OWNER_EMAIL already
// exists, promote them to owner; otherwise create a new one. We do not create
// a second owner if one already exists (to avoid duplicates when roles
// change) — but we keep its email/password in sync with config (env), so
// changing OWNER_EMAIL / OWNER_PASSWORD also affects an existing DB.
function seedOwner() {
  const existingOwner = db.prepare("SELECT id, email FROM agents WHERE role = 'owner' LIMIT 1").get();
  if (existingOwner) {
    const current = db.prepare('SELECT password_hash FROM agents WHERE id = ?').get(existingOwner.id);
    const emailTaken = findAgentByEmail(config.ownerEmail);
    const emailFree = !emailTaken || emailTaken.id === existingOwner.id;
    const passwordSame = current && bcrypt.compareSync(config.ownerPassword, current.password_hash);

    if (emailFree && existingOwner.email !== config.ownerEmail) {
      db.prepare('UPDATE agents SET email = ? WHERE id = ?').run(config.ownerEmail, existingOwner.id);
      console.log(`[db] Owner email updated: ${config.ownerEmail}`);
    }
    if (!passwordSame) {
      db.prepare('UPDATE agents SET password_hash = ? WHERE id = ?')
        .run(bcrypt.hashSync(config.ownerPassword, 10), existingOwner.id);
      console.log('[db] Owner password synced from config');
    }
    return;
  }

  const byEmail = findAgentByEmail(config.ownerEmail);
  if (byEmail) {
    db.prepare("UPDATE agents SET role = 'owner', password_hash = ? WHERE id = ?")
      .run(bcrypt.hashSync(config.ownerPassword, 10), byEmail.id);
    console.log(`[db] Promoted ${config.ownerEmail} to owner`);
    return;
  }

  const hash = bcrypt.hashSync(config.ownerPassword, 10);
  db.prepare("INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, 'owner', ?)")
    .run(config.ownerEmail, config.ownerName, hash);
  console.log(`[db] Seeded owner agent: ${config.ownerEmail}`);
}

function findAgentByEmail(email) {
  const normalized = String(email || '').toLowerCase().trim();
  return db.prepare('SELECT * FROM agents WHERE LOWER(email) = ?').get(normalized);
}

function findAgentById(id) {
  return db.prepare('SELECT id, email, name, role, photo, created_at FROM agents WHERE id = ?').get(id);
}

function listAgents() {
  return db.prepare('SELECT id, email, name, role, photo, created_at FROM agents ORDER BY name').all();
}

function setAgentPhoto(id, photo) {
  db.prepare('UPDATE agents SET photo = ? WHERE id = ?').run(photo && photo.trim() ? photo.trim() : null, id);
  return findAgentById(id);
}

function createAgent(name, email, password, role = 'agent') {
  const safeRole = role === 'admin' ? 'admin' : 'agent';
  const hash = bcrypt.hashSync(password, 10);
  const r = db.prepare('INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, ?, ?)')
    .run(email, name, safeRole, hash);
  return findAgentById(Number(r.lastInsertRowid));
}

// Only the owner can change roles (enforced in api.js).
function setAgentRole(id, role) {
  const safeRole = role === 'admin' ? 'admin' : 'agent';
  db.prepare('UPDATE agents SET role = ? WHERE id = ?').run(safeRole, id);
  return findAgentById(id);
}

function countOwners() {
  return db.prepare("SELECT count(*) AS n FROM agents WHERE role = 'owner'").get().n;
}

function deleteAgent(id) {
  db.prepare('UPDATE conversations SET assigned_agent_id = NULL WHERE assigned_agent_id = ?').run(id);
  db.prepare('UPDATE messages SET agent_id = NULL WHERE agent_id = ?').run(id);
  return db.prepare('DELETE FROM agents WHERE id = ?').run(id);
}

// ------------------------------------------------------- connections
// Connection = one live account for a channel (page / IG account / WA number).
// Tokens are stored encrypted; the UI only receives a masked copy.

const CONNECTION_FIELDS =
  'id, channel, name, app_id, account_id, api_host, extra, enabled, created_at, updated_at';

// For the UI: decrypt secrets and send masked versions (no token leaks).
function publicConnection(row) {
  if (!row) return null;
  const token = decrypt(row.token_enc);
  const appSecret = decrypt(row.app_secret_enc);
  const verifyToken = decrypt(row.verify_token_enc);
  let extra = {};
  try {
    extra = JSON.parse(row.extra || '{}');
  } catch {
    extra = {};
  }
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    app_id: row.app_id || null,
    account_id: row.account_id || null,
    api_host: row.api_host,
    enabled: !!row.enabled,
    extra,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_token: !!token,
    token_masked: mask(token),
    has_app_secret: !!appSecret,
    app_secret_masked: mask(appSecret, { head: 4, tail: 2 }),
    has_verify_token: !!verifyToken,
    verify_token_masked: verifyToken || null, // the user creates this themselves; it is not a secret
    missing: ['token'].filter((k) => !token),
  };
}

// For use inside the server: the real (decrypted) values.
function resolvedConnection(row) {
  if (!row) return null;
  let extra = {};
  try {
    extra = JSON.parse(row.extra || '{}');
  } catch {
    extra = {};
  }
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    appId: row.app_id || '',
    appSecret: decrypt(row.app_secret_enc) || '',
    accountId: row.account_id || '',
    token: decrypt(row.token_enc) || '',
    verifyToken: decrypt(row.verify_token_enc) || '',
    apiHost: row.api_host || 'facebook',
    enabled: !!row.enabled,
    extra,
  };
}

function countConversations() {
  return db.prepare('SELECT count(*) AS n FROM conversations').get().n;
}

function listConnections() {
  return db
    .prepare(`SELECT * FROM connections ORDER BY channel, created_at`)
    .all()
    .map(publicConnection);
}

function getConnection(id) {
  return resolvedConnection(db.prepare('SELECT * FROM connections WHERE id = ?').get(id));
}

function getConnectionRow(id) {
  return db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
}

function createConnection(input) {
  const t = now();
  const r = db
    .prepare(
      `INSERT INTO connections
        (channel, name, app_id, app_secret_enc, account_id, token_enc, verify_token_enc, api_host, extra, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.channel,
      input.name,
      input.appId || null,
      encrypt(input.appSecret),
      input.accountId || null,
      encrypt(input.token),
      encrypt(input.verifyToken),
      input.apiHost || 'facebook',
      JSON.stringify(input.extra || {}),
      input.enabled === false ? 0 : 1,
      t,
      t
    );
  return getConnection(Number(r.lastInsertRowid));
}

// PATCH: only the submitted fields are updated. If a token is submitted it is
// replaced; otherwise the old encrypted value stays as is (the UI sends back
// a masked value).
function updateConnection(id, patch) {
  const current = getConnectionRow(id);
  if (!current) return null;

  const fields = [];
  const params = [];
  const put = (col, value) => {
    fields.push(`${col} = ?`);
    params.push(value);
  };

  if (patch.name !== undefined) put('name', patch.name);
  if (patch.appId !== undefined) put('app_id', patch.appId || null);
  if (patch.appSecret) put('app_secret_enc', encrypt(patch.appSecret));
  if (patch.accountId !== undefined) put('account_id', patch.accountId || null);
  if (patch.token) put('token_enc', encrypt(patch.token));
  if (patch.verifyToken !== undefined) {
    put('verify_token_enc', patch.verifyToken ? encrypt(patch.verifyToken) : null);
  }
  if (patch.apiHost !== undefined) put('api_host', patch.apiHost || 'facebook');
  if (patch.extra !== undefined) put('extra', JSON.stringify(patch.extra || {}));
  if (patch.enabled !== undefined) put('enabled', patch.enabled ? 1 : 0);

  fields.push('updated_at = ?');
  params.push(now());
  params.push(id);

  db.prepare(`UPDATE connections SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  return getConnection(id);
}

function deleteConnection(id) {
  db.prepare('UPDATE conversations SET connection_id = NULL WHERE connection_id = ?').run(id);
  return db.prepare('DELETE FROM connections WHERE id = ?').run(id);
}

// The account for this channel whose webhook payload came from this
// conversation. First an exact account_id match, otherwise the first enabled
// connection for the channel.
function findConnectionForChannel(channel, accountId) {
  if (accountId) {
    const byAccount = db
      .prepare('SELECT * FROM connections WHERE channel = ? AND account_id = ? AND enabled = 1 LIMIT 1')
      .get(channel, String(accountId));
    if (byAccount) return resolvedConnection(byAccount);
  }
  const first = db
    .prepare('SELECT * FROM connections WHERE channel = ? AND enabled = 1 ORDER BY id LIMIT 1')
    .get(channel);
  return first ? resolvedConnection(first) : null;
}

// webhook.js needs this list: every app secret to verify signatures, and
// every verify token to accept the GET handshake.
function listAllVerifyTokens() {
  const tokens = db
    .prepare('SELECT verify_token_enc FROM connections WHERE enabled = 1 AND verify_token_enc IS NOT NULL')
    .all()
    .map((r) => decrypt(r.verify_token_enc))
    .filter(Boolean);
  return [...new Set(tokens)];
}

function listAllAppSecrets() {
  const secrets = db
    .prepare('SELECT app_secret_enc FROM connections WHERE enabled = 1 AND app_secret_enc IS NOT NULL')
    .all()
    .map((r) => decrypt(r.app_secret_enc))
    .filter(Boolean);
  return [...new Set(secrets)];
}

// ------------------------------------------------------- conversations
// Normalizes the different referral shapes Meta sends for click-to-message ads:
// Messenger/IG `message.referral` / `postback.referral` and WhatsApp CTWA
// `messages[].referral` (with UTM fields).
function normalizeAd(ad) {
  if (!ad || typeof ad !== 'object' || Array.isArray(ad)) return null;
  const str = (value) => {
    if (value == null || typeof value === 'object') return null;
    const text = String(value).trim();
    return text ? text.slice(0, 500) : null;
  };
  // Messenger/Instagram ad referrals may include an `ads_context_data` object
  // with the ad title; WhatsApp CTWA referrals carry the same data as UTM
  // fields on the referral itself.
  const ctx = ad.ads_context_data && typeof ad.ads_context_data === 'object' ? ad.ads_context_data : {};
  const normalized = {
    ad_id: str(ad.ad_id || ad.source_id || ad.adId || ctx.ad_id),
    ad_ref: str(ad.ref),
    ad_source: str(ad.source || ad.source_type || ad.utm_source || ad.origin_type),
    ad_campaign: str(ad.utm_campaign || ad.campaign_id || ctx.campaign_id),
    ad_title: str(ad.ad_title || ad.title || ctx.ad_title),
    ad_content: str(ad.utm_content || ad.utm_term || ad.ad_name || ctx.ad_name),
    ad_raw: null,
  };
  if (!Object.values(normalized).some(Boolean)) return null;
  try {
    normalized.ad_raw = JSON.stringify(ad).slice(0, 4000);
  } catch {}
  return normalized;
}

// Keep the first known source of a chat. Later messages in the same thread
// often carry no referral at all, and a repeat ad click should not erase how
// the customer originally reached us.
function setConversationAd(id, ad) {
  const values = normalizeAd(ad);
  if (!values) return getConversation(id);
  const current = db.prepare(
    'SELECT ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw FROM conversations WHERE id = ?'
  ).get(id);
  if (!current) return null;
  const sets = [];
  const params = [];
  for (const [column, value] of Object.entries(values)) {
    if (value && !current[column]) {
      sets.push(`${column} = ?`);
      params.push(value);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    touchSnapshot();
  }
  return getConversation(id);
}

function findOrCreateConversation({ channel, externalId, contactName, photo, connectionId, ad }) {
  const existing = db.prepare(
    'SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS ?'
  ).get(channel, externalId, connectionId || null);

  if (existing) {
    if (contactName && contactName !== existing.contact_name) {
      db.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').run(contactName, existing.id);
    }
    if (photo && photo !== existing.photo) {
      db.prepare('UPDATE conversations SET photo = ? WHERE id = ?').run(photo, existing.id);
    }
    if (ad) setConversationAd(existing.id, ad);
    return db.prepare('SELECT * FROM conversations WHERE id = ?').get(existing.id);
  }

  // Legacy fallback: same channel+external_id without connection_id.
  if (connectionId) {
    const legacy = db.prepare(
      'SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS NULL'
    ).get(channel, externalId);
    if (legacy) {
      db.prepare('UPDATE conversations SET connection_id = ? WHERE id = ?').run(connectionId, legacy.id);
      if (contactName && contactName !== legacy.contact_name) db.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').run(contactName, legacy.id);
      if (photo && photo !== legacy.photo) db.prepare('UPDATE conversations SET photo = ? WHERE id = ?').run(photo, legacy.id);
      if (ad) setConversationAd(legacy.id, ad);
      return db.prepare('SELECT * FROM conversations WHERE id = ?').get(legacy.id);
    }
  }

  const t = now();
  const adValues = normalizeAd(ad);
  db.prepare(
    `INSERT INTO conversations (channel, external_id, contact_name, photo, connection_id, created_at, last_message_at,
       ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    channel, externalId, contactName || 'Unknown', photo || null, connectionId || null, t, t,
    adValues ? adValues.ad_id : null,
    adValues ? adValues.ad_ref : null,
    adValues ? adValues.ad_source : null,
    adValues ? adValues.ad_campaign : null,
    adValues ? adValues.ad_title : null,
    adValues ? adValues.ad_content : null,
    adValues ? adValues.ad_raw : null
  );

  return db.prepare('SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS ?')
    .get(channel, externalId, connectionId || null);
}

// Telegram identity/profile data is optional and arrives over time. Only
// overwrite fields that are actually supplied; keep the last known value.
function setTelegramIdentity(id, { userId, username, phone, photo, photoChecked } = {}) {
  const sets = [];
  const values = [];
  if (userId != null && String(userId)) { sets.push('telegram_user_id = ?'); values.push(String(userId)); }
  if (username) { sets.push('telegram_username = ?'); values.push(username); }
  if (phone) { sets.push('telegram_phone = ?'); values.push(phone); }
  if (photo) { sets.push('photo = ?'); values.push(photo); }
  if (photoChecked) { sets.push('telegram_photo_checked = 1'); }
  if (!sets.length) return getConversation(id);
  values.push(id);
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  touchSnapshot();
  return getConversation(id);
}

const CONVERSATION_FIELDS = `c.id, c.channel, c.external_id, c.contact_name, c.status, c.note, c.photo,
  c.telegram_user_id, c.telegram_username, c.telegram_phone, c.telegram_photo_checked,
  c.ad_id, c.ad_ref, c.ad_source, c.ad_campaign, c.ad_title, c.ad_content,
  c.unread, c.last_message_at, c.created_at, c.connection_id, c.assign_pending, c.blocked, c.pinned_message_id,
  c.archived, c.pinned_at, c.deleted_at, c.deleted_by, c.deleted_by_name,
  pm.body AS pinned_message_body, pm.sender AS pinned_message_sender, pm.media_type AS pinned_message_media_type, pm.deleted_at AS pinned_message_deleted_at,
  cn.name AS connection_name,
  a.id AS assigned_agent_id, a.name AS assigned_agent_name,
  (SELECT CASE WHEN m.deleted_at IS NOT NULL THEN '[Message deleted]' ELSE substr(COALESCE(m.body,''), 1, 200) END
    FROM messages m WHERE m.conversation_id = c.id AND m.sender != 'note' ORDER BY m.id DESC LIMIT 1) AS last_message`;

function mapConversation(row) {
  if (!row) return null;
  const c = { ...row };
  if (c.pinned_message_id) {
    c.pinned_message = {
      id: c.pinned_message_id,
      body: c.pinned_message_deleted_at ? 'This message was deleted' : (c.pinned_message_body || ''),
      sender: c.pinned_message_sender || 'customer',
      media_type: c.pinned_message_deleted_at ? null : (c.pinned_message_media_type || null),
      deleted_at: c.pinned_message_deleted_at || null,
    };
  } else {
    c.pinned_message = null;
  }
  delete c.pinned_message_body;
  delete c.pinned_message_sender;
  delete c.pinned_message_media_type;
  delete c.pinned_message_deleted_at;
  return c;
}

function listConversations({ status, channel, unread, agent, q, limit = 200, includeDeleted = false } = {}) {
  const conditions = [];
  const params = [];
  const term = String(q || '').trim();
  // Search is a substring match on contact identity and message text. Escape
  // LIKE wildcards so a literal % or _ in the query does not match everything.
  const pattern = term ? `%${term.replace(/[\\%_]/g, '\\$&')}%` : null;
  if (!includeDeleted) conditions.push('c.deleted_at IS NULL');
  if (status && status !== 'all') {
    conditions.push('c.status = ?');
    params.push(status);
  }
  if (channel && channel !== 'all') {
    conditions.push('c.channel = ?');
    params.push(channel);
  }
  if (unread) {
    conditions.push('c.unread > 0');
  }
  // Agent filter: 'none' = only unassigned chats, otherwise an agent id.
  if (agent && agent !== 'all') {
    if (agent === 'none') {
      conditions.push('c.assigned_agent_id IS NULL');
    } else {
      const agentId = Number(agent);
      if (Number.isFinite(agentId)) {
        conditions.push('c.assigned_agent_id = ?');
        params.push(agentId);
      }
    }
  }
  if (term) {
    conditions.push(`(
      c.contact_name LIKE ? ESCAPE '\\'
      OR c.external_id LIKE ? ESCAPE '\\'
      OR c.telegram_username LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1 FROM messages sm
        WHERE sm.conversation_id = c.id
          AND sm.deleted_at IS NULL
          AND sm.body LIKE ? ESCAPE '\\'
      )
    )`);
    params.push(pattern, pattern, pattern, pattern);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Math.min(Number(limit) || 200, 500));

  // The newest matching message is returned as a snippet, so the inbox can
  // show *why* a chat matched the search (not just the contact name).
  const matchSelect = term
    ? `, (SELECT replace(replace(substr(sm.body, 1, 220), char(10), ' '), char(13), ' ')
          FROM messages sm
          WHERE sm.conversation_id = c.id
            AND sm.deleted_at IS NULL
            AND sm.body LIKE ? ESCAPE '\\'
          ORDER BY sm.id DESC LIMIT 1) AS match_snippet`
    : '';
  const selectParams = term ? [pattern] : [];

  return db.prepare(
    `SELECT ${CONVERSATION_FIELDS}${matchSelect}
     FROM conversations c
     LEFT JOIN agents a ON a.id = c.assigned_agent_id
     LEFT JOIN connections cn ON cn.id = c.connection_id
     LEFT JOIN messages pm ON pm.id = c.pinned_message_id
     ${where}
     ORDER BY (CASE WHEN c.pinned_at IS NOT NULL THEN 0 ELSE 1 END), COALESCE(c.pinned_at, 0) DESC, c.last_message_at DESC
     LIMIT ?`
  ).all(...selectParams, ...params).map(mapConversation);
}

// Agent-wise filter for admin/owner: how many chats each agent has.
function assignmentCounts() {
  const agents = db
    .prepare(
      `SELECT a.id, a.name, a.role, COUNT(c.id) AS count
       FROM agents a
       LEFT JOIN conversations c ON c.assigned_agent_id = a.id
       GROUP BY a.id
       ORDER BY COUNT(c.id) DESC, a.name COLLATE NOCASE`
    )
    .all();
  const unassigned = db
    .prepare('SELECT COUNT(*) AS n FROM conversations WHERE assigned_agent_id IS NULL')
    .get().n;
  const total = db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  return { agents, unassigned, total };
}

// A lightweight total for the header badge (no need to fetch the whole
// 200-row list). Every 15s this small query runs instead of the 75KB list.
function unreadTotal() {
  const row = db.prepare('SELECT COALESCE(SUM(unread), 0) AS n FROM conversations').get();
  return Number(row.n) || 0;
}

function getConversation(id) {
  return mapConversation(db.prepare(
    `SELECT ${CONVERSATION_FIELDS}
     FROM conversations c
     LEFT JOIN agents a ON a.id = c.assigned_agent_id
     LEFT JOIN connections cn ON cn.id = c.connection_id
     LEFT JOIN messages pm ON pm.id = c.pinned_message_id
     WHERE c.id = ?`
  ).get(id));
}

function setConversationStatus(id, status) {
  db.prepare('UPDATE conversations SET status = ? WHERE id = ?').run(status, id);
  return getConversation(id);
}

function setConversationAgent(id, agentId) {
  db.prepare('UPDATE conversations SET assigned_agent_id = ?, assign_pending = ? WHERE id = ?')
    .run(agentId, agentId ? 1 : 0, id);
  return getConversation(id);
}

function setConversationNote(id, note) {
  db.prepare('UPDATE conversations SET note = ? WHERE id = ?').run(note && note.trim() ? note.trim() : null, id);
  return getConversation(id);
}

// Unread is always cleared; the assignment highlight is cleared only when the
// reader is the assigned agent (if an admin opens the chat, it stays red/pending
// for the agent).
function markConversationRead(id, readerId) {
  db.prepare(
    `UPDATE conversations
     SET unread = 0,
         assign_pending = CASE WHEN assigned_agent_id = ? THEN 0 ELSE assign_pending END
     WHERE id = ?`
  ).run(readerId ?? null, id);
  return getConversation(id);
}

function reopenIfResolved(id) {
  db.prepare(
    "UPDATE conversations SET status = 'open' WHERE id = ? AND status IN ('resolved','pending')"
  ).run(id);
}

function incrementUnread(id, skip) {
  if (skip) return;
  db.prepare('UPDATE conversations SET unread = unread + 1 WHERE id = ?').run(id);
}

// ------------------------------------------------------------ messages
function addMessage({ conversationId, direction, body, type = 'text', metaId = null, agentId = null, mediaType = null, mediaUrl = null, sender = null, replyToId = null, touchConversation = true, createdAt = null }) {
  const t = createdAt || now();
  const r = db.prepare(
    `INSERT INTO messages (conversation_id, direction, body, type, meta_id, agent_id, media_type, media_url, sender, reply_to_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(conversationId, direction, body, type, metaId, agentId, mediaType, mediaUrl, sender || (direction === 'outbound' ? 'agent' : 'customer'), replyToId, t);
  if (touchConversation) {
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(t, conversationId);
  }
  touchSnapshot();
  return getMessage(Number(r.lastInsertRowid));
}

// Private note: lives inside the conversation's message thread but is never
// rendered to the customer (sender = 'note'). Notes must NOT bump last_message_at.
function addNoteMessage({ conversationId, body = '', type = 'text', mediaType = null, mediaUrl = null, agentId = null }) {
  const t = now();
  const r = db.prepare(
    `INSERT INTO messages (conversation_id, direction, body, type, media_type, media_url, sender, agent_id, created_at)
     VALUES (?, 'note', ?, ?, ?, ?, 'note', ?, ?)`
  ).run(conversationId, body, type, mediaType, mediaUrl, agentId, t);
  touchSnapshot();
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(r.lastInsertRowid));
}

function getNoteMessage(messageId) {
  return db.prepare(`SELECT * FROM messages WHERE id = ? AND sender = 'note'`).get(messageId);
}

function deleteNoteMessage(messageId) {
  return db.prepare(`DELETE FROM messages WHERE id = ? AND sender = 'note'`).run(messageId);
}

function deleteMessage(messageId, { actorId = null, actorName = null } = {}) {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
  if (!msg) return null;
  const t = now();
  db.prepare(
    `UPDATE messages SET deleted_at = ?, deleted_by = ?, deleted_by_name = ?, deleted_body = body, deleted_media_type = media_type, deleted_media_url = media_url,
      body = '', media_type = NULL, media_url = NULL, type = 'deleted'
     WHERE id = ?`
  ).run(t, actorId, actorName, messageId);
  // Update conversation last_message_at to latest non-deleted non-note if needed
  const latest = db.prepare(
    `SELECT created_at FROM messages WHERE conversation_id = ? AND sender != 'note' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`
  ).get(msg.conversation_id);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(latest?.created_at || 0, msg.conversation_id);
  touchSnapshot();
  return getMessage(messageId);
}

function deleteConversation(id) {
  // Messages have ON DELETE CASCADE, so they are removed with the chat.
  const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  if (result.changes) touchSnapshot();
  return result;
}

function softDeleteConversation(id, { actorId = null, actorName = null } = {}) {
  const t = now();
  db.prepare('UPDATE conversations SET deleted_at = ?, deleted_by = ?, deleted_by_name = ? WHERE id = ?')
    .run(t, actorId, actorName, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationArchived(id, archived) {
  db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationPinned(id, pinned) {
  db.prepare('UPDATE conversations SET pinned_at = ? WHERE id = ?').run(pinned ? now() : null, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationUnread(id, unread) {
  db.prepare('UPDATE conversations SET unread = ? WHERE id = ?').run(unread > 0 ? Number(unread) : 1, id);
  touchSnapshot();
  return getConversation(id);
}

function mapMessage(row) {
  if (!row) return null;
  const message = { ...row };
  if (!message.deleted_by_name && message.deleted_by_name_joined) message.deleted_by_name = message.deleted_by_name_joined;
  delete message.deleted_by_name_joined;
  delete message.r_id;
  delete message.r_body;
  delete message.r_sender;
  delete message.r_media_type;
  delete message.r_media_url;
  delete message.r_deleted_at;
  if (row.reply_to_id) {
    if (row.r_id) {
      message.reply_to = {
        id: row.r_id,
        sender: row.r_sender,
        body: row.r_deleted_at ? 'This message was deleted' : (row.r_body || ''),
        media_type: row.r_deleted_at ? null : (row.r_media_type || null),
        media_url: row.r_deleted_at ? null : (row.r_media_url || null),
      };
    } else {
      message.reply_to = { id: row.reply_to_id, sender: null, body: '', media_type: null, media_url: null };
    }
  }
  if (message.deleted_at) {
    message.body = 'This message was deleted';
    message.media_type = null;
    message.media_url = null;
    message.type = 'deleted';
  }
  return message;
}

function listMessages(conversationId) {
  const rows = db.prepare(
    `SELECT m.*, a.name AS agent_name, da.name AS deleted_by_name_joined,
            r.id AS r_id, r.body AS r_body, r.sender AS r_sender,
            r.media_type AS r_media_type, r.media_url AS r_media_url, r.deleted_at AS r_deleted_at
     FROM messages m
     LEFT JOIN agents a ON a.id = m.agent_id
     LEFT JOIN agents da ON da.id = m.deleted_by
     LEFT JOIN messages r ON r.id = m.reply_to_id
     WHERE m.conversation_id = ?
     ORDER BY m.id ASC`
  ).all(conversationId);
  return rows.map(mapMessage);
}

function getMessage(id) {
  const row = db.prepare(
    `SELECT m.*, a.name AS agent_name, da.name AS deleted_by_name_joined,
            r.id AS r_id, r.body AS r_body, r.sender AS r_sender,
            r.media_type AS r_media_type, r.media_url AS r_media_url, r.deleted_at AS r_deleted_at
     FROM messages m
     LEFT JOIN agents a ON a.id = m.agent_id
     LEFT JOIN agents da ON da.id = m.deleted_by
     LEFT JOIN messages r ON r.id = m.reply_to_id
     WHERE m.id = ?`
  ).get(id);
  return mapMessage(row);
}

// Mark the old message as "edited". The new (corrected) message is a separate
// row; superseded_by holds the id of that new message.
function markMessageEdited(id, supersededBy = null) {
  db.prepare('UPDATE messages SET edited_at = ?, superseded_by = ? WHERE id = ?')
    .run(now(), supersededBy, id);
  touchSnapshot();
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
}

function findMessageByMetaId(metaId, conversationId) {
  if (!metaId) return null;
  return db
    .prepare('SELECT * FROM messages WHERE meta_id = ? AND conversation_id = ? LIMIT 1')
    .get(metaId, conversationId);
}

function hasMessages(conversationId) {
  return db
    .prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND sender != 'note'")
    .get(conversationId).n > 0;
}

function setConversationTimestamps(id, { lastMessageAt, createdAt } = {}) {
  if (lastMessageAt) {
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ? AND ? > last_message_at')
      .run(lastMessageAt, id, lastMessageAt);
  }
  if (createdAt) {
    db.prepare('UPDATE conversations SET created_at = ? WHERE id = ? AND created_at = 0')
      .run(createdAt, id);
  }
}

function setConversationBlocked(id, blocked) {
  db.prepare('UPDATE conversations SET blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id);
  touchSnapshot();
  return getConversation(id);
}

function setPinnedMessage(conversationId, messageId) {
  db.prepare('UPDATE conversations SET pinned_message_id = ? WHERE id = ?').run(messageId || null, conversationId);
  touchSnapshot();
  return getConversation(conversationId);
}

// ------------------------------------------------------------ scripts
function listScripts() {
  return db.prepare('SELECT id, title, body, created_by, created_at, updated_at FROM scripts ORDER BY updated_at DESC, id DESC').all();
}

function getScript(id) {
  return db.prepare('SELECT id, title, body, created_by, created_at, updated_at FROM scripts WHERE id = ?').get(id) || null;
}

function createScript({ title, body, createdBy = null }) {
  const t = now();
  const r = db
    .prepare('INSERT INTO scripts (title, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(String(title || '').trim(), String(body || ''), createdBy || null, t, t);
  touchSnapshot();
  return getScript(Number(r.lastInsertRowid));
}

function updateScript(id, { title, body }) {
  const existing = getScript(id);
  if (!existing) return null;
  const t = now();
  db.prepare('UPDATE scripts SET title = ?, body = ?, updated_at = ? WHERE id = ?').run(
    title !== undefined ? String(title).trim() : existing.title,
    body !== undefined ? String(body) : existing.body,
    t,
    id
  );
  touchSnapshot();
  return getScript(id);
}

function deleteScript(id) {
  const r = db.prepare('DELETE FROM scripts WHERE id = ?').run(id);
  if (r.changes) touchSnapshot();
  return r.changes > 0;
}

function seedDefaultScripts() {
  // Seed once per database. A marker prevents deleted defaults from coming
  // back on every restart, while still giving existing installs their first
  // set of sample scripts.
  const seeded = db.prepare("SELECT value FROM app_meta WHERE key = 'scripts_seeded'").get();
  if (seeded) return [];
  const markSeeded = () =>
    db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('scripts_seeded', '1')").run();
  const count = db.prepare('SELECT COUNT(*) AS c FROM scripts').get();
  if ((count && count.c) > 0) {
    markSeeded();
    return [];
  }
  const defaults = [
    { title: 'Greeting', body: 'Assalam o Alaikum! Main aap ki kaise madad kar sakta/sakti hoon?' },
    { title: 'Details', body: 'Aap apna naam aur required details share kar dein, main guide karta/karti hoon.' },
    { title: 'Payment', body: 'Payment details share kar dein ya screenshot bhej dein, main confirm kar deta/deti hoon.' },
    { title: 'Follow up', body: 'Aap ka response pending hai. Jab free hon to reply kar dein, main yahin available hoon.' },
  ];
  const created = defaults.map((s) => createScript({ title: s.title, body: s.body, createdBy: null }));
  markSeeded();
  return created;
}

module.exports = {
  db,
  seedAdmin,
  seedOwner,
  findAgentByEmail,
  findAgentById,
  listAgents,
  createAgent,
  setAgentRole,
  countOwners,
  deleteAgent,
  setAgentPhoto,
  listConnections,
  countConversations,
  getConnection,
  createConnection,
  updateConnection,
  deleteConnection,
  findConnectionForChannel,
  listAllVerifyTokens,
  listAllAppSecrets,
  findOrCreateConversation,
  setConversationAd,
  setTelegramIdentity,
  listConversations,
  assignmentCounts,
  unreadTotal,
  getConversation,
  setConversationStatus,
  setConversationAgent,
  setConversationNote,
  markConversationRead,
  reopenIfResolved,
  incrementUnread,
  addMessage,
  addNoteMessage,
  getNoteMessage,
  deleteNoteMessage,
  deleteMessage,
  deleteConversation,
  softDeleteConversation,
  setConversationArchived,
  setConversationPinned,
  setConversationUnread,
  listMessages,
  getMessage,
  markMessageEdited,
  findMessageByMetaId,
  hasMessages,
  setConversationTimestamps,
  setConversationBlocked,
  setPinnedMessage,
  listScripts,
  getScript,
  createScript,
  updateScript,
  deleteScript,
  seedDefaultScripts,
  now,
};