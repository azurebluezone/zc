"use strict";

// Service mapping: one file, single source of truth for which models
// serve which non-chat service (audio / video / image). A route never
// branches on a provider or model name; it asks this module which
// models are mapped to the service, by the service's parameters.
//
// Rules:
//   - The mapping lives in the DB (service_groups + service_models);
//     this file is the seed only. Boot inserts missing services and
//     re-feeds seed mappings from evidence; it never overwrites an
//     admin's mapping (DB-first).
//   - A mapping row has a source: "seed" (fed from evidence) or
//     "admin" (made through the admin route). The sync only touches
//     seed rows: a seed row whose evidence is gone is removed; an
//     admin row is never removed by the sync.
//   - Evidence: the image service is fed by the models table flag
//     supports_media = 1 (a model proven to take media). Audio and
//     video have no per-model capability flag in the DB yet, so they
//     have no seed rule — an admin maps models to them explicitly.
//     No model is ever invented for a service.
//   - Phase AY: a service with no mapped model falls back to the
//     normal chat loop and answers honestly (mapped:false,
//     fallback:"chat-completion") — never fake audio/video bytes,
//     never a silent model substitution for an asked model. A mapped
//     model with no adapter still fails closed (not implemented).

const SERVICES = Object.freeze({
  audio: Object.freeze({
    description: "Audio in, text out (transcription) and text in, audio out (speech).",
    params: Object.freeze({
      input: "multipart/form-data, one file part named \"file\" (audio/*)",
      model: "model alias, optional — must be mapped to the audio service",
      output: "OpenAI transcription / speech object",
    }),
    seed: "none",
  }),
  video: Object.freeze({
    description: "Video in, text out (video generation / understanding). No video adapter exists yet.",
    params: Object.freeze({
      input: "multipart/form-data, one file part named \"file\" (video/*)",
      model: "model alias, optional — must be mapped to the video service",
      output: "OpenAI video object",
    }),
    seed: "none",
  }),
  image: Object.freeze({
    description: "Image in, text out — image_url parts in chat.",
    params: Object.freeze({
      input: "OpenAI content part {type:\"image_url\", image_url:{url}}",
      model: "model alias, optional — must be mapped to the image service",
      output: "chat completion, with the image part delivered to the model",
    }),
    seed: "supports_media",
  }),
});

const SERVICE_IDS = Object.keys(SERVICES);

function isService(id) {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(SERVICES, id);
}

function fail(message) {
  throw new Error("service-mapping: " + message);
}

function ensureServiceTables(db) {
  if (!db) fail("no db handle");
  db.exec(
    "CREATE TABLE IF NOT EXISTS service_groups (" +
    "service TEXT PRIMARY KEY, " +
    "description TEXT NOT NULL DEFAULT '', " +
    "params TEXT NOT NULL DEFAULT '{}', " +
    "updated_at INTEGER DEFAULT 0)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS service_models (" +
    "service TEXT NOT NULL, " +
    "provider TEXT NOT NULL, " +
    "model TEXT NOT NULL, " +
    "source TEXT NOT NULL DEFAULT 'seed', " +
    "created_at INTEGER DEFAULT 0, " +
    "updated_at INTEGER DEFAULT 0, " +
    "PRIMARY KEY (service, provider, model))",
  );
}

// Evidence-fed seed rows for one service, from the models table.
// Only the image service has a seed rule (supports_media = 1 on an
// enabled model row). Audio/video return no rows: no per-model audio
// or video capability flag exists in the DB, so nothing can be proven
// about a model for those services.
function seedRowsFor(db, service) {
  if (!isService(service)) return [];
  if (SERVICES[service].seed !== "supports_media") return [];
  try {
    return db.prepare(
      "SELECT provider, name AS model FROM models " +
      "WHERE supports_media = 1 AND enabled = 1",
    ).all().map((r) => ({ provider: r.provider, model: r.model }));
  } catch (_) {
    return [];
  }
}

// Insert missing services, then reconcile seed mappings with current
// evidence. Never touches admin rows. Returns {added, removed}.
function syncServiceMappings(db) {
  if (!db) fail("no db handle");
  ensureServiceTables(db);
  const now = Date.now();
  const insertService = db.prepare(
    "INSERT OR IGNORE INTO service_groups (service, description, params, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (const id of SERVICE_IDS) {
    insertService.run(id, SERVICES[id].description, JSON.stringify(SERVICES[id].params), now);
  }
  let added = 0;
  let removed = 0;
  const insertModel = db.prepare(
    "INSERT OR IGNORE INTO service_models (service, provider, model, source, created_at, updated_at) VALUES (?, ?, ?, 'seed', ?, ?)",
  );
  const deleteModel = db.prepare(
    "DELETE FROM service_models WHERE service = ? AND provider = ? AND model = ? AND source = 'seed'",
  );
  for (const id of SERVICE_IDS) {
    const wanted = seedRowsFor(db, id);
    const wantedKeys = new Set(wanted.map((r) => r.provider + "::" + r.model));
    for (const r of wanted) {
      const res = insertModel.run(id, r.provider, r.model, now, now);
      if (res.changes > 0) added += 1;
    }
    let current = [];
    try {
      current = db.prepare(
        "SELECT provider, model FROM service_models WHERE service = ? AND source = 'seed'",
      ).all(id);
    } catch (_) {
      current = [];
    }
    for (const r of current) {
      if (!wantedKeys.has(r.provider + "::" + r.model)) {
        const res = deleteModel.run(id, r.provider, r.model);
        if (res.changes > 0) removed += 1;
      }
    }
  }
  return { added, removed };
}

