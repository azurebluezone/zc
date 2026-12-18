"use strict";

// Runtime boot snapshot (Phase BA). The gateway used to write a plaintext
// startup file on every launch, overwriting the previous one. Runtime
// operator settings now live in the gateway database as ONE settings row
// (key "runtime_boot_snapshot"), written insert-only: an existing row is
// never overwritten by a later boot. Secrets stay out of the snapshot
// (key-like names are redacted) and model lists are written aliased,
// dropping any model with no persona alias.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { scrubRemoteUrl } = require("./url-guard");

const SNAPSHOT_KEY = "runtime_boot_snapshot";

const RELEVANT_ENV_KEYS = [
  "PORT", "SERVER_PORT", "UDS", "UDS_PORT", "APP_URL", "DOMAIN",
  "NOTE_ENCRYPTION_KEY", "NOTE_TTL", "MAX_NOTE_SIZE",
  "OPENCODE_MODELS", "GROQ_MODELS", "GEMINI_MODELS",
  "ADMIN_USER", "ADMIN_API_KEY",
  "PUSHER_APP_ID", "PUSHER_KEY", "PUSHER_SECRET", "PUSHER_CLUSTER",
  "MAIN_HOST", "CADDY_HTTP_PORT", "CADDY_HTTPS_PORT", "TLS_MODE",
  "EDGE_PROVIDER", "EDGE_APPLY",
];

function loadModelAliases(personasDir) {
  const map = new Map();
  const dir = personasDir || path.join(__dirname, "foundation", "personas");
  try {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (meta.modelReal && meta.modelId) map.set(meta.modelReal, meta.modelId);
    }
  } catch (_) {
    // No aliases available: unmapped models are dropped, never written raw.
  }
  return map;
}

function aliasModels(names, aliases) {
  return (Array.isArray(names) ? names : [])
    .map((n) => aliases.get(String(n).trim()))
    .filter(Boolean);
}

function collectBootSnapshot(env, personasDir) {
  const source = env || process.env;
  const snapshot = {
    savedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      hostname: os.hostname(),
      cwd: process.cwd(),
      pid: process.pid,
      cpus: os.cpus().length,
      totalMemGB: Math.round((os.totalmem() / 1073741824) * 100) / 100,
    },
    envVars: {},
    providers: {},
    edge: {
      provider: source.EDGE_PROVIDER || "auto",
      mainHost: source.MAIN_HOST || "",
      httpPort: source.CADDY_HTTP_PORT || "80",
      httpsPort: source.CADDY_HTTPS_PORT || "443",
      tlsMode: source.TLS_MODE || "internal",
      adminPaths: ["/admin", "/api/admin"],
      apply: source.EDGE_APPLY === "1",
    },
  };

  const aliases = loadModelAliases(personasDir);
  for (const key of RELEVANT_ENV_KEYS) {
    if (!source[key]) continue;
    if (key.includes("KEY") || key.includes("SECRET")) {
      snapshot.envVars[key] = "***REDACTED***";
    } else if (key.endsWith("_MODELS")) {
      const aliased = aliasModels(String(source[key]).split(","), aliases);
      if (aliased.length) snapshot.envVars[key] = aliased.join(",");
    } else {
      snapshot.envVars[key] = source[key];
    }
  }

  for (const k of Object.keys(source)) {
    const m = /^CUSTOM_PROVIDER_(\d+)_NAME$/.exec(k);
    if (!m) continue;
    const n = m[1];
    const name = source[k];
    snapshot.providers[name] = {
      name,
      url: scrubRemoteUrl(source[`CUSTOM_PROVIDER_${n}_URL`] || ""),
      type: source[`CUSTOM_PROVIDER_${n}_TYPE`] || "openai",
      priority: source[`CUSTOM_PROVIDER_${n}_PRIORITY`] || "",
      models: aliasModels(
        String(source[`CUSTOM_PROVIDER_${n}_MODELS`] || "").split(","),
        aliases,
      ),
    };
  }

  return snapshot;
}

// Insert-only: CREATE IF NOT EXISTS + INSERT OR IGNORE. A second call (a
// later boot) reports inserted:false and leaves the stored row untouched.
function saveBootSnapshotOnce(db, snapshot) {
  if (!db) throw new Error("boot-snapshot requires a database handle");
  const payload = snapshot || collectBootSnapshot();
  db.exec(
    "CREATE TABLE IF NOT EXISTS settings (" +
      "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)",
  );
  const value = JSON.stringify(payload);
  const info = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
  ).run(SNAPSHOT_KEY, value, Date.now());
  return { ok: true, key: SNAPSHOT_KEY, inserted: Number(info.changes) > 0 };
}

function readBootSnapshot(db) {
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(SNAPSHOT_KEY);
    return row ? JSON.parse(row.value) : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  SNAPSHOT_KEY,
  collectBootSnapshot,
  saveBootSnapshotOnce,
  readBootSnapshot,
};
