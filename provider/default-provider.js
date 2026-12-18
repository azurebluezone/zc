// ─── provider/default-provider.js ────────────────────────────────────
// Which provider is tried FIRST. One resolver, three sources, no
// privileged provider: opencode is not special here, and neither is any
// other id.
//
//   1. DB   providers.is_default = 1, set from the admin panel. The
//           settings marker default_provider_source records WHO set it:
//           "admin" means the DB value wins and env is ignored.
//   2. env  DEFAULT_PROVIDER=<provider id>. Live: an env edit applies on
//           the next call until an admin writes the DB.
//   3. ""   no default configured — the existing priority order decides,
//           which is exactly the behaviour before this module existed.
//
// The column is created here for an older database (schema CREATE TABLE
// IF NOT EXISTS only covers a fresh file), and the first boot seeds it
// from env so the value the operator configured is visible in the DB.
// Seeding records source "env", so a later env edit still wins; only an
// admin write flips the marker to "admin".
"use strict";

const DEFAULT_SOURCE_KEY = "default_provider_source";
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;

function mustHaveDb(db) {
  if (!db || typeof db.prepare !== "function") {
    throw new Error("default-provider: no db handle");
  }
}

/**
 * Add providers.is_default to a database created before this column
 * existed. Idempotent: a table that already has the column is untouched.
 * @returns {{table: boolean, added: boolean}}
 */
function ensureIsDefaultColumn(db) {
  mustHaveDb(db);
  const have = db
    .prepare("PRAGMA table_info(providers)")
    .all()
    .map((c) => c.name);
  if (have.length === 0) return { table: false, added: false };
  if (have.includes("is_default")) return { table: true, added: false };
  db.exec("ALTER TABLE providers ADD COLUMN is_default INTEGER DEFAULT 0");
  return { table: true, added: true };
}

function readSetting(db, key) {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row && row.value != null ? String(row.value) : "";
  } catch (_) {
    // settings table missing on an old DB — no marker yet.
    return "";
  }
}

function writeSetting(db, key, value) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS settings (" +
      "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)",
  );
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, value, Date.now());
}

/** The row flagged in the DB, or "" (never throws). */
function dbDefaultId(db) {
  try {
    const row = db
      .prepare("SELECT id FROM providers WHERE is_default = 1 ORDER BY id LIMIT 1")
      .get();
    return row && row.id ? String(row.id) : "";
  } catch (_) {
    return "";
  }
}

function providerExists(db, id) {
  try {
    return Boolean(db.prepare("SELECT id FROM providers WHERE id = ?").get(id));
  } catch (_) {
    return false;
  }
}

/** DEFAULT_PROVIDER as a provider id, or "" for empty/invalid input. */
function normalizeEnvDefault(env) {
  const source = env || process.env;
  const raw = String(source == null ? "" : source.DEFAULT_PROVIDER || "")
    .trim()
    .toLowerCase();
  return ID_RE.test(raw) ? raw : "";
}

/**
 * The provider id to try first.
 * @param {{db?: object, env?: object}} [opts]
 * @returns {string} provider id, or "" when nothing is configured
 */
function resolveDefaultProviderId(opts) {
  const options = opts || {};
  const db = options.db || null;
  const env = options.env || process.env;
  if (!db) return normalizeEnvDefault(env);
  const source = readSetting(db, DEFAULT_SOURCE_KEY);
  const fromDb = dbDefaultId(db);
  // An admin write is final: env may not move it.
  if (source === "admin") return fromDb;
  const fromEnv = normalizeEnvDefault(env);
  // The env id must name a provider that actually exists, or it would
  // silently reorder nothing while looking configured.
  if (fromEnv && providerExists(db, fromEnv)) return fromEnv;
  return fromDb;
}

/**
 * First boot only: put the env default into the DB when nothing is
 * flagged yet, recording that env owns the value.
 * @returns {{seeded: boolean, id: string, reason: string}}
 */
function seedDefaultProvider(opts) {
  const options = opts || {};
  mustHaveDb(options.db);
  ensureIsDefaultColumn(options.db);
  const existing = dbDefaultId(options.db);
  if (existing) return { seeded: false, id: existing, reason: "already-flagged" };
  const id = normalizeEnvDefault(options.env);
  if (!id) return { seeded: false, id: "", reason: "no-env-default" };
  if (!providerExists(options.db, id)) {
    return { seeded: false, id: "", reason: "env-id-not-in-registry" };
  }
  options.db
    .prepare("UPDATE providers SET is_default = 1, updated_at = ? WHERE id = ?")
    .run(Date.now(), id);
  writeSetting(options.db, DEFAULT_SOURCE_KEY, "env");
  return { seeded: true, id, reason: "env" };
}

/**
 * Admin write: flag exactly one provider, or clear the flag.
 * @param {{db: object, id: string}} opts  empty id clears
 * @returns {{ok: boolean, id: string, source: string, status?: number, error?: string}}
 */
function setDefaultProvider(opts) {
  const options = opts || {};
  mustHaveDb(options.db);
  ensureIsDefaultColumn(options.db);
  const id = String(options.id == null ? "" : options.id).trim().toLowerCase();
  if (!id) {
    options.db.exec("UPDATE providers SET is_default = 0 WHERE is_default = 1");
    writeSetting(options.db, DEFAULT_SOURCE_KEY, "env");
    return { ok: true, id: "", source: "env" };
  }
  if (!ID_RE.test(id)) {
    return { ok: false, id: "", source: "", status: 400, error: "invalid provider id" };
  }
  if (!providerExists(options.db, id)) {
    return { ok: false, id: "", source: "", status: 404, error: "unknown provider: " + id };
  }
  options.db.exec("UPDATE providers SET is_default = 0 WHERE is_default = 1");
  options.db
    .prepare("UPDATE providers SET is_default = 1, updated_at = ? WHERE id = ?")
    .run(Date.now(), id);
  writeSetting(options.db, DEFAULT_SOURCE_KEY, "admin");
  return { ok: true, id, source: "admin" };
}

/**
 * Stable reorder: default-provider candidates first, everything else in
 * its existing priority order. An unknown default changes nothing.
 * @param {Array<{provider: string}>} candidates
 * @param {string} defaultId
 * @returns {Array} the same objects, possibly reordered
 */
function orderDefaultFirst(candidates, defaultId) {
  if (!Array.isArray(candidates) || candidates.length < 2) return candidates;
  if (!defaultId) return candidates;
  const first = [];
  const rest = [];
  for (const c of candidates) {
    if (c && c.provider === defaultId) first.push(c);
    else rest.push(c);
  }
  return first.length ? first.concat(rest) : candidates;
}

module.exports = {
  DEFAULT_SOURCE_KEY,
  ensureIsDefaultColumn,
  resolveDefaultProviderId,
  seedDefaultProvider,
  setDefaultProvider,
  orderDefaultFirst,
};
