-- Target schema for a fresh database. agents columns match api.js plus six
-- new columns (domain, triggers, tools, forbidden, requires, provider).
-- models/providers tables are owned by api.js and are not redefined here.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT,
  model TEXT,
  alias TEXT,
  expertise TEXT,
  persona TEXT NOT NULL,
  enabled INTEGER DEFAULT 1,
  priority INTEGER DEFAULT 99,
  domain TEXT,
  triggers TEXT NOT NULL DEFAULT '[]',
  tools TEXT NOT NULL DEFAULT '[]',
  forbidden TEXT NOT NULL DEFAULT '[]',
  requires TEXT NOT NULL DEFAULT '[]',
  provider TEXT,
  updated_at INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ethics_rules (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'shared',
  updated_at INTEGER DEFAULT 0
);

-- providers table: columns as of api.js 1240. source 'env' rows mirror .env;
-- source 'db' rows are admin-managed and their key/base URL are never
-- overwritten by env. The providers mirror is extracted separately (Phase B).
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'openai',
  base_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  models TEXT NOT NULL DEFAULT '',
  socket_path TEXT NOT NULL DEFAULT '',
  priority INTEGER DEFAULT 99,
  enabled INTEGER DEFAULT 1,
  requires_key INTEGER DEFAULT NULL,
  source TEXT NOT NULL DEFAULT 'db',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0,
  -- exactly one row may hold 1: the provider tried first (admin-set from the
  -- panel; env DEFAULT_PROVIDER is the fallback when no row holds 1). Kept
  -- last so an ALTER on an older DB lands in the same position.
  is_default INTEGER DEFAULT 0
);

-- settings table: exact DDL as of api.js 1336-1338. Persisted runtime state
-- (provider_disabled, runtime_config). Added in Phase B step 4.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER DEFAULT 0
);

-- models table: columns as of api.js 1221 plus migrations 1317-1328.
-- supports_* NULL means unknown, and unknown means DENY (Phase B).
CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  api_model TEXT NOT NULL,
  provider_name TEXT,
  type TEXT,
  priority INTEGER DEFAULT 99,
  enabled INTEGER DEFAULT 1,
  pinned INTEGER DEFAULT 0,
  supports_tools INTEGER DEFAULT NULL,
  supports_media INTEGER DEFAULT NULL,
  supports_stream INTEGER DEFAULT NULL,
  updated_at INTEGER DEFAULT 0,
  UNIQUE(provider, name)
);

-- users table (Phase M, P0 gaps #120-123): api keys are stored as
-- SHA-256 hashes only, never plaintext. A key is shown once, at creation.
-- Phase AY adds human email+password login: email (unique when set),
-- password_hash (scrypt, never returned by any route), and
-- must_change_password (1 while a seeded default password is active).
-- Existing databases get the columns from modules/auth/auth.js
-- ensureUserColumns; this file is the fresh-DB shape. The unique
-- email index is also created by ensureUserColumns, NOT here: this
-- file runs before that migration, and indexing users(email) would
-- crash boot on a pre-AY database that has no email column yet.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  api_key_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'user',
  enabled INTEGER DEFAULT 1,
  created_at INTEGER DEFAULT 0,
  last_used_at INTEGER DEFAULT 0,
  email TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL DEFAULT '',
  must_change_password INTEGER NOT NULL DEFAULT 0
);

-- Chat conversations (Phase AY): a user's chat threads, stored
-- server-side per user so they survive a browser change and an admin
-- can list/view/delete them. Messages are rows, not a JSON blob, so
-- ownership and deletion stay exact. Content is the message text
-- (media parts are stored as their text placeholder, never base64).
CREATE TABLE IF NOT EXISTS chat_conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_chat_conversations_user
  ON chat_conversations(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation
  ON chat_messages(conversation_id, id ASC);

-- Per-user chat client state (Phase AZ): the chat page keeps no
-- browser localStorage; its state rows (threads, active thread,
-- projects, theme, models, config, sessions, search URLs, canvas)
-- live here, one row per (user_id, key). Reads never seed or overwrite
-- an existing row; writes update only the key the user changed.
CREATE TABLE IF NOT EXISTS chat_user_state (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_chat_user_state_user
  ON chat_user_state(user_id, updated_at DESC);

-- sessions table (Phase M): random tokens with an expiry; logout revokes.
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER DEFAULT 0,
  expires_at INTEGER NOT NULL,
  revoked INTEGER DEFAULT 0
);

-- Service groups (Phase AT): which models serve which non-chat
-- service (audio / video / image). The mapping is the routing truth;
-- routes never branch on a provider or model name. service_groups is
-- the seed from lib/service-mapping.js; service_models holds the
-- mappings. source 'seed' rows are fed from evidence (image:
-- supports_media = 1) and reconciled at boot; source 'admin' rows
-- are made through the admin route and the sync never removes them.
CREATE TABLE IF NOT EXISTS service_groups (
  service TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT '',
  params TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS service_models (
  service TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0,
  PRIMARY KEY (service, provider, model)
);

-- Connector configs (Phase AV, user-scoped in Phase AW): one row per
-- (connector, user_id). user_id '' is the admin/shared connection;
-- any other value is that user's own connection. credentials holds
-- {"fields": [...names...], "values": {field: "enc:v1:..."}} —
-- every value encrypted with lib/secret-store.js (AES-256-GCM,
-- same as provider keys); plaintext never lands in this table.
-- api_base is a plain URL override (default: GRAPH_API_BASE from
-- the env SSOT); it carries no userinfo, never a token.
CREATE TABLE IF NOT EXISTS connector_configs (
  name TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  credentials TEXT NOT NULL DEFAULT '{}',
  api_base TEXT NOT NULL DEFAULT '',
  connected INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0,
  PRIMARY KEY (name, user_id)
);

-- Registrations (Phase AW): self-registration requests. A row is
-- PENDING until an admin approves (creates a real user, key shown
-- once) or rejects it. No key is ever issued from this table and
-- a registration can never create an admin. contact is whatever
-- the applicant typed (email or phone); ip is the request IP for
-- rate-limiting only and is never returned by any route.
CREATE TABLE IF NOT EXISTS registrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER DEFAULT 0,
  decided_at INTEGER DEFAULT 0,
  decided_by TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT ''
);

-- Connector events (Phase AV): inbound webhook events, stored
-- verbatim-minimal (sender id, message id, text). No token, no
-- signature, no raw Meta payload is ever stored here.
CREATE TABLE IF NOT EXISTS connector_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  connector TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'in',
  event_type TEXT NOT NULL DEFAULT 'message',
  from_id TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  received_at INTEGER DEFAULT 0
);

-- Connector audit log (Phase AV): every customer-endpoint call and
-- every admin connect/disconnect, with outcome only — no params,
-- no phone numbers, no message text, no secrets.
CREATE TABLE IF NOT EXISTS connector_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT '',
  connector TEXT NOT NULL,
  action TEXT NOT NULL,
  ok INTEGER DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER DEFAULT 0
);

-- MCP registry: one row per configured MCP server. transport is one of
-- http | sse | stdio; url serves remote transports and command/args/env
-- serve stdio. Imported servers (e.g. https://mcp.context7.com/mcp) are
-- rows here, never a JSON file.
CREATE TABLE IF NOT EXISTS mcp_servers (
  name TEXT PRIMARY KEY,
  transport TEXT NOT NULL DEFAULT 'http',
  url TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL DEFAULT '',
  args TEXT NOT NULL DEFAULT '[]',
  headers TEXT NOT NULL DEFAULT '{}',
  env TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0
);
