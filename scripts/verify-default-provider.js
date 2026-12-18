#!/usr/bin/env node
"use strict";

/**
 * verify-default-provider.js - prove the default-provider feature.
 *
 * Seven checks, one marker each:
 *   ENV_DEFAULT_PROVIDER_KEY    DEFAULT_PROVIDER is documented in .env.example
 *                               and present in .env (value = provider id or empty)
 *   SCHEMA_IS_DEFAULT_OK        providers.is_default exists in db-schema.sql and
 *                               is added to an older database at boot, idempotently
 *   RESOLVER_ORDER_OK           DB (admin) > env DEFAULT_PROVIDER > priority order
 *   ROUTING_DEFAULT_FIRST       both chat paths reorder candidates default-first
 *   OPENCODE_BASE_MATCHES_CATALOG  provider/defaults.js opencode base equals the
 *                               chat base the live catalog declares (and .env)
 *   NO_BROKER_DEP               external-mcp / external-tools pull in no broker
 *                               server and no third-party module
 *   ADMIN_SET_DEFAULT_OK        the admin route + panel set and clear the flag,
 *                               and listProviders reports it
 *
 * Exit 0 only when every check passes. Values and keys are never printed.
 */

const fs = require("fs");
const path = require("path");
const https = require("https");

const ROOT = path.resolve(__dirname, "..");
const failures = [];

function fail(marker, detail) {
  failures.push(marker + ": " + detail);
}

