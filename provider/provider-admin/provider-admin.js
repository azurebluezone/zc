"use strict";
// ─── provider/provider-admin/provider-admin.js ────────────────────────
// Provider admin (Phase Y, gap #20): save / test / sync / validate /
// delete providers + the admin list view. Thin api.js owns the routes;
// this module owns the rules. No route, no socket, no key in any output.
//
// Rules (old api.js lines 2078-2619, adapted to the thin gateway):
//   • id: /^[a-z0-9][a-z0-9_-]{1,48}$/i, lowercased on save. type in the
//     PROVIDER_TYPES set; custom_N is OpenAI-compatible only.
//   • baseUrl must parse with http:// or https://, or a socketPath must
//     be given. No private-IP/SSRF rejection here — a localhost provider
//     URL is the normal case (unlike the MCP remote add in Phase T).
//   • A given apiKey is validated LIVE (probe /v1/models etc.) before
//     it is persisted. A failed probe is a 400, and the error text never
//     contains the key.
//   • Keys are encrypted (AES-256-GCM, enc:v1:) via lib/secret-store and
//     never leave the server: no response, no log, no error text.
//   • An explicit priority displaces its holder (swap). Stored
//     priorities are never renumbered (Phase AR, audit D-24): a new
//     provider with no priority takes the next free slot (MAX+1).
//   • Env wins: a builtin id, or a custom_N id env defines, cannot be
//     saved as a DB row — configForId resolves env first, so a DB row
//     for such an id could never take effect. Edit .env instead.
//   • An env-disabled provider stays off even when a save asks enabled.
//   • delete removes the provider row AND its models rows; a custom_N
//     defined in env is re-mirrored from env by the api route.
//   • test persists only when persist:true AND the row exists AND its
//     source is 'db'. sync covers one provider (b.id) or all source='db'
//     providers, skips disabled ones, prunes stale model rows.
//
// MASKING BOUNDARY: admin-only responses MAY list upstream model ids
// (the operator must see them to manage — same boundary as the old admin
// panel and the Step 3 admin-only surface). They must NEVER appear in
// non-admin responses, logs, or public /v1/models. Keys NEVER appear
// anywhere.
//
// PROBE TIMEOUT: the adapters hardcode a 20s timeout in listModels and
// ignore cfg.timeout, so the default prober enforces
// PROVIDER_ADMIN_PROBE_TIMEOUT_MS (lib/env.js DEFAULTS, 15000) with
// Promise.race. The race only stops waiting — the adapter's own request
// still runs to its 20s deadline; no response is used after the timeout.

const { DEFAULTS } = require("../../lib/env");
const { encryptSecret, decryptSecret } = require("../../lib/secret-store");
const { listModels } = require("../index");
const { BUILTINS, builtinConfig } = require("../defaults");
const custom = require("../custom");
const {
  providerRequiresKey,
  serializeModelList,
  loadDbProviders,
} = require("../models/provider-mirror");
const defaultProvider = require("../default-provider");
const {
  parseCustomModelsEnv,
  modelKind,
  providerDisplayName,
} = require("../models/models-seed");
const {
  reconcileModels,
  apiModelName,
} = require("../../modules/provider-models");
const {
  createProviderHealth,
} = require("../provider-health/provider-health");
const { parseModelsEnv } = require("../models/models-seed");

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/i;
const PROVIDER_TYPES = new Set([
  "openai",
  "gemini",
  "groq",
  "ollama",
  "llamacpp",
  "opencode",
]);
// Wire transports the provider admin accepts: URL-based http/https plus a
// local Unix domain socket (socketPath). Served to the panel through the
// providers API so the HTML never carries its own copy.
const PROVIDER_TRANSPORTS = Object.freeze(["http", "https", "uds"]);
const MAX_SAFE_ERROR_CHARS = 500;

// ─── Env helpers ─────────────────────────────────────────────────────
// One place decides what "the environment defines" means, so the save
// refusal, the envDisabled flag and the key source can never disagree.

