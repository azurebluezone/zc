#!/usr/bin/env node
"use strict";

// schema-first-check.js — proves the catalog is schema-typed and the HTML
// pages are replaceable clients:
// 1) modelKind types chat vs other (TTS, image, lyria, transcribe, embed).
// 2) The served chat catalog and /v1/models list chat models only; the
//    admin list keeps every row with its type.
// 3) public/admin-api.js sends the right admin requests.
// 4) Removing an HTML page leaves the gateway healthy (JSON 404 only).

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readEnvFile } = require("../lib/env.js");
const { modelKind } = require("../provider/models/models-seed.js");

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

function checkClassify() {
  const cases = [
    ["qwen/qwen3.8-27b", "chat"],
    ["deepseek/deepseek-v4.1-flash-1017-free", "chat"],
    ["gemini-3.5-flash-lite", "chat"],
    ["gemini-3.5-flash-lite-tts", "other"],
    ["gemini-2.5-flash-image", "other"],
    ["nano-banana-pro-preview", "other"],
    ["lyria-3-pro-preview", "other"],
    ["gemini-3.5-transcribe", "other"],
    ["whisper-large-v3", "other"],
    ["text-embedding-3-small", "other"],
  ];
  let bad = 0;
  for (const pair of cases) {
    const got = modelKind(pair[0]);
    if (got !== pair[1]) { fail("classify " + pair[0], "expected " + pair[1] + " got " + got); bad++; }
  }
  if (bad === 0) console.log("CLASSIFY_OK " + cases.length + " capability cases");
  return bad === 0;
}

async function checkChatCatalog(token) {
  const list = await http("/v1/models", {}, token);
  const ids = list.body && Array.isArray(list.body.data) ? list.body.data.map(function (m) { return m.id; }) : [];
  if (list.status !== 200 || ids.length === 0) { fail("chat-catalog", "list status=" + list.status + " " + clip(list.text)); return false; }

  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  let bad = 0;
  try {
    const agentStmt = db.prepare("SELECT model FROM agents WHERE alias = ? AND enabled = 1");
    const typeStmt = db.prepare("SELECT type FROM models WHERE name = ? AND enabled = 1");
    for (const alias of ids) {
      const agent = agentStmt.get(alias);
      const row = agent ? typeStmt.get(agent.model) : null;
      if (!row) { fail("chat-catalog " + alias, "no enabled DB model row"); bad++; continue; }
      if (row.type !== "chat") { fail("chat-catalog " + alias, "listed with type=" + row.type); bad++; }
    }
  } finally {
    db.close();
  }

  const admin = await http("/api/admin/models", {}, token);
  const all = admin.body && Array.isArray(admin.body.models) ? admin.body.models : [];
  const other = all.filter(function (m) { return m.type && m.type !== "chat"; });
  if (admin.status !== 200 || all.length === 0) { fail("admin-models", "status=" + admin.status); bad++; }
  if (other.length === 0) { fail("admin-models", "no non-chat rows kept for the panel"); bad++; }
  if (ids.length >= all.length) { fail("chat-catalog", "chat list " + ids.length + " not smaller than all " + all.length); bad++; }

  if (bad === 0) console.log("CHAT_CATALOG_OK chat=" + ids.length + " all=" + all.length + " other=" + other.length);
  return bad === 0;
}

async function checkAdminApi() {
  const sdk = require("../public/admin-api.js");
  const calls = [];
  const fakeFetch = async function (url, opt) {
    calls.push({ url: url, method: opt.method, headers: opt.headers, body: opt.body ? JSON.parse(opt.body) : null });
    return { ok: true, status: 200, text: async function () { return "{\"ok\":true}"; } };
  };
  sdk.configure({ baseUrl: "http://sdk.test", token: "tok-1", fetch: fakeFetch });
  await sdk.models.disable("groq", "qwen/qwen3.8-27b");
  await sdk.providers.sync();

  const a = calls[0];
  const b = calls[1];
  const okA = a && a.url === "http://sdk.test/api/admin/models" && a.method === "POST" &&
    a.headers.Authorization === "Bearer tok-1" &&
    a.body && a.body.provider === "groq" && a.body.name === "qwen/qwen3.8-27b" && a.body.enabled === false;
  const okB = b && b.url === "http://sdk.test/api/admin/providers" && b.method === "POST" && b.body && b.body.action === "sync";
  if (!okA || !okB) {
    fail("admin-api", "calls=" + clip(JSON.stringify(calls)));
    return false;
  }
  console.log("ADMIN_API_OK models.toggle + providers.sync reach the admin routes");
  return true;
}

async function checkPageSafe() {
  // The live server runs the built tree, so rename every copy of the page
  // (source and dist) and restore them in finally.
  const candidates = [
    path.join(ROOT, "public", "chat.html"),
    path.join(ROOT, "dist", "public", "chat.html"),
  ].filter(function (p) { return fs.existsSync(p); });
  const moved = [];
  try {
    for (const page of candidates) {
      const bak = page + ".check-bak";
      fs.renameSync(page, bak);
      moved.push({ page: page, bak: bak });
    }
    const gone = await http("/chat");
    const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) });
    if (gone.status !== 404 || gone.type.indexOf("application/json") === -1) {
      fail("page-safe", "missing page status=" + gone.status + " type=" + gone.type + " (copies=" + candidates.length + ")");
      return false;
    }
    if (!health.ok) { fail("page-safe", "health status=" + health.status); return false; }
    console.log("PAGE_SAFE_OK missing /chat -> JSON 404, health 200");
    return true;
  } finally {
    for (const item of moved) {
      try { fs.renameSync(item.bak, item.page); } catch (_) {}
    }
  }
}

async function main() {
  const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) }).catch(function () { return null; });
  if (!health || !health.ok) { console.error("FAIL gateway unreachable at " + BASE); process.exit(1); }
  const token = await login();
  checkClassify();
  await checkChatCatalog(token);
  await checkAdminApi();
  await checkPageSafe();
  if (failed > 0) { console.log("SCHEMA_FIRST_RED"); process.exit(1); }
  console.log("SCHEMA_FIRST_OK");
}

main().catch(function (e) { console.error("FAIL " + clip(e && e.message ? e.message : e, 400)); process.exit(1); });