// Boot seed: services + evidence-fed mappings. Same as the sync; the
// name says what boot does with it.
function seedServiceGroups(db) {
  return syncServiceMappings(db);
}

// All services with their mapped models (provider + real model name,
// source). Admin-only data — the caller decides who may see it.
function listServices(db) {
  if (!db) fail("no db handle");
  ensureServiceTables(db);
  const out = [];
  for (const id of SERVICE_IDS) {
    let models = [];
    try {
      models = db.prepare(
        "SELECT provider, model, source FROM service_models WHERE service = ? ORDER BY provider ASC, model ASC",
      ).all(id);
    } catch (_) {
      models = [];
    }
    out.push({
      service: id,
      description: SERVICES[id].description,
      params: SERVICES[id].params,
      models,
    });
  }
  return out;
}

// Mapped models for one service, in mapping order. Unknown service
// returns an empty list — the caller checks isService first when the
// service name came from a client.
function findServiceModels(db, service) {
  if (!db || !isService(service)) return [];
  try {
    return db.prepare(
      "SELECT provider, model, source FROM service_models WHERE service = ? ORDER BY provider ASC, model ASC",
    ).all(service);
  } catch (_) {
    return [];
  }
}

function isModelMapped(db, service, provider, model) {
  if (!db || !isService(service) || !provider || !model) return false;
  try {
    const row = db.prepare(
      "SELECT 1 AS one FROM service_models WHERE service = ? AND provider = ? AND model = ? LIMIT 1",
    ).get(service, provider, model);
    return !!row;
  } catch (_) {
    return false;
  }
}

// Resolve a model for a service. opts.modelAlias (optional) is a
// client-facing alias; it is resolved through the agents table, and
// the resolved model must be mapped to the service. Without an alias
// the first mapped model wins (mapping order). No mapped model at
// all -> {ok:false, reason:"no-service-model"}; an asked model that
// is not mapped -> {ok:false, reason:"model-not-mapped"}. There is
// no fallback to an unmapped model, ever.
function resolveServiceModel(db, service, opts) {
  if (!db) return { ok: false, reason: "no-db" };
  if (!isService(service)) return { ok: false, reason: "unknown-service" };
  // An empty service reports no-service-model whatever the client
  // asked for; the route decides fallback vs refusal (Phase AY).
  // Only a non-empty service can refuse one asked model (400).
  const rows = findServiceModels(db, service);
  if (rows.length === 0) return { ok: false, reason: "no-service-model" };
  const alias = opts && typeof opts.modelAlias === "string" ? opts.modelAlias.trim() : "";
  if (alias) {
    let real = null;
    try {
      const row = db.prepare("SELECT model FROM agents WHERE alias = ?").get(alias);
      real = row && row.model ? row.model : null;
    } catch (_) {
      real = null;
    }
    if (!real) return { ok: false, reason: "unknown-model", alias };
    let mapped = null;
    try {
      mapped = db.prepare(
        "SELECT provider, model FROM service_models WHERE service = ? AND model = ? ORDER BY provider ASC LIMIT 1",
      ).get(service, real);
    } catch (_) {
      mapped = null;
    }
    if (!mapped) return { ok: false, reason: "model-not-mapped", alias, model: real };
    return { ok: true, provider: mapped.provider, model: mapped.model, alias };
  }
  return { ok: true, provider: rows[0].provider, model: rows[0].model };
}

// Admin mapping: the model must exist in the models table and be
// enabled; the row is source "admin" and the sync never removes it.
function mapModel(db, service, provider, model) {
  if (!db) return { ok: false, reason: "no-db" };
  if (!isService(service)) return { ok: false, reason: "unknown-service" };
  if (!provider || !model) return { ok: false, reason: "model-required" };
  let row = null;
  try {
    row = db.prepare(
      "SELECT provider, name FROM models WHERE provider = ? AND name = ? AND enabled = 1",
    ).get(provider, model);
  } catch (_) {
    row = null;
  }
  if (!row) return { ok: false, reason: "model-not-served" };
  ensureServiceTables(db);
  const now = Date.now();
  const res = db.prepare(
    "INSERT OR IGNORE INTO service_models (service, provider, model, source, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?)",
  ).run(service, provider, model, now, now);
  return { ok: true, service, provider, model, source: "admin", created: res.changes > 0 };
}

// Admin unmap: removes any row (seed or admin). A seed row whose
// evidence still holds returns on the next sync — the sync, not the
// delete, is the authority for seed rows.
function unmapModel(db, service, provider, model) {
  if (!db) return { ok: false, reason: "no-db" };
  if (!isService(service)) return { ok: false, reason: "unknown-service" };
  if (!provider || !model) return { ok: false, reason: "model-required" };
  ensureServiceTables(db);
  const res = db.prepare(
    "DELETE FROM service_models WHERE service = ? AND provider = ? AND model = ?",
  ).run(service, provider, model);
  if (res.changes === 0) return { ok: false, reason: "not-mapped" };
  return { ok: true, service, provider, model, deleted: res.changes };
}

module.exports = {
  SERVICES,
  SERVICE_IDS,
  isService,
  ensureServiceTables,
  seedServiceGroups,
  syncServiceMappings,
  listServices,
  findServiceModels,
  isModelMapped,
  resolveServiceModel,
  mapModel,
  unmapModel,
};
