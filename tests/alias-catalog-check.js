#!/usr/bin/env node
"use strict";

// alias-catalog-check.js — live proof of the alias-only v1 catalog.
//
//   ROUTE_FORMAT_OK  /v1/models, /api/v0/models, /api/v1/models are the
//                    same OpenAI list: object=list, data[].id is an agent
//                    alias, no provider model name leaks, agent name rides
//                    beside the alias.
//   AGENT_ALIAS_OK   the alias set equals the DB alias set for enabled
//                    agents mapped to enabled chat models.
//   SYNC_RUNTIME_OK  POST /api/admin/providers action=sync re-fetches every
//                    keyed provider's live list at runtime and persists it.
//   FREE_CHAT_OK     a free model answers through its alias in the
//                    chat.completion format.
//   NORMALIZER_OK    the canonical normalizer turns a non-OpenAI dialect
//                    into choices[0].message.
//   DISABLED_PROVIDER_OK  disable a provider, sync again: it leaves the
//                    catalog, its DB rows stay, the flag survives boot
//                    state, and enable restores the catalog.

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readEnvFile } = require("../lib/env.js");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH = path.join(ROOT, "data", "models.db");
const ENV = Object.assign({}, readEnvFile(path.join(ROOT, ".env")), process.env);
const BASE = "http://127.0.0.1:" + Number(ENV.PORT || 9999);

let failed = 0;
function fail(name, detail) {
  failed++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}
function clip(v, n) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 240);
}

async function http(pathname, options, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(
    BASE + pathname,
    Object.assign({ headers: headers, signal: AbortSignal.timeout(150000) }, options || {}),
  );
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { /* non-JSON */ }
  return { status: res.status, type: res.headers.get("content-type") || "", body: body, text: text };
}

async function login() {
  const out = await http("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: ENV.ADMIN_EMAIL, password: ENV.ADMIN_PASSWORD }),
  });
  if (out.status !== 200 || !out.body || !out.body.token) {
    throw new Error("login status=" + out.status + " " + clip(out.text));
  }
  return out.body.token;
}

function dbAll(sql, params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return db.prepare(sql).all.apply(db.prepare(sql), params || []); } finally { db.close(); }
}
function dbGet(sql, params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return db.prepare(sql).get.apply(db.prepare(sql), params || []); } finally { db.close(); }
}

