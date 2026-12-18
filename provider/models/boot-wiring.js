// Boot wiring: the order in which the seed + mirror modules run at boot.
// The caller owns the DB handle and the env-built provider list; this module
// owns only the order. Any step throwing fails the boot directly.
"use strict";

const { seedModels } = require("./models-seed.js");
const { syncProviders, loadDbProviders } = require("./provider-mirror.js");
const { seed: seedAgents } = require("../../lib/foundation/bootstrap-seed.js");

function loadModels(db) {
  if (!db) throw new Error("boot-wiring: no db handle");
  const rows = db
    .prepare("SELECT provider, name, api_model FROM models ORDER BY id ASC")
    .all();
  const byProvider = {};
  for (const r of rows) {
    if (!byProvider[r.provider]) byProvider[r.provider] = [];
    byProvider[r.provider].push(
      r.name === r.api_model ? r.name : { name: r.name, apiModel: r.api_model }
    );
  }
  return { rows: rows.length, byProvider };
}

function loadDisabledState(db) {
  if (!db) throw new Error("boot-wiring: no db handle");
  let settingIds = [];
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'provider_disabled'")
      .get();
    settingIds = row && row.value ? JSON.parse(row.value) : [];
  } catch (_) {
    // settings table missing on an old DB — no durable disables.
  }
  let dbIds = [];
  try {
    dbIds = db.prepare("SELECT id FROM providers WHERE enabled = 0").all().map((r) => r.id);
  } catch (_) {
    // providers table missing on an old DB.
  }
  const disabledModels = new Set();
  try {
    for (const r of db.prepare("SELECT provider, name FROM models WHERE enabled = 0").all()) {
      disabledModels.add(r.provider + "::" + r.name);
    }
  } catch (_) {
    // models.enabled column missing on an old DB.
  }
  return {
    disabledProviders: [...new Set([...settingIds, ...dbIds])],
    disabledModels: [...disabledModels],
  };
}

function normalizePriorities(db, providers) {
  // Phase AR (audit D-24): the old code renumbered every provider 1..N on
  // every boot and wrote it back to the models AND providers tables, so an
  // admin's arranged order was erased on the next restart. The DB is the
  // runtime truth (DB-first): a stored priority wins over the list order.
  // Only a provider with no stored row takes its list priority (the seed
  // order for a fresh boot). This function never writes to the DB —
  // inserts carry the effective priority, updates never touch it.
  const stored = new Map();
  if (db) {
    try {
      for (const r of db.prepare("SELECT id, priority FROM providers").all()) {
        if (Number.isFinite(Number(r.priority))) stored.set(r.id, Number(r.priority));
      }
    } catch (_) {
      // providers table missing on an old DB — list order stands.
    }
  }
  let changed = 0;
  for (const p of providers) {
    const listPriority = Number.isFinite(Number(p.priority)) ? Number(p.priority) : 99;
    if (stored.has(p.id)) {
      if (stored.get(p.id) !== listPriority) changed++;
      p.priority = stored.get(p.id);
    } else {
      p.priority = listPriority;
    }
  }
  providers.sort(
    (a, b) =>
      (Number.isFinite(Number(a.priority)) ? Number(a.priority) : 99) -
        (Number.isFinite(Number(b.priority)) ? Number(b.priority) : 99) ||
      String(a.id).localeCompare(String(b.id))
  );
  return { count: providers.length, changed };
}

function servedModels(providers) {
  return providers
    .filter((p) => p.enabled !== false && Array.isArray(p.models) && p.models.length > 0)
    .flatMap((p) =>
      p.models.map((m) => (typeof m === "string" ? m : String(m.name || "")))
    )
    .filter(Boolean);
}

function boot({ db, providers, agents }) {
  if (!db) throw new Error("boot-wiring: no db handle");
  if (!Array.isArray(providers)) throw new Error("boot-wiring: providers must be an array");
  const loaded = loadModels(db);
  const disabled = loadDisabledState(db);
  for (const p of providers) {
    if (disabled.disabledProviders.includes(p.id)) p.enabled = false;
  }
  const normalized = normalizePriorities(db, providers);
  const seeded = seedModels({ db, providers });
  const mirrored = syncProviders({ db, providers });
  const dbProviders = loadDbProviders({ db });
  const served = servedModels(providers);
  let agentSeed = { agents: 0, rules: 0 };
  if (agents) {
    agentSeed = seedAgents({
      db,
      schemaPath: agents.schemaPath,
      agentsDir: agents.agentsDir,
      personasDir: agents.personasDir,
      ethicsPath: agents.ethicsPath,
    });
  }
  return {
    ok: true,
    modelsLoaded: loaded.rows,
    modelsSeeded: seeded.synced,
    staleModelsDeleted: seeded.staleDeleted,
    pinnedModelsKept: seeded.pinnedKept,
    providersInserted: mirrored.inserted,
    providersUpdatedEnv: mirrored.updatedEnv,
    providersUpdatedDb: mirrored.updatedDb,
    staleProvidersDeleted: mirrored.staleDeleted,
    dbProvidersLoaded: dbProviders.length,
    prioritiesNormalized: normalized.changed,
    servedModels: served,
    agentsMapped: agentSeed.agentProviders ? agentSeed.agentProviders.mapped : 0,
    agentsUpdated: agentSeed.agentProviders ? agentSeed.agentProviders.updated : 0,
    agentsUnresolved: agentSeed.agentProviders ? agentSeed.agentProviders.unresolved : 0,
    agentsSeeded: agentSeed.agents,
    rulesSeeded: agentSeed.rules,
  };
}

module.exports = { loadModels, loadDisabledState, normalizePriorities, servedModels, boot };
