// Models seed: ENV lists -> models table. No remote download, no hardcoded
// provider or model names; the caller supplies the provider list.
"use strict";

const path = require("node:path");

function modelKind(m) {
  const declared = typeof m === "object" && m ? String(m.type || "").toLowerCase() : "";
  if (declared === "chat" || declared === "other") return declared;
  const api = String(apiModelName(m) || "").toLowerCase();
  if (/(embed|rerank|moderation|whisper|tts|transcribe|vision-encoder|image|imagen|nano-banana|lyria|veo|orpheus|speech|video)/.test(api)) return "other";
  return "chat";
}

function providerDisplayName(id, p) {
  const socketPath = String((p && p.socketPath) || "");
  if (socketPath) {
    const base = path.basename(socketPath).replace(/\.sock$/i, "");
    if (/llama/i.test(base) || /llama/i.test(socketPath)) return "llama UDS";
    return (base || id) + " UDS";
  }
  return (p && p.name) || id;
}

function parseModelsEnv(str) {
  if (!str || !str.trim()) return [];
  return str
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const arrow = entry.indexOf("=>");
      if (arrow > 0) {
        return { name: entry.slice(0, arrow).trim(), apiModel: entry.slice(arrow + 2).trim() };
      }
      const idx = entry.indexOf(":");
      if (idx > 0) {
        return { name: entry.slice(0, idx).trim(), apiModel: entry.slice(idx + 1).trim() };
      }
      return entry;
    });
}

function parseCustomModelsEnv(str) {
  if (!str || !str.trim()) return [];
  return str
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf("=>");
      if (idx > 0) {
        const name = entry.slice(0, idx).trim();
        const apiModel = entry.slice(idx + 2).trim();
        if (name && apiModel) return { name, apiModel };
      }
      return entry;
    });
}

function modelName(m) {
  return typeof m === "string" ? m : String(m.name || "").trim();
}

function apiModelName(m) {
  if (typeof m === "string") return m;
  return String(m.apiModel || m.name || "").trim();
}

function seedModels({ db, providers }) {
  if (!db) throw new Error("models-seed: no db handle");
  if (!Array.isArray(providers)) throw new Error("models-seed: providers must be an array");
  const now = Date.now();
  const upsert = db.prepare(`
    INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, name) DO UPDATE SET
      api_model = excluded.api_model,
      provider_name = excluded.provider_name,
      type = excluded.type,
      updated_at = excluded.updated_at
  `);
  let synced = 0;
  // Phase AQ (audit D-16): a provider that is disabled — or absent from
  // this run — keeps its model rows. The old code deleted EVERY stale
  // non-pinned row, so disabling a provider wiped its models on the next
  // boot. The stale prune is now scoped to the providers that took part
  // in this run (enabled, even with an empty model list: an empty list
  // means "serves nothing now", so its old rows ARE stale). Rows of a
  // disabled provider, and rows an admin disabled (enabled = 0), are
  // never pruned by the seed — disable, do not delete.
  const syncedProviders = new Set();
  for (const p of providers) {
    if (!p || !p.id) throw new Error("models-seed: provider without id");
    if (p.enabled === false) continue;
    syncedProviders.add(p.id);
    const models = Array.isArray(p.models) ? p.models : [];
    if (models.length === 0) continue;
    const priority = Number.isFinite(Number(p.priority)) ? Number(p.priority) : 99;
    for (const m of models) {
      const name = modelName(m);
      const apiModel = apiModelName(m);
      if (!name || !apiModel) throw new Error("models-seed: model without name: " + JSON.stringify(m));
      upsert.run(p.id, name, apiModel, providerDisplayName(p.id, p), modelKind(m), priority, now);
      synced++;
    }
  }
  if (synced === 0) return { ok: false, reason: "no-models-in-env", synced: 0, staleDeleted: 0, pinnedKept: 0 };
  const placeholders = [...syncedProviders].map(() => "?").join(",");
  const stale = db
    .prepare(
      "DELETE FROM models WHERE provider IN (" + placeholders + ") " +
      "AND updated_at < ? AND COALESCE(pinned,0) = 0 AND COALESCE(enabled,1) <> 0"
    )
    .run(...syncedProviders, now);
  const pinnedKept = db
    .prepare("SELECT COUNT(*) c FROM models WHERE COALESCE(pinned,0) = 1")
    .get().c;
  return { ok: true, synced, staleDeleted: stale.changes || 0, pinnedKept };
}

module.exports = { parseModelsEnv, parseCustomModelsEnv, modelKind, providerDisplayName, seedModels };