function liveJobs() {
  return [
    { id: "groq", base: ENV.GROQ_BASE || "https://api.groq.com/openai/v1", key: ENV.GROQ_API_KEY, gemini: false },
    { id: "gemini", base: ENV.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta", key: ENV.GEMINI_API_KEY, gemini: true },
    { id: "custom_1", base: ENV.CUSTOM_PROVIDER_1_URL || "", key: ENV.CUSTOM_PROVIDER_1_KEY, gemini: false },
  ].filter(function (j) { return j.base && j.key; });
}

async function liveModels() {
  return Promise.all(liveJobs().map(async function (j) {
    const url = j.gemini
      ? j.base + "/models?key=" + encodeURIComponent(j.key)
      : j.base.replace(/\/$/, "") + "/models";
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

// ─── R1 + R5: routes, format, alias, no real-name leak ──────────────
async function checkRoute(token) {
  const routes = ["/v1/models", "/api/v0/models", "/api/v1/models"];
  const out = {};
  for (const route of routes) {
    const res = await http(route, {}, token);
    if (res.status !== 200 || !res.body || res.body.object !== "list" || !Array.isArray(res.body.data)) {
      fail("route " + route, "status=" + res.status + " body=" + clip(res.text));
      return false;
    }
    out[route] = res;
  }
  const main = out["/api/v1/models"];
  const mainIds = main.body.data.map(function (m) { return String(m.id || ""); }).sort();
  let bad = 0;

  for (const route of routes) {
    const ids = out[route].body.data.map(function (m) { return String(m.id || ""); }).sort();
    if (ids.join(",") !== mainIds.join(",")) {
      fail("route-parity " + route, "ids differ from /api/v1/models");
      bad++;
    }
  }

  for (const item of main.body.data) {
    if (!item.id || item.object !== "model" || !item.owned_by) {
      fail("format", "item=" + clip(JSON.stringify(item)));
      bad++;
      break;
    }
  }
  if (main.body.data.length === 0) { fail("format", "empty model list"); bad++; }

  // No provider model name may appear as an id or as a quoted token in the
  // response body (H1: the real name never leaves the server).
  const names = dbAll("SELECT name, api_model FROM models").map(function (r) {
    return [r.name, r.api_model];
  });
  const flat = [];
  for (const pair of names) for (const n of pair) if (n) flat.push(String(n));
  const idSet = new Set(mainIds);
  const leakedIds = flat.filter(function (n) { return idSet.has(n); });
  if (leakedIds.length) { fail("leak-id", leakedIds.slice(0, 5).join(", ")); bad++; }
  const bodyText = main.text;
  const leakedBody = flat.filter(function (n) { return bodyText.indexOf(JSON.stringify(n)) !== -1; });
  if (leakedBody.length) { fail("leak-body", leakedBody.slice(0, 5).join(", ")); bad++; }

  // Every id carries its agent display name.
  const agentRows = dbAll("SELECT alias, name FROM agents WHERE enabled = 1 AND alias IS NOT NULL");
  const nameByAlias = new Map(agentRows.map(function (r) { return [r.alias, r.name]; }));
  for (const item of main.body.data) {
    if (!nameByAlias.has(item.id)) { fail("alias-owner " + item.id, "no enabled agent"); bad++; }
    else if (item.agent !== nameByAlias.get(item.id)) {
      fail("agent-name " + item.id, "expected " + nameByAlias.get(item.id) + " got " + item.agent);
      bad++;
    }
  }

  // The alias set equals the DB expectation: enabled agents whose model is
  // an enabled chat model of an enabled provider.
  const expected = dbAll(
    "SELECT DISTINCT a.alias AS alias FROM agents a " +
    "JOIN models m ON m.name = a.model " +
    "JOIN providers p ON p.id = m.provider " +
    "WHERE a.enabled = 1 AND a.alias IS NOT NULL AND m.enabled = 1 AND p.enabled = 1 " +
    "AND (m.type = 'chat' OR m.type IS NULL)",
  ).map(function (r) { return r.alias; }).sort();
  if (expected.join(",") !== mainIds.join(",")) {
    fail("alias-set", "expected [" + expected.join(",") + "] got [" + mainIds.join(",") + "]");
    bad++;
  }

  if (bad === 0) {
    console.log("ROUTE_FORMAT_OK /v1, /api/v0, /api/v1 identical alias list, OpenAI shape, no real-name leak");
    console.log("AGENT_ALIAS_OK aliases=" + mainIds.length + " (" + mainIds.join(",") + ")");
  }
  return bad === 0;
}

// ─── R2: runtime sync re-fetches every keyed provider ───────────────
async function checkSync(token, live) {
  const res = await http("/api/admin/providers", {
    method: "POST",
    body: JSON.stringify({ action: "sync" }),
  }, token);
  if (res.status !== 200 || !res.body || res.body.ok !== true) {
    fail("sync", "status=" + res.status + " " + clip(res.text));
    return false;
  }
  let bad = 0;
  for (const p of live) {
    const r = res.body.results && res.body.results[p.id];
    if (!r || r.ok !== true || !(Number(r.fetched) > 0) || r.persisted !== true) {
      fail("sync " + p.id, "result=" + clip(JSON.stringify(r)));
      bad++;
    } else {
      console.log("PASS sync " + p.id + " fetched=" + r.fetched + " total=" + r.total + " persisted=" + r.persisted);
    }
  }
  if (bad === 0) console.log("SYNC_RUNTIME_OK live lists re-fetched at runtime and persisted");
  return bad === 0;
}

function checkImported(live) {
  let bad = 0;
  for (const p of live) {
    const dbNames = new Set(dbAll("SELECT name FROM models WHERE provider = ?", [p.id]).map(function (r) { return r.name; }));
    const missing = p.names.filter(function (n) { return !dbNames.has(n); });
    if (missing.length) {
      fail("imported " + p.id, "missing " + missing.length + "/" + p.names.length + ": " + missing.slice(0, 5).join(", "));
      bad++;
    } else {
      console.log("PASS imported " + p.id + " live=" + p.names.length + " db=" + dbNames.size);
    }
  }
  if (bad === 0) console.log("PROVIDERS_IMPORTED_OK every keyed provider list is in models.db");
  return bad === 0;
}

// ─── R3: a free model answers through its alias ─────────────────────
async function checkChat(token) {
  const row = dbGet(
    "SELECT a.alias AS alias, m.name AS model FROM agents a " +
    "JOIN models m ON m.name = a.model " +
    "JOIN providers p ON p.id = m.provider " +
    "WHERE a.enabled = 1 AND m.enabled = 1 AND p.enabled = 1 AND m.provider = 'groq' " +
    "AND (m.type = 'chat' OR m.type IS NULL) ORDER BY a.priority ASC LIMIT 1",
  );
  if (!row) { fail("chat", "no enabled groq alias to call"); return false; }
  const res = await http("/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: row.alias,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
      max_tokens: 64,
      stream: false,
    }),
  }, token);
  if (res.status !== 200 || !res.body) {
    fail("chat", "status=" + res.status + " " + clip(res.text));
    return false;
  }
  const choice = res.body.choices && res.body.choices[0];
  const content = choice && choice.message ? String(choice.message.content || "") : "";
  if (!choice || !content) { fail("chat", "no choices[0].message.content: " + clip(res.text)); return false; }
  if (res.body.model !== row.alias) {
    fail("chat-model", "expected alias " + row.alias + " got " + res.body.model);
    return false;
  }
  if (res.text.indexOf(JSON.stringify(row.model)) !== -1) {
    fail("chat-leak", "real model name in response: " + row.model);
    return false;
  }
  console.log("FREE_CHAT_OK alias=" + row.alias + " content=" + JSON.stringify(content.slice(0, 40)));
  return true;
}

// ─── R4: canonical normalizer turns a foreign dialect into choices ──
async function checkNormalizer(token) {
  const { normalize, DIALECTS } = require("../normalizer/index.js");
  const gemini = normalize({ candidates: [{ content: { parts: [{ text: "hello" }] } }] });
  const gem = gemini && gemini.choices && gemini.choices[0] && gemini.choices[0].message;
  if (!gem || String(gem.content || "").trim() !== "hello") {
    fail("normalizer-gemini", "got " + clip(JSON.stringify(gemini)));
    return false;
  }
  const openai = normalize({ choices: [{ message: { role: "assistant", content: "hi" } }] });
  const oa = openai && openai.choices && openai.choices[0] && openai.choices[0].message;
  if (!oa || String(oa.content || "") !== "hi") {
    fail("normalizer-openai", "got " + clip(JSON.stringify(openai)));
    return false;
  }
  if (DIALECTS.indexOf("gemini") === -1) { fail("normalizer-dialects", DIALECTS.join(",")); return false; }
  const list = await http("/api/normalize-list", {}, token);
  if (list.status !== 200 || list.text.indexOf("gemini") === -1) {
    fail("normalize-list", "status=" + list.status + " " + clip(list.text));
    return false;
  }
  console.log("NORMALIZER_OK gemini+openai dialects -> choices[0].message, normalize-list 200");
  return true;
}

// ─── R6: disable a provider, sync, keep rows, enable back ───────────
async function setProviderEnabled(token, id, enabled) {
  return http("/api/admin/providers", {
    method: "POST",
    body: JSON.stringify({ action: enabled ? "enable" : "disable", id: id }),
  }, token);
}

function providerList(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.providers)) return body.providers;
  return [];
}

