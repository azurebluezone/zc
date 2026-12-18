#!/usr/bin/env node
"use strict";

// catalog-sync-check.js — proves the live/admin-first provider catalog:
// 1) HTML pages answer on extensionless routes (/admin, /client, /chat).
// 2) The gateway runs (health 200) whether or not providers are keyed.
// 3) POST /api/admin/providers action=sync imports each keyed provider's
//    full v1 model list into models.db, and those rows survive a boot seed.
// 4) Admin precedence: a DB provider row (source='db') outranks env.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readEnvFile } = require("../lib/env.js");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH = path.join(ROOT, "data", "models.db");
const ENV = Object.assign({}, readEnvFile(path.join(ROOT, ".env")), process.env);
const BASE = "http://127.0.0.1:" + Number(ENV.PORT || 9999);

let failed = 0;
function fail(name, detail) { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }
function clip(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 200); }

async function http(pathname, options, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(BASE + pathname, Object.assign({ headers: headers, signal: AbortSignal.timeout(120000) }, options || {}));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) {}
  return { status: res.status, type: res.headers.get("content-type") || "", body: body, text: text };
}

async function login() {
  const out = await http("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: ENV.ADMIN_EMAIL, password: ENV.ADMIN_PASSWORD }),
  });
  if (out.status !== 200 || !out.body || !out.body.token) throw new Error("login status=" + out.status + " " + clip(out.text));
  return out.body.token;
}

async function checkHtml(token) {
  let bad = 0;
  for (const page of ["/admin", "/client", "/chat"]) {
    const out = await http(page, {}, token);
    if (out.status !== 200 || out.type.indexOf("text/html") === -1) {
      fail("html " + page, "status=" + out.status + " type=" + out.type);
      bad++;
    }
  }
  if (bad === 0) console.log("HTML_ROUTES_OK /admin /client /chat / served as text/html at extensionless URLs");
  return bad === 0;
}

