"use strict";

// One lookup order for every runtime setting: DB, env, then a loud error.
// The .env file itself is read by lib/env.js (loadProcessEnv); this module
// only resolves keys that are already in process.env or the database.

const BOOLEAN_TRUE = new Set(["1", "true", "yes", "on"]);
const BOOLEAN_FALSE = new Set(["0", "false", "no", "off"]);

class ConfigError extends Error {
  constructor(key, detail) {
    super(
      'Missing configuration "' +
        key +
        '": checked the database settings table, then the environment.' +
        (detail ? " " + detail : ""),
    );
    this.name = "ConfigError";
    this.code = "ZC_CONFIG_MISSING";
    this.key = key;
  }
}

function clean(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text === "" ? undefined : text;
}

/**
 * Read one key from the settings KV table.
 * A missing table is treated as "not configured", never as a crash: an old
 * database must not stop the gateway from reading env values.
 */
function readSettingRow(db, key) {
  if (!db || typeof db.prepare !== "function") return undefined;
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    if (!row) return undefined;
    return clean(row.value);
  } catch (_) {
    return undefined;
  }
}

/**
 * Resolve one setting without guessing.
 * @param {string} key
 * @param {{db?: object, env?: object, allowEmpty?: boolean}} [opts]
 * @returns {{key: string, value: string, source: "db"|"env"|"empty"}}
 */
function resolveSetting(key, opts) {
  const o = opts || {};
  const name = clean(key);
  if (!name) {
    throw new ConfigError("<empty>", "The setting key itself is empty.");
  }
  const env = o.env || process.env;

  const fromDb = readSettingRow(o.db, name);
  if (fromDb !== undefined) return { key: name, value: fromDb, source: "db" };

  const fromEnv = clean(env[name]);
  if (fromEnv !== undefined) return { key: name, value: fromEnv, source: "env" };

  if (o.allowEmpty) return { key: name, value: "", source: "empty" };
  throw new ConfigError(name);
}

/** Resolve one setting and return only its value. */
function requireSetting(key, opts) {
  return resolveSetting(key, opts).value;
}

/** Integer resolver with an explicit range check. */
function resolveInt(key, opts) {
  const o = opts || {};
  const resolved = resolveSetting(key, o);
  const value = Number(resolved.value);
  const min = Number.isFinite(o.min) ? o.min : Number.MIN_SAFE_INTEGER;
  const max = Number.isFinite(o.max) ? o.max : Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(value) || value < min || value > max) {
    const err = new ConfigError(
      resolved.key,
      'Value "' +
        resolved.value +
        '" from ' +
        resolved.source +
        " is not an integer in [" +
        min +
        ", " +
        max +
        "].",
    );
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  return { key: resolved.key, value, source: resolved.source };
}

/** TCP/UDP port resolver: 1..65535. */
function resolvePort(key, opts) {
  return resolveInt(key, Object.assign({ min: 1, max: 65535 }, opts || {}));
}

/** Boolean resolver: 1/0, true/false, yes/no, on/off. */
function resolveBool(key, opts) {
  const resolved = resolveSetting(key, opts);
  const lowered = resolved.value.toLowerCase();
  if (BOOLEAN_TRUE.has(lowered)) {
    return { key: resolved.key, value: true, source: resolved.source };
  }
  if (BOOLEAN_FALSE.has(lowered)) {
    return { key: resolved.key, value: false, source: resolved.source };
  }
  const err = new ConfigError(
    resolved.key,
    'Value "' + resolved.value + '" from ' + resolved.source + " is not a boolean.",
  );
  err.code = "ZC_CONFIG_INVALID";
  throw err;
}