async function healProvider(token, id) {
  const list = await http("/api/admin/providers", {}, token);
  const p = providerList(list.body).find(function (x) { return x && x.id === id; });
  if (p && p.enabled === false) {
    const res = await setProviderEnabled(token, id, true);
    console.log("HEAL re-enabled " + id + " status=" + res.status);
  }
}

async function checkDisable(token) {
  const before = await http("/api/v1/models", {}, token);
  const beforeIds = before.body.data.map(function (m) { return m.id; }).sort();
  const groqIds = before.body.data
    .filter(function (m) { return m.owned_by === "groq"; })
    .map(function (m) { return m.id; })
    .sort();
  if (!groqIds.length) { fail("disable", "no groq alias listed before disable"); return false; }

  let restored = false;
  try {
    const off = await setProviderEnabled(token, "groq", false);
    if (off.status !== 200 || !off.body || off.body.enabled !== false) {
      fail("disable", "status=" + off.status + " " + clip(off.text));
      return false;
    }

    const mid = await http("/api/v1/models", {}, token);
    const stillListed = mid.body.data
      .filter(function (m) { return m.owned_by === "groq"; })
      .map(function (m) { return m.id; });
    if (stillListed.length) {
      fail("disable-catalog", "still listed: " + stillListed.join(","));
      return false;
    }

    const admin = await http("/api/admin/models", {}, token);
    const adminModels = admin.body && Array.isArray(admin.body.models) ? admin.body.models : [];
    const kept = adminModels.filter(function (m) { return m.provider === "groq"; });
    if (!kept.length) { fail("disable-rows", "groq model rows left the admin list"); return false; }

    const sync = await http("/api/admin/providers", {
      method: "POST",
      body: JSON.stringify({ action: "sync" }),
    }, token);
    const r = sync.body && sync.body.results && sync.body.results.groq;
    if (!r || r.skipped !== true) {
      fail("disable-sync", "groq not skipped by sync: " + clip(JSON.stringify(r)));
      return false;
    }
    const afterSync = await http("/api/v1/models", {}, token);
    const backAfterSync = afterSync.body.data
      .filter(function (m) { return m.owned_by === "groq"; })
      .map(function (m) { return m.id; });
    if (backAfterSync.length) {
      fail("disable-sync-catalog", "groq came back after sync: " + backAfterSync.join(","));
      return false;
    }

    const row = dbGet("SELECT enabled FROM providers WHERE id = 'groq'");
    if (!row || Number(row.enabled) !== 0) {
      fail("disable-flag", "providers.enabled=" + (row && row.enabled));
      return false;
    }
    const { loadDisabledState } = require("../provider/models/boot-wiring.js");
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    let disabledIds = [];
    try { disabledIds = loadDisabledState(db).disabledProviders; } finally { db.close(); }
    if (disabledIds.indexOf("groq") === -1) {
      fail("disable-boot", "loadDisabledState misses groq: " + disabledIds.join(","));
      return false;
    }

    const on = await setProviderEnabled(token, "groq", true);
    if (on.status !== 200 || !on.body || on.body.enabled !== true) {
      fail("enable", "status=" + on.status + " " + clip(on.text));
      return false;
    }
    const after = await http("/api/v1/models", {}, token);
    const afterIds = after.body.data.map(function (m) { return m.id; }).sort();
    if (afterIds.join(",") !== beforeIds.join(",")) {
      fail("enable-catalog", "expected [" + beforeIds.join(",") + "] got [" + afterIds.join(",") + "]");
      return false;
    }
    restored = true;
    console.log(
      "DISABLED_PROVIDER_OK removed=" + groqIds.join(",") +
      " rowsKept=" + kept.length + " syncSkipped=true enabled=0 durable restored=" + afterIds.length,
    );
    return true;
  } finally {
    if (!restored) {
      try { await setProviderEnabled(token, "groq", true); } catch (_) {}
    }
  }
}

async function main() {
  const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) }).catch(function () { return null; });
  if (!health || !health.ok) {
    console.error("FAIL gateway unreachable at " + BASE);
    process.exit(1);
  }
  console.log("SERVER_RUNS_OK health=200 at " + BASE);

  const token = await login();
  await healProvider(token, "groq");
  await checkRoute(token);
  const live = await liveModels();
  await checkSync(token, live);
  checkImported(live);
  await checkChat(token);
  await checkNormalizer(token);
  await checkDisable(token);

  if (failed > 0) { console.log("ALIAS_CATALOG_RED"); process.exit(1); }
  console.log("ALIAS_CATALOG_OK");
}

main().catch(function (e) {
  console.error("FAIL " + clip(e && e.message ? e.message : e, 500));
  process.exit(1);
});