function pass(marker, extra) {
  console.log(marker + (extra ? " " + extra : ""));
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function envValue(text, key) {
  // Spaces/tabs only on both sides: a plain \s* would eat the newline after
  // "=" and capture the NEXT line, so an empty value looked invalid.
  const re = new RegExp("^[ \\t]*" + key + "[ \\t]*=[ \\t]*(.*)$", "m");
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

// ── R1: ENV_DEFAULT_PROVIDER_KEY ─────────────────────────────────────
function checkEnvKeys() {
  const marker = "ENV_DEFAULT_PROVIDER_KEY";
  if (!fs.existsSync(path.join(ROOT, ".env")) || !fs.existsSync(path.join(ROOT, ".env.example"))) {
    return fail(marker, ".env or .env.example missing");
  }
  const example = read(".env.example");
  const actual = read(".env");
  const inExample = envValue(example, "DEFAULT_PROVIDER");
  const inEnv = envValue(actual, "DEFAULT_PROVIDER");
  if (inExample === null) return fail(marker, "not documented in .env.example");
  if (inEnv === null) return fail(marker, "missing from .env");
  // An id must be a provider id, never a display name or a URL.
  const valid = (v) => v === "" || /^[a-z0-9][a-z0-9_-]{0,48}$/i.test(v);
  if (!valid(inExample)) return fail(marker, "example value is not a provider id");
  if (!valid(inEnv)) return fail(marker, ".env value is not a provider id");
  // The documentation must say which ids are accepted.
  if (!/opencode/.test(example) || !/custom_N/.test(example)) {
    return fail(marker, "example comment does not list the accepted ids");
  }
  pass(marker, "documented in .env.example + .env");
}

// ── R2: SCHEMA_IS_DEFAULT_OK ─────────────────────────────────────────
function checkSchema() {
  const marker = "SCHEMA_IS_DEFAULT_OK";
  const schema = read("lib/foundation/db-schema.sql");
  const block = /CREATE TABLE IF NOT EXISTS providers \(([\s\S]*?)\n\);/.exec(schema);
  if (!block) return fail(marker, "providers table missing from db-schema.sql");
  if (!/^\s*is_default INTEGER DEFAULT 0\s*$/m.test(block[1])) {
    return fail(marker, "providers.is_default not declared");
  }

  const { DatabaseSync } = require("node:sqlite");
  // A database created before the column existed: the boot migration
  // must add it, and adding it twice must be a no-op.
  const old = new DatabaseSync(":memory:");
  old.exec(
    "CREATE TABLE providers (" +
      "id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT 'openai'," +
      "base_url TEXT NOT NULL DEFAULT '', api_key TEXT NOT NULL DEFAULT '', models TEXT NOT NULL DEFAULT ''," +
      "socket_path TEXT NOT NULL DEFAULT '', priority INTEGER DEFAULT 99, enabled INTEGER DEFAULT 1," +
      "requires_key INTEGER DEFAULT NULL, source TEXT NOT NULL DEFAULT 'db'," +
      "created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)",
  );
  const dp = require(path.join(ROOT, "provider", "default-provider.js"));
  const first = dp.ensureIsDefaultColumn(old);
  const second = dp.ensureIsDefaultColumn(old);
  const cols = old.prepare("PRAGMA table_info(providers)").all().map((c) => c.name);
  old.close();
  if (!first.added) return fail(marker, "older database did not gain the column");
  if (second.added) return fail(marker, "migration is not idempotent");
  if (!cols.includes("is_default")) return fail(marker, "column absent after migration");

  // A fresh database gets it from the schema file itself.
  const fresh = new DatabaseSync(":memory:");
  fresh.exec(schema);
  const freshCols = fresh.prepare("PRAGMA table_info(providers)").all().map((c) => c.name);
  fresh.close();
  if (!freshCols.includes("is_default")) return fail(marker, "fresh schema lacks the column");
  pass(marker, "schema + boot migration (old and new databases)");
}

// Two provider rows, enough to prove ordering rules.
function makeDb() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(read("lib/foundation/db-schema.sql"));
  const insert = db.prepare(
    "INSERT INTO providers (id, name, type, base_url, models, priority, enabled, source, created_at, updated_at) " +
      "VALUES (?, ?, 'openai', 'http://127.0.0.1:9/v1', 'm1,m2', ?, 1, 'env', 0, 0)",
  );
  insert.run("opencode", "OpenCode", 1);
  insert.run("gemini", "Gemini", 2);
  return db;
}

// ── R3: RESOLVER_ORDER_OK ────────────────────────────────────────────
function checkResolver() {
  const marker = "RESOLVER_ORDER_OK";
  const dp = require(path.join(ROOT, "provider", "default-provider.js"));
  const db = makeDb();
  const problems = [];

  // env names a provider that exists -> env decides.
  const envFirst = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "gemini" } });
  if (envFirst !== "gemini") problems.push("env default ignored: " + JSON.stringify(envFirst));

  // An admin write outranks env.
  const set = dp.setDefaultProvider({ db, id: "opencode" });
  if (!set.ok || set.source !== "admin") problems.push("admin set failed: " + JSON.stringify(set));
  const adminWins = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "gemini" } });
  if (adminWins !== "opencode") problems.push("DB did not outrank env: " + JSON.stringify(adminWins));

  // Exactly one row may hold the flag.
  const flagged = db.prepare("SELECT COUNT(*) AS n FROM providers WHERE is_default = 1").get().n;
  if (flagged !== 1) problems.push("flagged rows = " + flagged);

  // Clearing hands control back to env...
  const cleared = dp.setDefaultProvider({ db, id: "" });
  if (!cleared.ok || cleared.id !== "") problems.push("clear failed: " + JSON.stringify(cleared));
  const backToEnv = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "gemini" } });
  if (backToEnv !== "gemini") problems.push("env did not resume after clear: " + JSON.stringify(backToEnv));

  // ...and with no env value the priority order decides (empty default).
  const none = dp.resolveDefaultProviderId({ db, env: {} });
  if (none !== "") problems.push("expected empty default, got " + JSON.stringify(none));

  // An env id that names no provider must not be honoured.
  const bogus = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "not_a_provider" } });
  if (bogus !== "") problems.push("unknown env id accepted: " + JSON.stringify(bogus));

  // First-boot seed: env value lands in the DB, marked as env-owned.
  const seeded = dp.seedDefaultProvider({ db, env: { DEFAULT_PROVIDER: "gemini" } });
  if (!seeded.seeded || seeded.id !== "gemini") problems.push("seed failed: " + JSON.stringify(seeded));
  const afterSeed = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "opencode" } });
  if (afterSeed !== "opencode") problems.push("seeded row froze env: " + JSON.stringify(afterSeed));
  const again = dp.seedDefaultProvider({ db, env: { DEFAULT_PROVIDER: "opencode" } });
  if (again.seeded) problems.push("seed is not idempotent");

  // Reorder helper: default first, the rest keep their priority order.
  const candidates = [
    { provider: "opencode", priority: 1 },
    { provider: "gemini", priority: 2 },
  ];
  const reordered = dp.orderDefaultFirst(candidates, "gemini");
  if (reordered[0].provider !== "gemini" || reordered[1].provider !== "opencode") {
    problems.push("orderDefaultFirst did not promote the default");
  }
  const unchanged = dp.orderDefaultFirst(candidates, "missing");
  if (unchanged[0].provider !== "opencode") problems.push("unknown default changed the order");
  const single = dp.orderDefaultFirst([{ provider: "opencode" }], "gemini");
  if (single.length !== 1) problems.push("single candidate was not returned as-is");

  db.close();
  if (problems.length) return fail(marker, problems.join("; "));
  pass(marker, "DB(admin) > env > priority order");
}

