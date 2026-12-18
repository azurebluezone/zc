// Unit tests for Phase Y (provider admin, gap #20).
// No server, no network: the factory is exercised directly against a
// temp SQLite DB, with injected probers. The default prober is only
// exercised through a never-resolving listModels stub (timeout test).
//
// Run: node provider/provider-admin/test-provider-admin.js
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-y-unit-"));
process.env.PROVIDER_KEY_FILE = path.join(TMP, ".provider-keys.key");

const ROOT = path.resolve(__dirname, "..", "..");
const SCHEMA = fs.readFileSync(
  path.join(ROOT, "lib", "foundation", "db-schema.sql"),
  "utf8",
);
const {
  createProviderAdmin,
  buildEnvProviders,
  mergeProviders,
  envDisabledForId,
  envDefinesId,
} = require("./provider-admin");
const { createProviderHealth } = require("../provider-health/provider-health");
const providerIndex = require("../index");

const SECRET = "sk-phase-y-secret-12345";
const OTHER_SECRET = "sk-phase-y-other-67890";

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

function freshDb() {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-y-db-")),
    "test.db",
  );
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

function seedRow(db, row) {
  db.prepare(`
    INSERT INTO providers
      (id, name, type, base_url, api_key, models, socket_path, priority,
       enabled, requires_key, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.name || row.id,
    row.type || "openai",
    row.baseUrl || "",
    row.apiKey || "",
    row.models || "",
    row.socketPath || "",
    row.priority == null ? 99 : row.priority,
    row.enabled === false ? 0 : 1,
    row.requiresKey == null ? null : row.requiresKey ? 1 : 0,
    row.source || "db",
    1700000000000,
    1700000000000,
  );
}

function makeAdmin(db, opts) {
  const o = opts || {};
  return createProviderAdmin({
    db,
    health: o.health || createProviderHealth({ now: () => 1700000000000 }),
    env: o.env || {},
    probeModels: o.probeModels,
    listModels: o.listModels,
    probeTimeoutMs: o.probeTimeoutMs,
    now: () => 1700000000000,
  });
}

function okProber(models, seen) {
  return async (cfg) => {
    if (seen) seen.push(cfg);
    return { ok: true, models: models.slice() };
  };
}

function failProber(error) {
  return async () => ({ ok: false, error });
}

async function main() {
  // ── Env list + merge (pure helpers) ──
  const envList = buildEnvProviders({
    GROQ_MODELS: "groq-a,groq-b",
    CUSTOM_PROVIDER_2_URL: "http://127.0.0.1:9/v1",
    CUSTOM_PROVIDER_2_MODELS: "c2-model",
  });
  check(
    "buildEnvProviders lists env-defined builtins then env custom_N in order",
    JSON.stringify(envList.map((p) => p.id)) ===
      JSON.stringify(["groq", "custom_2"]),
  );
  check(
    "buildEnvProviders parses env model lists",
    envList.find((p) => p.id === "groq").models.join(",") === "groq-a,groq-b" &&
      envList.find((p) => p.id === "custom_2").models.join(",") === "c2-model",
  );
  check(
    "buildEnvProviders assigns sequential priorities",
    envList.map((p) => p.priority).join(",") === "1,2",
  );
  check(
    "mergeProviders lets env win and appends DB-only ids",
    (() => {
      const merged = mergeProviders(envList, [
        { id: "groq", models: ["shadow"] },
        { id: "custom_90", models: ["db-only"] },
      ]);
      return (
        merged.length === envList.length + 1 &&
        merged.find((p) => p.id === "groq").models.join(",") === "groq-a,groq-b" &&
        merged[merged.length - 1].id === "custom_90"
      );
    })(),
  );
  check(
    "envDisabledForId: only literal false disables",
    envDisabledForId("custom_1", { CUSTOM_PROVIDER_1_ENABLED: "false" }) === true &&
      envDisabledForId("custom_1", { CUSTOM_PROVIDER_1_ENABLED: "0" }) === false &&
      envDisabledForId("opencode", { OPENCODE_ENABLED: "false" }) === true &&
      envDisabledForId("opencode", {}) === false,
  );
  check(
    "envDefinesId: builtin only when env defines it, custom only with env URL",
    envDefinesId("groq", {}) === false &&
      envDefinesId("groq", { GROQ_API_KEY: "k" }) === true &&
      envDefinesId("ollama", {}) === false &&
      envDefinesId("custom_1", { CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:9/v1" }) === true &&
      envDefinesId("custom_9", {}) === false &&
      envDefinesId("my-provider", {}) === false,
  );

  // ── validateProvider (no live call) ──
  {
    const db = freshDb();
    const admin = makeAdmin(db);
    check(
      "validate rejects a bad id",
      admin.validateProvider({ id: "x", type: "openai", baseUrl: "http://127.0.0.1:9/v1" }).errors.length > 0,
    );
    check(
      "validate rejects an unknown type",
      admin.validateProvider({ id: "custom_90", type: "weird", baseUrl: "http://127.0.0.1:9/v1" }).errors.length > 0,
    );
    check(
      "validate rejects a non-openai custom_N type",
      admin.validateProvider({ id: "custom_90", type: "gemini", baseUrl: "http://127.0.0.1:9/v1" }).errors.length > 0,
    );
    check(
      "validate rejects a non-http(s) baseUrl",
      admin.validateProvider({ id: "custom_90", type: "openai", baseUrl: "ftp://example.com" }).errors.length > 0,
    );
    check(
      "validate rejects a missing endpoint",
      admin.validateProvider({ id: "custom_90", type: "openai" }).errors.length > 0,
    );
    check(
      "validate requires a key for a remote provider",
      admin.validateProvider({ id: "custom_90", type: "openai", baseUrl: "https://example.com/v1" }).errors.includes("api key is required for this provider"),
    );
    check(
      "validate allows a keyless loopback provider",
      admin.validateProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1" }).ok === true,
    );
    check(
      "validate allows a keyless llamacpp provider",
      admin.validateProvider({ id: "my-llama", type: "llamacpp", baseUrl: "https://example.com/v1" }).ok === true,
    );
    check(
      "validate rejects a bad models shape",
      admin.validateProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1", models: [42] }).errors.length > 0,
    );
    check(
      "validate accepts a socket-only provider",
      admin.validateProvider({ id: "custom_90", type: "openai", socketPath: "/tmp/x.sock" }).ok === true,
    );
    db.close();
  }

  // ── save: validation + env refusal ──
  {
    const db = freshDb();
    const admin = makeAdmin(db, { probeModels: okProber(["m1"]) });
    const badId = await admin.saveProvider({ id: "x", type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("save rejects a bad id with 400", badId.status === 400 && Array.isArray(badId.errors));
    const noId = await admin.saveProvider({ type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("save requires an id", noId.status === 400);
    const builtin = await makeAdmin(db, {
      env: { GROQ_API_KEY: "k" },
      probeModels: okProber(["m1"]),
    }).saveProvider({ id: "groq", type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("save refuses an env-defined builtin id", builtin.status === 400 && builtin.code === "ENV_DEFINED");
    const freeBuiltin = await admin.saveProvider({ id: "ollama", type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("save allows an env-free builtin id for admin management", freeBuiltin.ok === true);
    const envCustom = makeAdmin(db, {
      env: { CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:9/v1" },
      probeModels: okProber(["m1"]),
    });
    const custom1 = await envCustom.saveProvider({ id: "custom_1", type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("save refuses an env-defined custom_N id", custom1.status === 400 && custom1.code === "ENV_DEFINED");
    db.close();
  }

  // ── save: live key validation + encryption + mirror ──
  {
    const db = freshDb();
    const seen = [];
    const admin = makeAdmin(db, { probeModels: okProber(["alpha", "beta"], seen) });
    const failed = await makeAdmin(db, { probeModels: failProber("401 unauthorized") })
      .saveProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET });
    check("save with a failing live key check is 400", failed.status === 400 && failed.keyValid === false);
    check("failed save writes no provider row", getRow(db, "custom_90") === undefined);
    const saved = await admin.saveProvider({
      id: "custom_90",
      name: "Y Stub",
      type: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: SECRET,
    });
    check("save with a live-validated key succeeds", saved.ok === true && saved.provider.id === "custom_90");
    check("save uses probed models when none are given", saved.provider.modelList.join(",") === "alpha,beta");
    check("save probes with the given key", seen.length === 1 && seen[0].key === SECRET);
    const row = getRow(db, "custom_90");
    check("stored key is encrypted, not plaintext", row && String(row.api_key).startsWith("enc:v1:") && !String(row.api_key).includes(SECRET));
    check("saved row is source db", row && row.source === "db");
    check("summary reports hasKey db without the key", saved.provider.hasKey === true && saved.provider.keySource === "db" && !JSON.stringify(saved).includes(SECRET));
    check("summary has no apiKey field", !("apiKey" in saved.provider) && !("key" in saved.provider));
    const modelRows = db.prepare("SELECT name FROM models WHERE provider = 'custom_90' ORDER BY name").all().map((r) => r.name);
    check("save mirrors models into the models table", JSON.stringify(modelRows) === JSON.stringify(["alpha", "beta"]));
    // Key preserved when no new key is given.
    const kept = await admin.saveProvider({ id: "custom_90", name: "Y Stub 2", baseUrl: "http://127.0.0.1:9/v1" });
    check("save without a key keeps the stored key", kept.ok === true && getRow(db, "custom_90").api_key === row.api_key);
    // clearKey clears it.
    const cleared = await admin.saveProvider({ id: "custom_90", baseUrl: "http://127.0.0.1:9/v1", clearKey: true });
    check("clearKey clears the stored key", cleared.ok === true && getRow(db, "custom_90").api_key === "");
    check("summary reports no key after clearKey", cleared.provider.hasKey === false && cleared.provider.keySource === "none");
    db.close();
  }

  // ── save: the key never leaks into an error ──
  {
    const db = freshDb();
    const admin = makeAdmin(db, {
      probeModels: failProber("upstream says key " + SECRET + " is bad"),
    });
    const out = await admin.saveProvider({
      id: "custom_91",
      type: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: SECRET,
    });
    check("save error never contains the key", out.status === 400 && !JSON.stringify(out).includes(SECRET));
    db.close();
  }

  // ── save: priority swap + renumber ──
  {
    const db = freshDb();
    seedRow(db, { id: "custom_a", baseUrl: "http://127.0.0.1:9/v1", models: "a-model", priority: 1 });
    seedRow(db, { id: "custom_b", baseUrl: "http://127.0.0.1:9/v1", models: "b-model", priority: 2 });
    const admin = makeAdmin(db, { probeModels: okProber([]) });
    const first = await admin.saveProvider({ id: "custom_c", type: "openai", baseUrl: "http://127.0.0.1:9/v1", models: "c-model", priority: 1 });
    check("new provider at priority 1 takes the slot", first.ok === true && first.provider.priority === 1);
    check("priority swap reports the displaced holder", first.prioritySwap && first.prioritySwap.id === "custom_a" && first.prioritySwap.from === 1 && first.prioritySwap.to === 3);
    check("priorities stay gap-free after the swap", priorities(db).join(",") === "1,2,3");
    const second = await admin.saveProvider({ id: "custom_b", type: "openai", baseUrl: "http://127.0.0.1:9/v1", models: "b-model", priority: 1 });
    check("editing to an occupied slot swaps the two", second.ok === true && second.provider.priority === 1 && second.prioritySwap && second.prioritySwap.id === "custom_c" && second.prioritySwap.to === 2);
    check("priorities stay gap-free after the edit swap", priorities(db).join(",") === "1,2,3");
    db.close();
  }

  // ── save: env-disabled stays off ──
  {
    const db = freshDb();
    const admin = makeAdmin(db, {
      env: { CUSTOM_PROVIDER_5_ENABLED: "false" },
      probeModels: okProber(["m5"]),
    });
    const out = await admin.saveProvider({ id: "custom_5", type: "openai", baseUrl: "http://127.0.0.1:9/v1", models: "m5", enabled: true });
    check("env-disabled provider stays off on save", out.ok === true && out.provider.enabled === false && out.provider.envDisabled === true);
    db.close();
  }

  // ── test: probe, persist rule, health ledger, saved-key fallback ──
  {
    const db = freshDb();
    const seen = [];
    const sharedHealth = createProviderHealth({ now: () => 1700000000000 });
    const admin = makeAdmin(db, { probeModels: okProber(["t1", "t2"], seen), health: sharedHealth });
    const fresh = await admin.testProvider({ type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: OTHER_SECRET });
    check("test without a row lists models and does not persist", fresh.ok === true && fresh.count === 2 && fresh.persisted === false && JSON.stringify(fresh.models) === JSON.stringify(["t1", "t2"]));
    check("test returns ms", Number.isFinite(fresh.ms) && fresh.ms >= 0);
    const failed = await makeAdmin(db, { probeModels: failProber("connection refused") })
      .testProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    check("test failure is 502", failed.status === 502 && failed.ok === false);    // Save a keyed provider, then test with no key: the saved key is used.
    await admin.saveProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET, models: "old-model" });
    seen.length = 0;
    const withSavedKey = await admin.testProvider({ id: "custom_90", persist: true });
    check("test falls back to the saved key", withSavedKey.ok === true && seen.length === 1 && seen[0].key === SECRET);
    check("test with persist updates the stored model list", withSavedKey.persisted === true && getRow(db, "custom_90").models === "t1,t2");
    const mirrored = db.prepare("SELECT name FROM models WHERE provider = 'custom_90' ORDER BY name").all().map((r) => r.name);
    check("test persist mirrors models", JSON.stringify(mirrored) === JSON.stringify(["t1", "t2"]));
    const summary = admin.providerSummary("custom_90");
    check("health ledger records the successful probe", summary.status === "up" && summary.healthy === true && summary.lastSuccessAt === 1700000000000);
    const failedAgain = await makeAdmin(db, {
      probeModels: failProber("boom"),
      health: sharedHealth,
    }).testProvider({ id: "custom_90" });
    check("failed probe marks the provider down", failedAgain.status === 502 && admin.providerSummary("custom_90").status === "down");
    db.close();
  }

  // ── sync: one + all, skip disabled, prune ──
  {
    const db = freshDb();
    seedRow(db, { id: "custom_10", baseUrl: "http://127.0.0.1:9/v1", models: "alpha,beta", priority: 1 });
    seedRow(db, { id: "custom_11", baseUrl: "http://127.0.0.1:9/v1", models: "gamma", priority: 2, enabled: false });
    seedRow(db, { id: "groq", baseUrl: "https://api.groq.com/openai/v1", models: "env-model", priority: 3, source: "env" });
    db.prepare("INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at) VALUES ('custom_10', 'alpha', 'alpha', 'x', 'chat', 1, 1), ('custom_10', 'beta', 'beta', 'x', 'chat', 1, 1)").run();
    const byId = {
      custom_10: ["alpha", "delta"],
      groq: ["env-model", "env-new"],
    };
    const admin = makeAdmin(db, {
      probeModels: async (cfg) => ({ ok: true, models: byId[cfg.id] || [] }),
    });
    const unknown = await admin.syncProviders({ id: "custom_99" });
    check("sync of an unknown provider is 404", unknown.status === 404);
    const one = await admin.syncProviders({ id: "custom_10" });
    check("sync one reports added and removed", one.ok === true && JSON.stringify(one.results.custom_10.added) === JSON.stringify(["delta"]) && JSON.stringify(one.results.custom_10.removed) === JSON.stringify(["beta"]));
    check("sync prunes the stale model row", db.prepare("SELECT name FROM models WHERE provider = 'custom_10' AND name = 'beta'").get() === undefined);
    check("sync keeps the live model rows", db.prepare("SELECT COUNT(*) c FROM models WHERE provider = 'custom_10'").get().c === 2);
    const all = await admin.syncProviders({});
    check("sync all skips the disabled provider", all.ok === true && all.results.custom_11 && all.results.custom_11.skipped === true);
    check("sync all does not touch env providers", all.results.groq === undefined);
    const envOne = await admin.syncProviders({ id: "groq" });
    check("sync of an env provider probes but does not persist", envOne.ok === true && envOne.results.groq.persisted === false && getRow(db, "groq").models === "env-model");
    db.close();
  }

  // ── delete: refusals + removal ──
  {
    const db = freshDb();
    seedRow(db, { id: "custom_90", baseUrl: "http://127.0.0.1:9/v1", models: "gone-model", priority: 1 });
    seedRow(db, { id: "groq", baseUrl: "https://api.groq.com/openai/v1", models: "env-model", priority: 2, source: "env" });
    seedRow(db, { id: "ollama", baseUrl: "http://localhost:11434/v1", models: "local", priority: 3, source: "db" });
    db.prepare("INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at) VALUES ('custom_90', 'gone-model', 'gone-model', 'x', 'chat', 1, 1)").run();
    const admin = makeAdmin(db);
    check("delete of a missing provider is 404", admin.deleteProvider("custom_99").status === 404);
    check("delete of an env provider is 400", admin.deleteProvider("groq").status === 400);
    const builtinRow = admin.deleteProvider("ollama");
    check(
      "delete of an env-free builtin DB row is allowed",
      builtinRow.ok === true && builtinRow.wasCustom === false && getRow(db, "ollama") === undefined,
    );
    const out = admin.deleteProvider("custom_90");
    check("delete succeeds and reports a custom id", out.ok === true && out.wasCustom === true);
    check("delete removes the provider row", getRow(db, "custom_90") === undefined);
    check("delete removes the provider models with it", db.prepare("SELECT COUNT(*) c FROM models WHERE provider = 'custom_90'").get().c === 0);
    db.close();
  }

  // ── listProviders: merged view, no key anywhere ──
  {
    const db = freshDb();
    seedRow(db, { id: "groq", baseUrl: "https://api.groq.com/openai/v1", models: "env-a,env-b", priority: 1, source: "env" });
    seedRow(db, { id: "custom_90", baseUrl: "http://127.0.0.1:9/v1", models: "db-model", priority: 2, apiKey: "enc:v1:fake" });
    const admin = makeAdmin(db, { env: { GROQ_API_KEY: "env-key-here" } });
    const list = admin.listProviders();
    check("list returns both rows in priority order", list.ok === true && list.count === 2 && list.providers[0].id === "groq" && list.providers[1].id === "custom_90");
    check("list reports an env key source without the key", list.providers[0].hasKey === true && list.providers[0].keySource === "env" && !JSON.stringify(list).includes("env-key-here"));
    check("list reports a db key source without the key", list.providers[1].hasKey === true && list.providers[1].keySource === "db");
    check("list summary has no key field", !JSON.stringify(list).includes("apiKey") && !JSON.stringify(list).includes("enc:v1:"));
    db.close();
  }

  // ── configForId DB fallback + env-wins ──
  {
    const db = freshDb();
    providerIndex.setDatabase(db);
    const admin = makeAdmin(db, { probeModels: okProber(["fb-model"]) });
    await admin.saveProvider({ id: "custom_90", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET, models: "fb-model" });
    const resolved = providerIndex.configForId("custom_90");
    check("configForId resolves a DB-saved provider without a restart", resolved.baseUrl === "http://127.0.0.1:9/v1" && resolved.key === SECRET);
    seedRow(db, { id: "custom_1", baseUrl: "http://127.0.0.1:7777/v1", models: "db-one", priority: 5 });
    process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:9/v1";
    try {
      const envFirst = providerIndex.configForId("custom_1");
      check("configForId prefers env over a DB row for the same id", envFirst.baseUrl === "http://127.0.0.1:9/v1");
    } finally {
      delete process.env.CUSTOM_PROVIDER_1_URL;
    }
    check("configForId still returns an empty config for unknown ids", providerIndex.configForId("no-such-provider").baseUrl === "");
    db.close();
  }

  // ── default prober timeout (adapters ignore cfg.timeout) ──
  {
    const db = freshDb();
    const admin = makeAdmin(db, {
      listModels: () => new Promise(() => {}),
      probeTimeoutMs: 50,
    });
    const t0 = Date.now();
    const out = await admin.testProvider({ type: "openai", baseUrl: "http://127.0.0.1:9/v1" });
    const ms = Date.now() - t0;
    check("a hanging probe fails fast with a timeout error", out.status === 502 && String(out.error).includes("probe timeout"));
    check("the timeout fires well before the adapter 20s deadline", ms < 5000);
    db.close();
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PROVIDER_ADMIN_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PROVIDER_ADMIN_OK");
  }
}

function getRow(db, id) {
  return db.prepare("SELECT * FROM providers WHERE id = ?").get(id);
}

function priorities(db) {
  return db
    .prepare("SELECT priority FROM providers ORDER BY priority ASC")
    .all()
    .map((r) => r.priority);
}

main().catch((e) => {
  console.error("TEST_PROVIDER_ADMIN_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