function envPrefix(id) {
  return String(id || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

// Only the literal value "false" disables (same rule as custom.js
// enabledFromEnv): "0" does not. A missing flag means enabled.
function envDisabledForId(id, env) {
  const source = env || process.env;
  if (custom.isCustomId(id)) {
    const n = custom.customNumber(id);
    return (
      String(source["CUSTOM_PROVIDER_" + n + "_ENABLED"] || "")
        .trim()
        .toLowerCase() === "false"
    );
  }
  return (
    String(source[envPrefix(id) + "_ENABLED"] || "")
      .trim()
      .toLowerCase() === "false"
  );
}

function envKeyForId(id, env) {
  const source = env || process.env;
  if (custom.isCustomId(id)) {
    return String(
      source["CUSTOM_PROVIDER_" + custom.customNumber(id) + "_KEY"] || "",
    );
  }
  return String(source[envPrefix(id) + "_API_KEY"] || "");
}

// A builtin id is env-defined only when the environment really carries a
// value for it. Without that rule an unconfigured Ollama or llama.cpp was
// always seeded, always held an individual priority, and an admin-saved
// row for the same id could never take effect. An explicit _ENABLED value
// (true or false) still counts: the operator decided it in .env.
const BUILTIN_ENV_SUFFIXES = [
  "API_KEY",
  "BASE",
  "URL",
  "MODELS",
  "TYPE",
  "DIALECT",
  "PRIORITY",
  "ENABLED",
];

function builtinEnvDefined(id, env) {
  const key = String(id || "").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(BUILTINS, key)) return false;
  const source = env || process.env;
  const prefix = envPrefix(key) + "_";
  for (const suffix of BUILTIN_ENV_SUFFIXES) {
    const value = source[prefix + suffix];
    if (String(value == null ? "" : value).trim() !== "") return true;
  }
  return false;
}

// True when the runtime config for this id comes from env, so a DB row
// could never take effect (configForId resolves env first). A builtin
// counts only when env defines it — an env-free Ollama is admin-managed.
function envDefinesId(id, env) {
  const source = env || process.env;
  if (builtinEnvDefined(id, source)) return true;
  if (custom.isCustomId(id)) return custom.fromEnv(id, source) !== null;
  return false;
}

// ─── Env provider list (single shared place) ─────────────────────────
// The exact list the boot "seed" step builds: every builtin the env really
// defines, in BUILTINS order, then every custom_N in env, priorities 1..N
// in that order. A builtin with no env value is admin-managed, so it does
// not get a list priority and its stale env mirror row is dropped by the
// sync sweep. api.js and the sync route both call this — never a second
// copy of the loop.

function buildEnvProviders(env) {
  const source = env || process.env;
  const providers = [];
  let priority = 1;
  for (const id of Object.keys(BUILTINS)) {
    if (!builtinEnvDefined(id, source)) continue;
    providers.push({
      id,
      models: parseModelsEnv(source[envPrefix(id) + "_MODELS"] || ""),
      enabled: true,
      priority: priority,
    });
    priority += 1;
  }
  for (const n of custom.listCustomNumbers(source)) {
    providers.push({
      id: "custom_" + n,
      models: parseModelsEnv(
        source["CUSTOM_PROVIDER_" + n + "_MODELS"] || "",
      ),
      enabled: true,
      priority: priority,
    });
    priority += 1;
  }
  return providers;
}

// Merge rule (documented in PHASE-Y-PROVIDER-ADMIN.md): env wins for an
// id env defines — a DB row for that id is shadowed and never listed
// twice. A DB-only id comes from its DB row, in DB priority order.
function mergeProviders(envProviders, dbProviders) {
  // Admin precedence (2026-12-14): a DB row the admin saved comes first
  // and shadows the env object for the same id. loadDbProviders() already
  // drops source='env' mirror rows, so a db row here means "admin chose
  // this". Env stays the fallback for ids the admin never touched.
  const seen = new Set();
  const merged = [];
  for (const p of dbProviders || []) {
    if (p && p.id && !seen.has(p.id)) {
      seen.add(p.id);
      merged.push(p);
    }
  }
  for (const p of envProviders || []) {
    if (p && p.id && !seen.has(p.id)) {
      seen.add(p.id);
      merged.push(p);
    }
  }
  return merged;
}

// ─── Small helpers ───────────────────────────────────────────────────

function probeTimeoutMs(opts, env) {
  if (opts && Number.isFinite(Number(opts.probeTimeoutMs)) && Number(opts.probeTimeoutMs) > 0) {
    return Number(opts.probeTimeoutMs);
  }
  const fromEnv = Number(
    (env || process.env).PROVIDER_ADMIN_PROBE_TIMEOUT_MS || "",
  );
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return Number(DEFAULTS.PROVIDER_ADMIN_PROBE_TIMEOUT_MS);
}

// Never let a secret (or a raw upstream body that could hold one) reach
// an error string, a log line, or a response. Exact-substring redaction
// plus a length cap; the caller passes every secret that was in play.
function safeError(message, secrets) {
  let text = String(message == null ? "" : message).slice(0, MAX_SAFE_ERROR_CHARS);
  for (const secret of secrets || []) {
    const s = String(secret == null ? "" : secret);
    if (s.length >= 4) text = text.split(s).join("[redacted]");
  }
  return text || "provider probe failed";
}

function parseBaseUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch (_) {
    return null;
  }
}

function normalizeModels(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    return value.trim() ? parseCustomModelsEnv(value) : [];
  }
  if (!Array.isArray(value)) return false;
  const out = [];
  for (const m of value) {
    if (typeof m === "string") {
      if (m.trim()) out.push(m.trim());
    } else if (m && typeof m === "object" && typeof m.name === "string" && m.name.trim()) {
      out.push({ name: m.name.trim(), apiModel: String(m.apiModel || m.name).trim() });
    } else {
      return false;
    }
  }
  return out;
}

function getProviderRow(db, id) {
  return db.prepare("SELECT * FROM providers WHERE id = ?").get(id);
}

function rowToProvider(row) {
  return {
    id: row.id,
    name: row.name || row.id,
    type: String(row.type || "openai").toLowerCase(),
    baseUrl: row.base_url || "",
    socketPath: row.socket_path || "",
    models: row.models ? parseCustomModelsEnv(row.models) : [],
    priority: Number.isFinite(Number(row.priority)) ? Number(row.priority) : 99,
    enabled: row.enabled !== 0,
    source: row.source || "db",
    hasKey: Boolean(row.api_key),
  };
}