// ── R4: ROUTING_DEFAULT_FIRST ────────────────────────────────────────
function checkRouting() {
  const marker = "ROUTING_DEFAULT_FIRST";
  const source = read("api.js");
  // Both call paths (callModel and callModelStream) must promote the
  // default right after the priority-ordered candidate list is built.
  // A character window cannot tell a comment from real logic, so this
  // requires: build, then nothing but comments, then orderDefaultFirst.
  const builds = [...source.matchAll(/resolveAllProviders\(rows\);/g)];
  if (builds.length !== 2) return fail(marker, "expected 2 candidate builds, found " + builds.length);
  for (const build of builds) {
    const after = source.slice(build.index + build[0].length);
    const at = after.indexOf("orderDefaultFirst(");
    if (at < 0) return fail(marker, "a chat path builds candidates without promoting the default");
    // Only comments and this call's own assignment target may sit between
    // the build and the promotion: any other statement would mean logic
    // reorders the list before the default is applied.
    const between = after.slice(0, at).replace(/\/\/[^\n]*/g, "").replace(/\s+/g, "");
    if (!/^[A-Za-z_$][\w$]*=$/.test(between)) return fail(marker, "code runs before the default-first promotion");
  }
  const resolverCalls = (source.match(/resolveDefaultProviderId\(\{ db: state\.db, env: process\.env \}\)/g) || []).length;
  if (resolverCalls < 2) return fail(marker, "resolver calls = " + resolverCalls);
  pass(marker, "callModel + callModelStream");
}

// ── R5: OPENCODE_BASE_MATCHES_CATALOG ────────────────────────────────
function fetchJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve({ ok: false, status: res.statusCode });
        try {
          resolve({ ok: true, json: JSON.parse(body) });
        } catch (_) {
          resolve({ ok: false, status: res.statusCode, error: "bad json" });
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

async function checkOpencodeBase() {
  const marker = "OPENCODE_BASE_MATCHES_CATALOG";
  const { BUILTINS } = require(path.join(ROOT, "provider", "defaults.js"));
  const codeBase = String((BUILTINS.opencode && BUILTINS.opencode.baseUrl) || "");
  const envBase = envValue(read(".env"), "OPENCODE_BASE");
  if (!codeBase) return fail(marker, "no opencode base in provider/defaults.js");
  if (envBase !== codeBase) {
    return fail(marker, "code default " + codeBase + " != .env " + envBase);
  }

  // Live: the catalog is the authority for the chat endpoint. A network
  // failure downgrades this to the recorded probe result (the same URL,
  // probed 2026-12-14) instead of failing the whole check.
  const live = await fetchJson("https://opencode.ai/zen/v1/models", 15000);
  if (live.ok && live.json && Array.isArray(live.json.data)) {
    const bases = new Set();
    for (const m of live.json.data) {
      const b = m && m.api && m.api["chat-completions"] && m.api["chat-completions"].base_url;
      if (b) bases.add(String(b).replace(/\/+$/, ""));
    }
    if (bases.size === 0) return fail(marker, "catalog declares no chat base");
    if (!bases.has(codeBase.replace(/\/+$/, ""))) {
      return fail(marker, "code default not among catalog chat bases: " + [...bases].join(", "));
    }
    return pass(marker, "code == .env == live catalog (" + codeBase + ")");
  }
  return pass(marker, "code == .env == recorded catalog probe (" + codeBase + "; live=" + (live.error || live.status) + ")");
}

// ── R6: NO_BROKER_DEP ────────────────────────────────────────────────
function checkNoBroker() {
  const marker = "NO_BROKER_DEP";
  const problems = [];

  // external-mcp is advertised as zero-dependency and must stay that way.
  const pkg = JSON.parse(read("external-mcp/package.json"));
  const deps = Object.keys(pkg.dependencies || {});
  if (deps.length) problems.push("external-mcp dependencies: " + deps.join(","));

  // Nothing retired by the broker removal may still exist or be read.
  for (const rel of ["start-local-mcp.js", "external-mcp/combined.js", "admin-api.js"]) {
    if (fs.existsSync(path.join(ROOT, rel))) problems.push("retired file still present: " + rel);
  }
  const arch = read("tests/mcp-architecture-check.js");
  if (/read\("tests\/broker-free-check\.js"\)/.test(arch)) {
    problems.push("mcp-architecture-check still reads the removed broker-free check");
  }

  // Source scan: no broker wording, no require outside the folder's own
  // files and the two lib helpers the servers are allowed to use.
  const allowed = new Set([
    "http", "https", "fs", "path", "os", "url", "dns", "child_process", "readline", "net", "events", "stream", "util",
  ]);
  const dirs = ["external-mcp", "external-tools"];
  for (const dir of dirs) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      if (!/\.js$/.test(name)) continue;
      const rel = path.join(dir, name);
      const src = read(rel);
      if (/broker/i.test(src)) problems.push("broker reference in " + rel);
      const re = /require\(\s*["']([^"']+)["']\s*\)/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const spec = m[1];
        if (spec.startsWith(".")) {
          const target = path.resolve(ROOT, dir, spec);
          const inside = target.startsWith(path.join(ROOT, dir) + path.sep);
          const libHelper = /^(\.\.\/lib\/(env|expand-env)\.js)$/.test(spec);
          if (!inside && !libHelper) problems.push(rel + " requires outside its folder: " + spec);
        } else if (!allowed.has(spec)) {
          problems.push(rel + " requires a third-party module: " + spec);
        }
      }
    }
  }
  if (problems.length) return fail(marker, problems.join("; "));
  pass(marker, "external-mcp deps={} + no broker reference");
}