/** JSON resolver for settings stored as text (DB) or env strings. */
function resolveJson(key, opts) {
  const resolved = resolveSetting(key, opts);
  try {
    return { key: resolved.key, value: JSON.parse(resolved.value), source: resolved.source };
  } catch (e) {
    const err = new ConfigError(
      resolved.key,
      "Value from " + resolved.source + " is not valid JSON: " + e.message,
    );
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
}

// ─── Phase T: runtime config (gap #8) ──────────────────────────────
// Admin-mutable behavior knobs, stored as ONE JSON object under the
// settings key "runtime_config". Only the keys in MUTABLE_RUNTIME_KEYS
// can change through the API — never secrets, API keys, ports, bind
// host, or provider credentials (those stay ENV-only). Every key below
// has a real consumer in api.js; a key with no consumer must not be
// added here.
//   context_budget_*  -> buildSystemPrompt -> injectContext (Phase R)
//   agent_memory_max_entries -> saveAgentTurn -> saveAgentMemory (Phase R)
//   web_search_max_results   -> /api/input webSearch delegate (Phase S)
//   retention_log_days, retention_agent_memory_days -> runDbRetention (Phase AR)
const RUNTIME_CONFIG_KEY = "runtime_config";

const MUTABLE_RUNTIME_KEYS = {
  context_budget_total: { type: "int", min: 1000, max: 20000, default: 6000 },
  context_budget_ssot: { type: "int", min: 0, max: 10000, default: 2500 },
  context_budget_syllabus: { type: "int", min: 0, max: 10000, default: 2500 },
  context_budget_memory: { type: "int", min: 0, max: 5000, default: 1000 },
  agent_memory_max_entries: { type: "int", min: 1, max: 50, default: 10 },
  web_search_max_results: { type: "int", min: 1, max: 10, default: 5 },
  // Phase AR (audit D-09): the retention bounds. Rows in request_log /
  // session_log older than retention_log_days are deleted; agent_memory
  // rows older than retention_agent_memory_days are deleted and the
  // entries of surviving rows are trimmed to agent_memory_max_entries.
  // Admin-mutable DB settings like the other runtime knobs — never env.
  retention_log_days: { type: "int", min: 1, max: 365, default: 30 },
  retention_agent_memory_days: { type: "int", min: 1, max: 365, default: 90 },
};

function runtimeDefaults() {
  const out = {};
  for (const [key, spec] of Object.entries(MUTABLE_RUNTIME_KEYS)) out[key] = spec.default;
  return out;
}

// Read the stored runtime_config blob. Missing table, missing row, or
// invalid JSON all mean "no overrides" — never a crash.
function readRuntimeConfig(db) {
  if (!db || typeof db.prepare !== "function") return {};
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(RUNTIME_CONFIG_KEY);
    if (!row) return {};
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch (e) {
    console.warn("[CONFIG] runtime_config unreadable, using defaults: " + (e && e.message ? e.message : String(e)));
    return {};
  }
}

// The merged runtime config: defaults, with each stored value applied
// only when it is the right type and in range (a bad stored value falls
// back to its default with a warning, never into a live call).
function getRuntimeConfig(db) {
  const merged = runtimeDefaults();
  const stored = readRuntimeConfig(db);
  for (const [key, spec] of Object.entries(MUTABLE_RUNTIME_KEYS)) {
    if (stored[key] === undefined) continue;
    const problem = validateRuntimeValue(spec, stored[key]);
    if (problem) {
      console.warn("[CONFIG] stored runtime value for \"" + key + "\" ignored (" + problem + ")");
      continue;
    }
    merged[key] = stored[key];
  }
  return merged;
}

// One merged value. Throws ConfigError (ZC_CONFIG_INVALID) for a key
// that is not mutable through the API.
function getRuntimeValue(db, key) {
  const name = typeof key === "string" ? key.trim() : "";
  if (!MUTABLE_RUNTIME_KEYS[name]) {
    const err = new ConfigError(name || "<empty>", "is not a mutable runtime config key.");
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  return getRuntimeConfig(db)[name];
}

function validateRuntimeValue(spec, value) {
  if (spec.type === "int") {
    if (typeof value !== "number" || !Number.isInteger(value)) return "value must be an integer";
    if (value < spec.min || value > spec.max) {
      return "value must be between " + spec.min + " and " + spec.max;
    }
    return null;
  }
  return "unsupported value type";
}

// Validate and persist one runtime key. The settings table is created
// here if a bare database has none yet (same DDL as db-schema.sql).
// Returns { key, value, config } — the merged config after the write.
function setRuntimeConfigValue(db, key, value) {
  const name = typeof key === "string" ? key.trim() : "";
  const spec = MUTABLE_RUNTIME_KEYS[name];
  if (!spec) {
    const err = new ConfigError(name || "<empty>", "is not a mutable runtime config key.");
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name)) {
    const err = new ConfigError(name, "is a secret-like key and can never change through the API.");
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  const problem = validateRuntimeValue(spec, value);
  if (problem) {
    const err = new ConfigError(name, problem + ".");
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  if (!db || typeof db.prepare !== "function") {
    const err = new ConfigError(name, "no database handle.");
    err.code = "ZC_CONFIG_INVALID";
    throw err;
  }
  const merged = getRuntimeConfig(db);
  merged[name] = value;
  db.exec(
    "CREATE TABLE IF NOT EXISTS settings (" +
      "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)",
  );
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(RUNTIME_CONFIG_KEY, JSON.stringify(merged), Date.now());
  return { key: name, value, config: merged };
}

module.exports = {
  ConfigError,
  resolveSetting,
  requireSetting,
  resolveInt,
  resolvePort,
  resolveBool,
  resolveJson,
  RUNTIME_CONFIG_KEY,
  MUTABLE_RUNTIME_KEYS,
  readRuntimeConfig,
  getRuntimeConfig,
  getRuntimeValue,
  setRuntimeConfigValue,
};
