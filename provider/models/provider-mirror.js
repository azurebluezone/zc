// Provider mirror: ENV config <-> providers table. The mirror never reads or
// writes plaintext keys: new rows get api_key '', DB rows keep theirs.
"use strict";

const { parseCustomModelsEnv } = require("./models-seed.js");

function serializeModelList(models) {
  return (models || [])
    .map((m) => {
      if (typeof m === "string") return m;
      const name = typeof m === "object" && m ? String(m.name || "") : "";
      const apiModel = typeof m === "object" && m ? String(m.apiModel || m.name || "") : "";
      return name === apiModel ? name : name + "=>" + apiModel;
    })
    .join(",");
}

const LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
]);

function isLoopbackHost(host) {
  const normalized = String(host == null ? "" : host)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  return (
    LOOPBACK_HOSTS.has(normalized) || /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    return u.protocol === "unix:" || isLoopbackHost(u.hostname);
  } catch (_) {
    return false;
  }
}

function providerRequiresKey(p) {
  if (!p) return false;
  if (p.requiresKey === true) return true;
  if (p.requiresKey === false) return false;
  if (p.socketPath) return false;
  if (p.type === "llamacpp") return false;
  if (isLoopbackUrl(p.baseUrl)) return false;
  return true;
}

function syncProviders({ db, providers }) {
  if (!db) throw new Error("provider-mirror: no db handle");
  if (!Array.isArray(providers)) throw new Error("provider-mirror: providers must be an array");
  const now = Date.now();
  const getProvider = db.prepare("SELECT source FROM providers WHERE id = ?");
  const insertProvider = db.prepare(`
    INSERT INTO providers
      (id, name, type, base_url, api_key, models, socket_path, priority,
       enabled, requires_key, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'env', ?, ?)
  `);
  const updateEnvProvider = db.prepare(`
    UPDATE providers SET
      name = ?, type = ?, base_url = ?, models = ?, socket_path = ?,
      enabled = ?, requires_key = ?, updated_at = ?
    WHERE id = ? AND source = 'env'
  `);
  const updateDbProvider = db.prepare(
    "UPDATE providers SET models = ?, updated_at = ? WHERE id = ?"
  );
  let inserted = 0;
  let updatedEnv = 0;
  let updatedDb = 0;
  const seen = new Set();
  for (const p of providers) {
    if (!p || !p.id) throw new Error("provider-mirror: provider without id");
    seen.add(p.id);
    const modelList = serializeModelList(p.models);
    const priority = Number.isFinite(Number(p.priority)) ? Number(p.priority) : 99;
    const enabled = p.enabled === false ? 0 : 1;
    const requiresKey = providerRequiresKey(p) ? 1 : 0;
    const row = getProvider.get(p.id);
    if (!row) {
      insertProvider.run(
        p.id,
        p.name || p.id,
        p.type || "openai",
        p.baseUrl || "",
        modelList,
        p.socketPath || "",
        priority,
        enabled,
        requiresKey,
        now,
        now
      );
      inserted++;
    } else if (row.source === "db") {
      if (updateDbProvider.run(modelList, now, p.id).changes > 0) updatedDb++;
    } else {
      if (
        updateEnvProvider.run(
          p.name || p.id,
          p.type || "openai",
          p.baseUrl || "",
          modelList,
          p.socketPath || "",
          enabled,
          requiresKey,
          now,
          p.id
        ).changes > 0
      ) {
        updatedEnv++;
      }
    }
  }
  const stale = db.prepare("SELECT id FROM providers WHERE source = 'env'").all();
  const drop = db.prepare("DELETE FROM providers WHERE id = ? AND source = 'env'");
  let staleDeleted = 0;
  for (const row of stale) {
    if (!seen.has(row.id)) {
      if (drop.run(row.id).changes > 0) staleDeleted++;
    }
  }
  return { ok: true, inserted, updatedEnv, updatedDb, staleDeleted };
}

function loadDbProviders({ db }) {
  if (!db) throw new Error("provider-mirror: no db handle");
  const rows = db
    .prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC")
    .all();
  return rows
    .filter((row) => row.source !== "env")
    .map((row) => ({
      id: row.id,
      name: row.name || row.id,
      type: String(row.type || "openai").toLowerCase(),
      baseUrl: row.base_url || "",
      socketPath: row.socket_path || "",
      priority: Number.isFinite(Number(row.priority)) ? Number(row.priority) : 99,
      enabled: row.enabled !== 0,
      requiresKey:
        row.requires_key === null || row.requires_key === undefined
          ? undefined
          : row.requires_key === 1,
      models: row.models ? parseCustomModelsEnv(row.models) : [],
      hasKey: Boolean(row.api_key),
      source: "db",
    }));
}

module.exports = {
  serializeModelList,
  isLoopbackHost,
  isLoopbackUrl,
  providerRequiresKey,
  syncProviders,
  loadDbProviders,
};