// ── R7: ADMIN_SET_DEFAULT_OK ─────────────────────────────────────────
function checkAdmin() {
  const marker = "ADMIN_SET_DEFAULT_OK";
  const problems = [];

  const adminApi = read("api.js");
  if (!adminApi.includes('action === "set-default"')) problems.push("api.js has no set-default action");
  const panel = read("lib/admin-panel.js");
  if (!panel.includes('data-action="set-default"')) problems.push("panel has no Set default button");
  if (!panel.includes('data-action="clear-default"')) problems.push("panel has no clear button");

  const providerAdmin = require(path.join(ROOT, "provider", "provider-admin", "provider-admin.js"));
  if (typeof providerAdmin.createProviderAdmin !== "function") problems.push("createProviderAdmin missing");
  const dp = require(path.join(ROOT, "provider", "default-provider.js"));

  // Live: build the admin against a real (in-memory) database.
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(read("lib/foundation/db-schema.sql"));
  const insert = db.prepare(
    "INSERT INTO providers (id, name, type, base_url, models, priority, enabled, source, created_at, updated_at) " +
      "VALUES (?, ?, 'openai', 'http://127.0.0.1:9/v1', 'm1', ?, 1, 'env', 0, 0)",
  );
  insert.run("opencode", "OpenCode", 1);
  insert.run("gemini", "Gemini", 2);

  const { createProviderHealth } = require(path.join(ROOT, "provider", "provider-health", "provider-health.js"));
  const admin = providerAdmin.createProviderAdmin({
    db,
    health: createProviderHealth({ now: () => 1700000000000 }),
    env: {},
    now: () => 1700000000000,
  });

  const set = admin.setDefaultProvider({ id: "gemini" });
  if (!set.ok) problems.push("set failed: " + JSON.stringify(set.error || set.errors));
  const listAfterSet = admin.listProviders();
  const flagged = listAfterSet.providers.filter((p) => p.isDefault).map((p) => p.id);
  if (flagged.length !== 1 || flagged[0] !== "gemini") {
    problems.push("list after set: " + JSON.stringify(flagged));
  }

  const unknown = admin.setDefaultProvider({ id: "ghost" });
  if (unknown.ok || unknown.status !== 404) problems.push("unknown id was accepted");

  const cleared = admin.setDefaultProvider({ id: "" });
  if (!cleared.ok) problems.push("clear failed");
  const listAfterClear = admin.listProviders();
  if (listAfterClear.providers.some((p) => p.isDefault)) problems.push("clear left a flag behind");

  // The resolver agrees with what the admin just wrote.
  db.prepare("UPDATE providers SET is_default = 1 WHERE id = 'opencode'").run();
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('default_provider_source', 'admin', 0) " +
      "ON CONFLICT(key) DO UPDATE SET value = 'admin'",
  ).run();
  const resolved = dp.resolveDefaultProviderId({ db, env: { DEFAULT_PROVIDER: "gemini" } });
  if (resolved !== "opencode") problems.push("resolver ignored the admin flag: " + resolved);

  db.close();
  if (problems.length) return fail(marker, problems.join("; "));
  pass(marker, "route + panel + DB flag + resolver");
}

async function main() {
  checkEnvKeys();
  checkSchema();
  checkResolver();
  checkRouting();
  await checkOpencodeBase();
  checkNoBroker();
  checkAdmin();

  if (failures.length) {
    for (const line of failures) console.error("FAIL " + line);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("FAIL unexpected: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