// The config a probe (or chat, via configForId) uses for a DB row: the
// decrypted DB key, falling back to the env key for env-mirrored rows.
// A socket-only provider gets the "http://localhost" placeholder baseUrl
// because the transport needs a URL to parse; the socket carries the host.
// Phase AY: an env provider's DB row carries no base URL (env is its
// SSOT), so sync/test probes must resolve it from env — the same
// resolver configForId uses — instead of probing a placeholder.
function envBaseUrlForId(id, env) {
  const source = env || process.env;
  if (custom.isCustomId(id)) {
    const cfg = custom.fromEnv(id, source);
    return cfg && cfg.baseUrl ? cfg.baseUrl : "";
  }
  const builtin = builtinConfig(id, source);
  return builtin && builtin.baseUrl ? builtin.baseUrl : "";
}

function rowToConfig(row, env) {
  const p = rowToProvider(row);
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    baseUrl: p.baseUrl || envBaseUrlForId(p.id, env) || "http://localhost",
    socketPath: p.socketPath,
    key: decryptSecret(row.api_key || "") || envKeyForId(p.id, env),
    enabled: p.enabled,
    models: p.models,
  };
}

// Mirror ONE provider's models into the models table: upsert the given
// list, prune that provider's stale non-pinned rows. Scoped on purpose:
// models-seed.seedModels() deletes stale rows for EVERY provider, so
// calling it with one provider would wipe the others' models.
function mirrorProviderModels(db, provider, models, nowMs) {
  const p = {
    id: provider.id,
    name: provider.name || provider.id,
    socketPath: provider.socketPath || "",
  };
  const upsert = db.prepare(`
    INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, name) DO UPDATE SET
      api_model = excluded.api_model,
      provider_name = excluded.provider_name,
      type = excluded.type,
      priority = excluded.priority,
      updated_at = excluded.updated_at
  `);
  const priority = Number.isFinite(Number(provider.priority))
    ? Number(provider.priority)
    : 99;
  let synced = 0;
  const names = [];
  for (const m of models || []) {
    const name = typeof m === "string" ? m : String(m.name || "").trim();
    const apiModel =
      typeof m === "string" ? m : String(m.apiModel || m.name || "").trim();
    if (!name || !apiModel) continue;
    upsert.run(
      p.id,
      name,
      apiModel,
      providerDisplayName(p.id, p),
      modelKind(m),
      priority,
      nowMs,
    );
    names.push(name);
    synced += 1;
  }
  let pruned = 0;
  if (names.length) {
    const placeholders = names.map(() => "?").join(",");
    pruned = db.prepare(
      "DELETE FROM models WHERE provider = ? AND name NOT IN (" +
        placeholders +
        ") AND COALESCE(pinned, 0) = 0",
    ).run(p.id, ...names).changes || 0;
  } else {
    pruned = db.prepare(
      "DELETE FROM models WHERE provider = ? AND COALESCE(pinned, 0) = 0",
    ).run(p.id).changes || 0;
  }
  return { synced, pruned };
}

// ─── Field validation (no live call) ─────────────────────────────────
// existing: the stored provider (rowToProvider) or null for a new id.
// Returns {ok, errors, value} with the normalized fields.

function validateProviderFields(b, existing, opts) {
  const o = opts || {};
  const errors = [];
  const rawId = String(b.id !== undefined ? b.id : (existing && existing.id) || "").trim();
  const id = rawId.toLowerCase();
  if (o.requireId && !rawId) errors.push("id is required");
  else if (rawId && !PROVIDER_ID_RE.test(rawId)) {
    errors.push("id must be 2-49 characters: letters, numbers, _ or -");
  }
  const name = String(
    b.name !== undefined ? b.name : (existing && existing.name) || id,
  ).trim() || id;
  const type = String(
    b.type !== undefined ? b.type : (existing && existing.type) || "openai",
  ).toLowerCase();
  if (!PROVIDER_TYPES.has(type)) errors.push("Unsupported provider type: " + type);
  if (id && custom.isCustomId(id) && type !== "openai") {
    errors.push("custom_N providers are OpenAI-compatible only (type must be openai)");
  }
  const baseUrl = String(
    b.baseUrl !== undefined ? b.baseUrl : (existing && existing.baseUrl) || "",
  ).trim();
  const socketPath = String(
    b.socketPath !== undefined ? b.socketPath : (existing && existing.socketPath) || "",
  ).trim();
  if (!baseUrl && !socketPath) {
    errors.push("baseUrl or socketPath is required");
  } else if (baseUrl && !parseBaseUrl(baseUrl)) {
    errors.push("baseUrl must be a valid http: or https: URL");
  }
  let models = existing ? existing.models || [] : [];
  if (b.models !== undefined) {
    // An empty string keeps the existing list (old-code rule); an
    // explicit array (even empty) replaces it.
    if (typeof b.models === "string" && !b.models.trim()) {
      /* keep existing */
    } else {
      const parsed = normalizeModels(b.models);
      if (parsed === false) errors.push("models must be a string or an array of names");
      else models = parsed;
    }
  }
  let priority = null;
  if (b.priority !== undefined && b.priority !== null && b.priority !== "") {
    const n = Number(b.priority);
    if (!Number.isInteger(n) || n < 1) errors.push("priority must be a positive integer");
    else priority = n;
  }
  let enabled = existing ? existing.enabled !== false : true;
  if (b.enabled !== undefined) enabled = b.enabled === true || b.enabled === 1;
  const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
  const clearKey = b.clearKey === true;
  return {
    ok: errors.length === 0,
    errors,
    value: { id, name, type, baseUrl, socketPath, models, priority, enabled, apiKey, clearKey },
  };
}