function liveModels() {
  const jobs = [
    { id: "groq", base: ENV.GROQ_BASE || "https://api.groq.com/openai/v1", key: ENV.GROQ_API_KEY, gemini: false },
    { id: "gemini", base: ENV.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta", key: ENV.GEMINI_API_KEY, gemini: true },
    { id: "custom_1", base: ENV.CUSTOM_PROVIDER_1_URL || "", key: ENV.CUSTOM_PROVIDER_1_KEY, gemini: false },
  ].filter(function (j) { return j.base && j.key; });
  return Promise.all(jobs.map(async function (j) {
    const url = j.gemini ? j.base + "/models?key=" + encodeURIComponent(j.key) : j.base + "/models";
    const headers = j.gemini ? {} : { Authorization: "Bearer " + j.key };
    const res = await fetch(url, { headers: headers, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) {}
    if (res.status !== 200 || !body) throw new Error(j.id + " catalog status=" + res.status + " " + clip(text));
    const names = j.gemini
      ? (body.models || []).map(function (m) { return String(m.name || "").replace(/^models\//, ""); })
      : (body.data || []).map(function (m) { return String(m.id || ""); });
    return { id: j.id, names: names.filter(Boolean) };
  }));
}

async function checkSync(token, live) {
  const out = await http("/api/admin/providers", {
    method: "POST",
    body: JSON.stringify({ action: "sync" }),
  }, token);
  if (out.status !== 200 || !out.body || out.body.ok !== true) {
    fail("sync", "status=" + out.status + " " + clip(out.text));
    return false;
  }
  let bad = 0;
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    for (const p of live) {
      const rows = db.prepare("SELECT name FROM models WHERE provider = ?").all(p.id).map(function (r) { return r.name; });
      const set = new Set(rows);
      const missing = p.names.filter(function (n) { return !set.has(n); });
      if (missing.length) {
        fail("sync " + p.id, "missing " + missing.length + "/" + p.names.length + ": " + missing.slice(0, 5).join(", "));
        bad++;
      } else {
        console.log("PASS sync " + p.id + " imported " + p.names.length + " live model(s), db rows=" + rows.length);
      }
    }
  } finally {
    db.close();
  }
  if (bad === 0) console.log("SYNC_OK live v1 lists imported into models.db");
  return bad === 0;
}

function checkBootSurvival() {
  const adminMod = require("../provider/provider-admin/provider-admin.js");
  const { loadDbProviders } = require("../provider/models/provider-mirror.js");
  const { seedModels } = require("../provider/models/models-seed.js");
  const main = new DatabaseSync(DB_PATH, { readOnly: true });
  let providers;
  try {
    providers = adminMod.unionModelRows(
      adminMod.mergeProviders(adminMod.buildEnvProviders(ENV), loadDbProviders({ db: main })),
      main.prepare("SELECT provider, name, api_model FROM models").all(),
    );
  } finally {
    main.close();
  }
  const tmp = path.join("/tmp/opencode", "zc-catalog-seed-" + process.pid + ".db");
  // The live server writes in WAL mode: checkpoint first, otherwise the
  // copy would miss the rows the runtime sync just imported.
  const rw = new DatabaseSync(DB_PATH);
  try { rw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { rw.close(); }
  fs.copyFileSync(DB_PATH, tmp);
  let bad = 0;
  const copy = new DatabaseSync(tmp);
  try {
    const res = seedModels({ db: copy, providers: providers });
    if (!res.ok) { fail("boot-survival", "seedModels " + (res.reason || "")); bad++; }
  } finally {
    copy.close();
  }
  const keptDb = new DatabaseSync(tmp, { readOnly: true });
  const liveDb = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    for (const provider of ["groq", "gemini", "custom_1"]) {
      const wanted = liveDb.prepare("SELECT name FROM models WHERE provider = ?").all(provider).map(function (r) { return r.name; });
      const kept = keptDb.prepare("SELECT name FROM models WHERE provider = ?").all(provider).map(function (r) { return r.name; });
      const missing = wanted.filter(function (n) { return kept.indexOf(n) === -1; });
      if (missing.length) { fail("boot-survival " + provider, "pruned: " + missing.join(", ")); bad++; }
    }
  } finally {
    keptDb.close();
    liveDb.close();
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  if (bad === 0) console.log("BOOT_SURVIVAL_OK imported rows survive seedModels");
  return bad === 0;
}

function checkPrecedence() {
  const adminMod = require("../provider/provider-admin/provider-admin.js");
  const envP = [{ id: "groq", models: ["env-only"], enabled: true, priority: 1 }];
  const dbP = [{
    id: "groq", name: "Groq Admin", type: "openai",
    baseUrl: "https://admin.example/v1",
    models: [{ name: "admin-pick", apiModel: "admin-pick" }],
    enabled: true, priority: 2, source: "db",
  }];
  const merged = adminMod.mergeProviders(envP, dbP);
  const g = merged.find(function (p) { return p.id === "groq"; });
  const names = g && Array.isArray(g.models)
    ? g.models.map(function (m) { return typeof m === "string" ? m : m.name; })
    : [];
  if (!g || g.baseUrl !== "https://admin.example/v1" || names.indexOf("admin-pick") === -1 || names.indexOf("env-only") !== -1) {
    fail("precedence-merge", "merge=" + clip(JSON.stringify(g)));
    return false;
  }

  const tmp = path.join("/tmp/opencode", "zc-precedence-" + process.pid + ".db");
  try { fs.unlinkSync(tmp); } catch (_) {}
  const db = new DatabaseSync(tmp);
  let cfg = null;
  try {
    db.exec("CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, type TEXT, base_url TEXT, api_key TEXT DEFAULT '', models TEXT DEFAULT '', socket_path TEXT DEFAULT '', priority INTEGER, enabled INTEGER, requires_key INTEGER, source TEXT)");
    db.prepare("INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source) VALUES ('groq','Groq Admin','openai','https://admin.example/v1','','','',2,1,1,'db')").run();
    const provider = require("../provider/index.js");
    provider.setDatabase(db);
    cfg = provider.configForId("groq");
  } finally {
    db.close();
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  if (!cfg || cfg.baseUrl !== "https://admin.example/v1" || cfg.source !== "db") {
    fail("precedence-config", "configForId=" + clip(JSON.stringify(cfg)));
    return false;
  }
  console.log("ADMIN_PRECEDENCE_OK DB source='db' outranks env in merge and configForId");
  return true;
}

async function main() {
  const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) }).catch(function () { return null; });
  if (!health || !health.ok) { console.error("FAIL gateway unreachable at " + BASE); process.exit(1); }
  console.log("SERVER_RUNS_OK health=200 at " + BASE);

  const token = await login();
  await checkHtml(token);
  const live = await liveModels();
  if (live.length === 0) { fail("sync", "no keyed provider to sync"); process.exit(1); }
  await checkSync(token, live);
  checkBootSurvival();
  checkPrecedence();

  if (failed > 0) { console.log("CATALOG_SYNC_RED"); process.exit(1); }
  console.log("CATALOG_SYNC_OK");
}

main().catch(function (e) { console.error("FAIL " + clip(e && e.message ? e.message : e, 400)); process.exit(1); });
