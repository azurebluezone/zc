#!/usr/bin/env node
"use strict";

// catalog-runtime-check.js — proves the runtime catalog is DB-backed:
// 1) GET /v1/models lists served aliases (DB agent alias, not persona seed).
// 2) Disabling a model through POST /api/admin/models removes it at once;
//    re-enabling restores it, no restart.
// 3) A chat call by the listed alias answers with a marker.

const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readEnvFile } = require("../lib/env.js");

const ROOT = path.resolve(__dirname, "..");
const ENV = Object.assign({}, readEnvFile(path.join(ROOT, ".env")), process.env);
const BASE = "http://127.0.0.1:" + Number(ENV.PORT || 9999);
let failed = 0;

function fail(name, detail) { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }
function clip(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 200); }

async function api(pathname, options, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(BASE + pathname, Object.assign({ headers: headers, signal: AbortSignal.timeout(120000) }, options || {}));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) {}
  return { status: res.status, body: body, text: text };
}

async function login() {
  const out = await api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: ENV.ADMIN_EMAIL, password: ENV.ADMIN_PASSWORD }),
  });
  if (out.status !== 200 || !out.body || !out.body.token) throw new Error("login status=" + out.status + " " + clip(out.text));
  return out.body.token;
}

function resolveRow(alias) {
  const db = new DatabaseSync(path.join(ROOT, "data", "models.db"), { readOnly: true });
  try {
    const agent = db.prepare("SELECT model FROM agents WHERE alias = ? AND enabled = 1").get(alias);
    if (!agent || !agent.model) return null;
    const model = db.prepare("SELECT provider, name FROM models WHERE name = ? AND enabled = 1").get(agent.model);
    return model ? { provider: model.provider, name: model.name } : null;
  } finally { db.close(); }
}

async function list(token) {
  const out = await api("/v1/models", {}, token);
  const ids = out.body && Array.isArray(out.body.data) ? out.body.data.map(function (m) { return m.id; }) : null;
  return { status: out.status, ids: ids, text: out.text };
}

async function main() {
  const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) }).catch(function () { return null; });
  if (!health || !health.ok) { console.error("FAIL gateway unreachable at " + BASE); process.exit(1); }
  const token = await login();

  const first = await list(token);
  if (first.status !== 200 || !first.ids || first.ids.length === 0) {
    fail("list", "GET /v1/models status=" + first.status + " " + clip(first.text));
    process.exit(1);
  }
  console.log("LIST_OK " + first.ids.join(", "));

  const alias = first.ids[0];
  const row = resolveRow(alias);
  if (!row) { fail("list", "alias " + alias + " has no enabled DB agent/model row"); process.exit(1); }

  const off = await api("/api/admin/models", {
    method: "POST",
    body: JSON.stringify({ provider: row.provider, name: row.name, enabled: false }),
  }, token);
  const afterOff = await list(token);
  if (off.status !== 200 || !afterOff.ids || afterOff.ids.indexOf(alias) !== -1 || afterOff.ids.length !== first.ids.length - 1) {
    fail("toggle-off", "status=" + off.status + " before=" + first.ids.length + " after=" + (afterOff.ids ? afterOff.ids.length : "null") + " " + clip(off.text));
    process.exit(1);
  }

  const on = await api("/api/admin/models", {
    method: "POST",
    body: JSON.stringify({ provider: row.provider, name: row.name, enabled: true }),
  }, token);
  const afterOn = await list(token);
  if (on.status !== 200 || !afterOn.ids || afterOn.ids.indexOf(alias) === -1 || afterOn.ids.length !== first.ids.length) {
    fail("toggle-on", "status=" + on.status + " after=" + (afterOn.ids ? afterOn.ids.length : "null") + " " + clip(on.text));
    process.exit(1);
  }
  console.log("TOGGLE_OK " + row.provider + "/" + row.name + " removed and restored at runtime");

  const marker = "ZC_ALIAS_" + Date.now().toString(36);
  const chat = await api("/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: alias,
      messages: [{ role: "user", content: "Reply with exactly this token and nothing else: " + marker }],
      max_tokens: 1024,
      stream: false,
    }),
  }, token);
  const msg = chat.body && chat.body.choices && chat.body.choices[0] && chat.body.choices[0].message;
  const content = msg && typeof msg.content === "string" ? msg.content : "";
  if (chat.status !== 200 || content.indexOf(marker) === -1) {
    fail("alias-call", "alias=" + alias + " status=" + chat.status + " " + clip(chat.text));
    process.exit(1);
  }
  console.log("ALIAS_OK " + alias + " answered through /v1/chat/completions");

  if (failed > 0) { console.log("CATALOG_RUNTIME_RED"); process.exit(1); }
  console.log("CATALOG_RUNTIME_OK");
}

main().catch(function (e) { console.error("FAIL " + clip(e && e.message ? e.message : e, 400)); process.exit(1); });