// ─── Factory ─────────────────────────────────────────────────────────

function createProviderAdmin(opts) {
  const o = opts || {};
  if (!o.db) throw new Error("provider-admin: no db handle");
  const db = o.db;
  const env = o.env || process.env;
  const now = typeof o.now === "function" ? o.now : () => Date.now();
  const health = o.health || createProviderHealth({ now });
  const timeoutMs = probeTimeoutMs(o, env);
  const listModelsFn = o.listModels || listModels;
  const injectedProbe = typeof o.probeModels === "function" ? o.probeModels : null;

  // Default prober: the real adapter listModels with a Promise.race
  // timeout (the adapters ignore cfg.timeout). Normalizes every shape
  // to {ok, models, error}; the raw upstream body is dropped, never
  // returned — it could hold a secret.
  async function defaultProbe(cfg) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("probe timeout after " + timeoutMs + "ms")),
        timeoutMs,
      );
    });
    try {
      const res = await Promise.race([listModelsFn(cfg), timeout]);
      const models = Array.isArray(res && res.models)
        ? res.models.map((m) => (typeof m === "string" ? m : (m && (m.id || m.name)) || "")).filter(Boolean)
        : [];
      if (res && res.ok) return { ok: true, models };
      return {
        ok: false,
        error: (res && res.error) || "provider returned no models",
        models,
      };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function probe(cfg, secrets) {
    const res = injectedProbe
      ? await injectedProbe(cfg).catch((e) => ({
          ok: false,
          error: e && e.message ? e.message : String(e),
        }))
      : await defaultProbe(cfg);
    if (res && res.ok) {
      const models = Array.isArray(res.models)
        ? res.models
            .map((m) =>
              typeof m === "string" ? m : (m && (m.id || m.name)) || "",
            )
            .filter(Boolean)
        : [];
      return { ok: true, models };
    }
    return {
      ok: false,
      error: safeError((res && res.error) || "provider probe failed", secrets),
    };
  }

  // ─── Summary (admin-only shape; never a key) ─────────────────────
  // Fields the thin gateway can honestly fill. Omitted on purpose (see
  // the Phase Y doc): requests/errors/success_pct/last_used/last_error
  // (no per-provider stat store is wired to this module), capabilities
  // and modelStates (model toggle scope, not #20).

  function providerSummary(id, row) {
    const r = row || (id ? getProviderRow(db, String(id).toLowerCase()) : null);
    if (!r) return null;
    const p = rowToProvider(r);
    const modelList = p.models.map((m) =>
      typeof m === "string"
        ? m
        : m.name === m.apiModel
          ? m.name
          : m.name + "=>" + m.apiModel,
    );
    const envDisabled = envDisabledForId(p.id, env);
    const envKey = envKeyForId(p.id, env);
    const h = health.getHealth(p.id);
    const lastOkAt = h ? h.lastOkAt : null;
    const lastFailAt = h ? h.lastFailAt : null;
    return {
      id: p.id,
      name: p.name,
      type: p.type,
      baseUrl: p.baseUrl,
      socketPath: p.socketPath,
      priority: p.priority,
      enabled: p.enabled && !envDisabled,
      envDisabled,
      models: modelList.length,
      modelList,
      source: p.source,
      // The flag the router reads: this provider is tried first. Set
      // from the panel (DB), which outranks DEFAULT_PROVIDER in env.
      isDefault: Number(r.is_default) === 1,
      hasKey: p.hasKey || Boolean(envKey),
      keySource: p.hasKey ? "db" : envKey ? "env" : "none",
      requiresKey: providerRequiresKey({
        type: p.type,
        baseUrl: p.baseUrl,
        socketPath: p.socketPath,
        requiresKey:
          r.requires_key === 1 ? true : r.requires_key === 0 ? false : undefined,
      }),
      status: h ? h.state : "unknown",
      lastProbeAt:
        lastOkAt || lastFailAt ? Math.max(lastOkAt || 0, lastFailAt || 0) : null,
      lastSuccessAt: lastOkAt,
      lastFailureAt: lastFailAt,
      healthy: health.isHealthy(p.id),
    };
  }

  function listProviders() {
    const rows = db
      .prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC")
      .all();
    const providers = rows
      .map((r) => providerSummary(r.id, r))
      .filter(Boolean);
    return { ok: true, count: providers.length, providers };
  }

  // The next free priority slot: one past the highest stored priority
  // (1 when the table is empty). A new provider with no explicit
  // priority takes this slot — the old code left 999 here and relied
  // on boot-wiring renumbering to fix it up, which Phase AR (D-24)
  // removed; leaving 999 would strand the provider at the end.
  function nextFreePriority() {
    try {
      const row = db.prepare("SELECT MAX(priority) AS m FROM providers").get();
      const m = row && Number.isFinite(Number(row.m)) ? Number(row.m) : 0;
      return m + 1;
    } catch (_) {
      return 1;
    }
  }

  // ─── Default provider (tried first) ─────────────────────────────
  // Stored in providers.is_default; exactly one row may hold 1. The DB
  // value outranks the DEFAULT_PROVIDER env value (see
  // provider/default-provider.js). An empty id clears the flag, which
  // hands control back to env and then to the priority order.
  function setDefaultProvider(body) {
    const b = body && typeof body === "object" ? body : {};
    const id = String(b.id == null ? "" : b.id).trim().toLowerCase();
    if (id && !PROVIDER_ID_RE.test(id)) {
      return { ok: false, status: 400, errors: ["id must be 2-49 characters: letters, numbers, _ or -"] };
    }
    const out = defaultProvider.setDefaultProvider({ db, id });
    if (!out.ok) return { ok: false, status: out.status || 400, error: out.error };
    return {
      ok: true,
      default: out.id,
      source: out.source,
      provider: out.id ? providerSummary(out.id) : null,
    };
  }

  // ─── Save ────────────────────────────────────────────────────────

  async function saveProvider(body) {
    const b = body && typeof body === "object" ? body : {};
    const rawId = String(b.id || "").trim();
    if (!rawId) return { ok: false, status: 400, errors: ["id is required"] };
    if (!PROVIDER_ID_RE.test(rawId)) {
      return {
        ok: false,
        status: 400,
        errors: ["id must be 2-49 characters: letters, numbers, _ or -"],
      };
    }
    const id = rawId.toLowerCase();
    if (envDefinesId(id, env)) {
      return {
        ok: false,
        status: 400,
        code: "ENV_DEFINED",
        error:
          "Provider " + id +
          " is environment-defined; edit .env and restart instead",
      };
    }
    const row = getProviderRow(db, id);
    const existing = row ? rowToProvider(row) : null;
    const v = validateProviderFields(b, existing, { requireId: true });
    if (!v.ok) return { ok: false, status: 400, errors: v.errors };
    const f = v.value;
    // A socket-only provider gets the "http://localhost" placeholder
    // baseUrl (same rule as the old code): the transport needs a URL
    // to parse; the socket carries the host.
    const normalizedBase = f.baseUrl || "http://localhost";

    let probedModels = null;
    if (f.apiKey) {
      const checked = await probe(
        {
          id,
          name: f.name,
          type: f.type,
          baseUrl: normalizedBase,
          socketPath: f.socketPath,
          key: f.apiKey,
        },
        [f.apiKey],
      );
      if (!checked.ok) {
        return {
          ok: false,
          status: 400,
          keyValid: false,
          error: "API key validation failed: " + checked.error,
        };
      }
      probedModels = checked.models;
    }

    let storedKey = row && row.api_key ? row.api_key : "";
    if (f.apiKey) {
      try {
        storedKey = encryptSecret(f.apiKey);
      } catch (_) {
        return {
          ok: false,
          status: 500,
          error: "Cannot store API key securely",
        };
      }
    } else if (f.clearKey) {
      storedKey = "";
    }

    const models =
      b.models !== undefined ? f.models : probedModels || f.models;
    const envDisabled = envDisabledForId(id, env);
    const enabled = envDisabled ? false : f.enabled;

    // Priority is a single unique slot: an explicit value displaces its
    // holder (swap). The holder moves to the slot the incoming provider
    // vacates, or to the end for a brand-new provider. Omitting the
    // priority keeps the existing slot, or the next free one.
    const requestedPriority = f.priority;
    const previousPriority =
      existing && Number.isFinite(Number(existing.priority))
        ? Number(existing.priority)
        : null;
    let priority =
      requestedPriority !== null
        ? requestedPriority
        : previousPriority !== null
          ? previousPriority
          : nextFreePriority();
    let prioritySwap = null;
    if (requestedPriority !== null) {
      const holder = db
        .prepare("SELECT id, priority FROM providers WHERE priority = ? AND id != ?")
        .get(requestedPriority, id);
      if (holder) {
        let movedTo;
        if (previousPriority !== null && previousPriority !== requestedPriority) {
          movedTo = previousPriority;
        } else {
          const maxRow = db
            .prepare("SELECT MAX(priority) AS m FROM providers WHERE id != ?")
            .get(id);
          movedTo = (maxRow && Number.isFinite(Number(maxRow.m)) ? Number(maxRow.m) : 0) + 1;
        }
        db.prepare(
          "UPDATE providers SET priority = ?, updated_at = ? WHERE id = ?",
        ).run(movedTo, now(), holder.id);
        prioritySwap = { id: holder.id, from: requestedPriority, to: movedTo };
      }
    }

    const nowMs = now();
    db.prepare(`
      INSERT INTO providers
        (id, name, type, base_url, api_key, models, socket_path, priority,
         enabled, requires_key, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'db', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        base_url = excluded.base_url,
        api_key = excluded.api_key,
        models = excluded.models,
        socket_path = excluded.socket_path,
        priority = excluded.priority,
        enabled = excluded.enabled,
        requires_key = excluded.requires_key,
        source = 'db',
        updated_at = excluded.updated_at
    `).run(
      id,
      f.name,
      f.type,
      f.baseUrl,
      storedKey,
      serializeModelList(models),
      f.socketPath,
      priority,
      enabled ? 1 : 0,
      providerRequiresKey({
        type: f.type,
        baseUrl: normalizedBase,
        socketPath: f.socketPath,
      }) ? 1 : 0,
      nowMs,
      nowMs,
    );
    mirrorProviderModels(
      db,
      { id, name: f.name, socketPath: f.socketPath, priority },
      models,
      nowMs,
    );
    // Stored priorities are never renumbered (Phase AR, D-24), so the
    // post-save renumbering step is gone: the INSERT above already
    // carries the effective priority.
    if (prioritySwap) {
      // Renumbering may have moved the holder again; report its final slot.
      const final = getProviderRow(db, prioritySwap.id);
      if (final) prioritySwap = { ...prioritySwap, to: Number(final.priority) };
    }
    return { ok: true, provider: providerSummary(id), prioritySwap };
  }

  // ─── Test ────────────────────────────────────────────────────────

  async function testProvider(body) {
    const b = body && typeof body === "object" ? body : {};
    const id = String(b.id || "").trim().toLowerCase() || null;
    const row = id ? getProviderRow(db, id) : null;
    const existing = row ? rowToProvider(row) : null;
    const type = String(
      b.type || (existing && existing.type) || "openai",
    ).toLowerCase();
    if (!PROVIDER_TYPES.has(type)) {
      return {
        ok: false,
        status: 400,
        error: "Unsupported provider type: " + type,
      };
    }
    if (id && custom.isCustomId(id) && type !== "openai") {
      return {
        ok: false,
        status: 400,
        code: "CUSTOM_PROVIDER_TYPE_REJECTED",
        error:
          "custom_N providers are OpenAI-compatible only (type must be openai)",
      };
    }
    const baseUrl = String(
      b.baseUrl !== undefined && b.baseUrl !== null && b.baseUrl !== ""
        ? b.baseUrl
        : (existing && existing.baseUrl) || "",
    ).trim();
    const socketPath = String(
      b.socketPath !== undefined && b.socketPath !== null && b.socketPath !== ""
        ? b.socketPath
        : (existing && existing.socketPath) || "",
    ).trim();
    if (!baseUrl && !socketPath) {
      return {
        ok: false,
        status: 400,
        error: "baseUrl or socketPath is required",
      };
    }
    let apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
    if (!apiKey && row) {
      apiKey = decryptSecret(row.api_key || "") || envKeyForId(id, env);
    }
    const cfg = {
      id: id || "admin_test",
      type,
      baseUrl: baseUrl || "http://localhost",
      socketPath,
      key: apiKey,
    };
    const t0 = Date.now();
    const res = await probe(cfg, apiKey ? [apiKey] : []);
    const ms = Date.now() - t0;
    if (!res.ok) {
      if (id) health.markFailure(id, res.error);
      return { ok: false, status: 502, error: res.error, ms };
    }
    if (id) health.markSuccess(id);
    const models = res.models;
    let persisted = false;
    if (b.persist === true && row && row.source === "db") {
      const nowMs = now();
      db.prepare(
        "UPDATE providers SET models = ?, updated_at = ? WHERE id = ?",
      ).run(serializeModelList(models), nowMs, id);
      mirrorProviderModels(
        db,
        { id, name: existing.name, socketPath: existing.socketPath, priority: existing.priority },
        models,
        nowMs,
      );
      persisted = true;
    }
    return { ok: true, id, count: models.length, models, persisted, ms };
  }

  // ─── Sync ────────────────────────────────────────────────────────

  async function syncProviders(body) {
    const b = body && typeof body === "object" ? body : {};
    const only = String(b.id || "").trim().toLowerCase() || null;
    if (only && !getProviderRow(db, only)) {
      return {
        ok: false,
        status: 404,
        error: "Unknown provider: " + only,
      };
    }
    const rows = only
      ? [getProviderRow(db, only)]
      : db
          .prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC")
          .all();
    const results = {};
    let changed = 0;
    for (const row of rows) {
      const id = row.id;
      const p = rowToProvider(row);
      const envDisabled = envDisabledForId(id, env);
      if (!p.enabled || envDisabled) {
        results[id] = {
          ok: false,
          skipped: true,
          reason: envDisabled ? "env-disabled" : "admin-disabled",
        };
        continue;
      }
      const cfg = rowToConfig(row, env);
      const res = await probe(cfg, cfg.key ? [cfg.key] : []);
      if (!res.ok) {
        health.markFailure(id, res.error);
        results[id] = { ok: false, error: res.error };
        continue;
      }
      health.markSuccess(id);
      const live = res.models;
      if (!live.length) {
        results[id] = { ok: false, error: "provider reported no models" };
        continue;
      }
      const before = p.models.map((m) => apiModelName(m));
      // An env-declared model is a user promise, not a cache entry: a
      // partial or transient live /models response must never delete it
      // (modules/provider-models.js). Env-mirror rows therefore hand their
      // own list in as envModels; discovery still appends every live model
      // so the catalog covers the whole upstream /models list. Admin rows
      // stay purely discovery-driven.
      const envMirror = row.source === "env" ? before : [];
      const reconciled = reconcileModels(p.models, live, {
        envModels: envMirror,
      });
      const after = reconciled.map((m) => apiModelName(m));
      const added = after.filter((n) => !before.includes(n));
      const removed = before.filter((n) => !after.includes(n));
      {
        const nowMs = now();
        if (row.source === "db") {
          // Admin row: the models column is the admin's SSOT.
          db.prepare(
            "UPDATE providers SET models = ?, updated_at = ? WHERE id = ?",
          ).run(serializeModelList(reconciled), nowMs, id);
        }
        // Every provider (env mirror included) imports its live list into
        // models.db: that table is the runtime catalog. An env row's
        // models column stays the env mirror and boot rebuilds it.
        mirrorProviderModels(
          db,
          { id, name: p.name, socketPath: p.socketPath, priority: p.priority },
          reconciled,
          nowMs,
        );
        results[id] = {
          ok: true,
          fetched: live.length,
          added,
          removed,
          total: reconciled.length,
          persisted: true,
          source: row.source,
        };
      }
      changed += added.length + removed.length;
    }
    return { ok: true, changed, results };
  }

  // ─── Delete ──────────────────────────────────────────────────────

  function deleteProvider(rawId) {
    const id = String(rawId || "").trim().toLowerCase();
    const row = getProviderRow(db, id);
    if (!row) {
      return {
        ok: false,
        status: 404,
        error:
          "Provider not managed in DB: " + id +
          " (env providers are edited in .env)",
      };
    }
    if (row.source !== "db") {
      return {
        ok: false,
        status: 400,
        error:
          "Provider " + id +
          " is environment-defined; edit .env and restart instead",
      };
    }
    if (envDefinesId(id, env)) {
      return {
        ok: false,
        status: 400,
        error:
          "Provider " + id +
          " is environment-defined; edit .env and restart instead",
      };
    }
    db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    // The provider's models go with it — a deleted provider serves
    // nothing, and a stale models row would keep routing chat to it.
    db.prepare("DELETE FROM models WHERE provider = ?").run(id);
    return { ok: true, id, wasCustom: custom.isCustomId(id) };
  }

  // ─── Validate (no live call) ─────────────────────────────────────

  function validateProvider(body) {
    const b = body && typeof body === "object" ? body : {};
    const errors = [];
    const id = String(b.id || "").trim();
    if (!id) {
      errors.push("id is required");
    } else if (!PROVIDER_ID_RE.test(id)) {
      errors.push("id must be 2-49 characters: letters, numbers, _ or -");
    }
    const type = String(b.type || "openai").toLowerCase();
    if (!PROVIDER_TYPES.has(type)) {
      errors.push("Unsupported provider type: " + type);
    }
    if (id && custom.isCustomId(id) && type !== "openai") {
      errors.push("custom_N providers are OpenAI-compatible only (type must be openai)");
    }
    const baseUrl = String(b.baseUrl || "").trim();
    const socketPath = String(b.socketPath || "").trim();
    if (!baseUrl && !socketPath) {
      errors.push("baseUrl or socketPath is required");
    } else if (baseUrl && !parseBaseUrl(baseUrl)) {
      errors.push("baseUrl must be a valid http: or https: URL");
    }
    if (b.models !== undefined) {
      const parsed = normalizeModels(b.models);
      if (parsed === false) {
        errors.push("models must be a string or an array of names");
      }
    }
    const row = id ? getProviderRow(db, id.toLowerCase()) : null;
    const hasKey =
      (typeof b.apiKey === "string" && b.apiKey.trim() !== "") ||
      Boolean(row && row.api_key) ||
      Boolean(id && envKeyForId(id, env));
    if (
      providerRequiresKey({
        type,
        baseUrl: baseUrl || "http://localhost",
        socketPath,
      }) &&
      !hasKey
    ) {
      errors.push("api key is required for this provider");
    }
    return { ok: errors.length === 0, errors };
  }

  // ─── Runtime enable / disable ────────────────────────────────────
  // providers.enabled is the durable runtime flag: boot-wiring's
  // loadDisabledState() reads enabled = 0 and keeps the provider (and its
  // model rows) out of the seed without deleting anything. saveProvider()
  // refuses env-defined ids, so an admin needs this narrow action to turn
  // a provider off without editing env. No config field is touched.
  function setProviderEnabled(body) {
    const b = body && typeof body === "object" ? body : {};
    const id = String(b.id || "").trim().toLowerCase();
    if (!id) return { ok: false, status: 400, error: "id is required" };
    if (!PROVIDER_ID_RE.test(id)) {
      return { ok: false, status: 400, error: "invalid provider id" };
    }
    const row = getProviderRow(db, id);
    if (!row) return { ok: false, status: 404, error: "Unknown provider: " + id };
    const enabled =
      b.enabled === undefined
        ? row.enabled === 0
        : b.enabled === true || b.enabled === 1;
    db.prepare(
      "UPDATE providers SET enabled = ?, updated_at = ? WHERE id = ?",
    ).run(enabled ? 1 : 0, now(), id);
    return {
      ok: true,
      id,
      enabled,
      previous: row.enabled !== 0,
      source: row.source,
    };
  }

  // ─── Runtime status (live) ───────────────────────────────────────
  // One bounded live probe per configured provider row: reachability, the
  // live model list from the adapter, and for Ollama the currently loaded
  // models (/api/ps). Never returns keys or raw upstream bodies; never
  // throws on a single provider failure — the entry carries the error.
  const runtimeTimeoutMs = (() => {
    const raw = Number(env.PROVIDER_RUNTIME_PROBE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : Math.min(timeoutMs, 4000);
  })();

  async function ollamaLoaded(cfg) {
    if (cfg.socketPath || !cfg.baseUrl) return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), runtimeTimeoutMs);
    try {
      const root = String(cfg.baseUrl).replace(/\/+$/, "").replace(/\/v1$/i, "");
      const res = await fetch(root + "/api/ps", { signal: ctrl.signal });
      if (!res.ok) return [];
      const body = await res.json();
      if (!body || !Array.isArray(body.models)) return [];
      return body.models
        .map((m) => ({
          model: m.name || m.model || "",
          size_bytes: Number(m.size) || 0,
          expires_at: m.expires_at || "",
        }))
        .filter((m) => m.model);
    } catch (_) {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async function runtimeEntry(row) {
    const p = rowToProvider(row);
    const envDisabled = envDisabledForId(p.id, env);
    const cfg = rowToConfig(row, env);
    const transport = p.socketPath
      ? "uds"
      : /^https:/i.test(cfg.baseUrl || "")
        ? "https"
        : "http";
    const entry = {
      id: p.id,
      name: p.name,
      kind: p.type,
      transport,
      enabled: p.enabled && !envDisabled,
      reachable: false,
      status: 0,
      models: [],
      loaded_models: [],
      error: null,
      ms: 0,
    };
    if (!entry.enabled) {
      entry.error = envDisabled ? "env-disabled" : "admin-disabled";
      return entry;
    }
    const t0 = now();
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: "runtime probe timeout after " + runtimeTimeoutMs + "ms" }),
        runtimeTimeoutMs,
      );
    });
    let res;
    try {
      res = await Promise.race([probe(cfg, cfg.key ? [cfg.key] : []), timeout]);
    } catch (e) {
      res = { ok: false, error: e && e.message ? e.message : String(e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
    entry.ms = Math.max(0, now() - t0);
    if (res && res.ok) {
      entry.reachable = true;
      entry.status = 200;
      entry.models = Array.isArray(res.models) ? res.models : [];
      health.markSuccess(p.id);
    } else {
      entry.status = 502;
      entry.error = (res && res.error) || "provider probe failed";
      health.markFailure(p.id, entry.error);
    }
    if (entry.reachable && p.type === "ollama") {
      entry.loaded_models = await ollamaLoaded(cfg);
    }
    return entry;
  }

  async function runtimeStatus() {
    const rows = db
      .prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC")
      .all();
    const providers = await Promise.all(rows.map((row) => runtimeEntry(row)));
    return {
      ok: true,
      count: providers.length,
      reachable: providers.filter((p) => p.reachable).length,
      checkedAt: new Date(now()).toISOString(),
      providers,
    };
  }

  return {
    listProviders,
    providerSummary,
    saveProvider,
    testProvider,
    syncProviders,
    deleteProvider,
    validateProvider,
    setDefaultProvider,
    setProviderEnabled,
    runtimeStatus,
  };
}

// ─── Boot union ──────────────────────────────────────────────────────
// A model row imported by a runtime sync must survive the next boot seed.
// The boot list is env/admin providers plus every models.db row for the
// same provider that the provider list does not name yet. seedModels then
// refreshes updated_at for the whole union instead of pruning the import.
function unionModelRows(providers, rows) {
  const list = Array.isArray(rows) ? rows : [];
  return (providers || []).map((p) => {
    const base = Array.isArray(p.models) ? p.models : [];
    const models = base.slice();
    const seen = new Set();
    for (const m of base) {
      const name = typeof m === "string" ? m : String((m && m.name) || "").trim();
      if (name) seen.add(name);
    }
    for (const r of list) {
      if (!r || r.provider !== p.id) continue;
      const name = String(r.name || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      models.push({ name, apiModel: String(r.api_model || name) });
    }
    return models.length === base.length ? p : Object.assign({}, p, { models });
  });
}

module.exports = {
  createProviderAdmin,
  buildEnvProviders,
  mergeProviders,
  unionModelRows,
  envDisabledForId,
  envKeyForId,
  envDefinesId,
  builtinEnvDefined,
  loadDbProviders,
  PROVIDER_ID_RE,
  PROVIDER_TYPES,
  PROVIDER_TRANSPORTS,
};
