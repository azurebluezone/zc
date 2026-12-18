#!/usr/bin/env node
"use strict";

// Live catalog + OpenAI parse gate. Modes: full (default), nonstream, stream.
// SSE frames are parsed from the full response body (res.text()), no reader loop.

const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readEnvFile } = require("../lib/env.js");

const ROOT = path.resolve(__dirname, "..");
const ENV = Object.assign({}, readEnvFile(path.join(ROOT, ".env")), process.env);
const BASE = "http://127.0.0.1:" + Number(ENV.PORT || 9999);
const modeArg = process.argv.find(function (a) { return a.indexOf("--mode=") === 0; });
const MODE = modeArg ? modeArg.slice(7) : "full";

const IDS = ["groq", "gemini", "custom_1", "opencode"];
const KEY_ENV = { groq: "GROQ_API_KEY", gemini: "GEMINI_API_KEY", opencode: "OPENCODE_API_KEY" };
var passed = 0, failed = 0, skipped = 0;

function ok(name, detail) { passed++; console.log("PASS " + name + (detail ? " — " + detail : "")); }
function bad(name, detail) { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }
function skip(name, detail) { skipped++; console.log("SKIP " + name + (detail ? " — " + detail : "")); }
function clip(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 200); }

function keyFor(id) {
  if (/^custom_\d+$/.test(id)) return String(ENV["CUSTOM_PROVIDER_" + id.split("_")[1] + "_KEY"] || "").trim();
  return String(ENV[KEY_ENV[id] || ""] || "").trim();
}

function dbRows(sql) {
  const db = new DatabaseSync(path.join(ROOT, "data", "models.db"), { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

function servedRows() {
  return dbRows("SELECT m.provider, m.name, m.api_model FROM models m JOIN providers p ON p.id = m.provider WHERE m.enabled = 1 AND p.enabled = 1 ORDER BY m.priority ASC, m.name ASC");
}

function agentRows() {
  return dbRows("SELECT id, model, enabled FROM agents ORDER BY priority ASC");
}

async function login() {
  const email = ENV.ADMIN_EMAIL || "", password = ENV.ADMIN_PASSWORD || "";
  if (!email || !password) throw new Error("ADMIN_EMAIL/ADMIN_PASSWORD missing");
  const res = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: email, password: password }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) {}
  if (res.status !== 200 || !body || !body.token) throw new Error("login failed status=" + res.status + " body=" + clip(text));
  return body.token;
}

function postChat(token, payload) {
  return fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
}

function markerFor(p) { return "ZC_MARK_" + p.toUpperCase() + "_" + Date.now().toString(36); }

async function nonStream(token, provider, agentId, model) {
  const marker = markerFor(provider);
  const payload = {
    agentId: agentId,
    messages: [{ role: "user", content: "Reply with exactly this token and nothing else: " + marker }],
    max_tokens: 1024,
    stream: false,
  };
  let res = await postChat(token, payload);
  if (res.status === 429 || res.status >= 500) {
    await new Promise(function (r) { setTimeout(r, 2000); });
    res = await postChat(token, payload);
  }
  const text = await res.text();
  if (res.status !== 200) { bad("nonstream " + provider, "agent=" + agentId + " status=" + res.status + " " + clip(text)); return false; }
  let body = null;
  try { body = JSON.parse(text); } catch (_) {}
  const msg = body && body.choices && body.choices[0] && body.choices[0].message;
  const content = msg && typeof msg.content === "string" ? msg.content : "";
  if (!body || !body.object) { bad("nonstream " + provider, "not OpenAI JSON: " + clip(text)); return false; }
  if (content.indexOf(marker) === -1) { bad("nonstream " + provider, "marker missing: " + clip(text)); return false; }
  ok("nonstream " + provider, "agent=" + agentId + " model=" + model + " marker echoed");
  return true;
}

async function stream(token, provider, agentId, model) {
  const marker = markerFor(provider);
  const payload = {
    agentId: agentId,
    messages: [{ role: "user", content: "Reply with exactly this token and nothing else: " + marker }],
    max_tokens: 1024,
    stream: true,
  };
  let res = await postChat(token, payload);
  if (res.status === 429 || res.status >= 500) {
    await new Promise(function (r) { setTimeout(r, 2000); });
    res = await postChat(token, payload);
  }
  const ctype = res.headers.get("content-type") || "";
  const text = await res.text();
  if (res.status !== 200 || ctype.indexOf("text/event-stream") === -1) {
    bad("stream " + provider, "agent=" + agentId + " status=" + res.status + " type=" + ctype + " " + clip(text));
    return false;
  }
  let content = "", frames = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.indexOf("data:") !== 0) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    let frame = null;
    try { frame = JSON.parse(raw); } catch (_) { bad("stream " + provider, "invalid JSON frame: " + clip(raw)); return false; }
    frames++;
    if (!Array.isArray(frame.choices)) { bad("stream " + provider, "frame without choices[]: " + clip(raw)); return false; }
    const delta = frame.choices[0] && frame.choices[0].delta;
    if (delta && typeof delta.content === "string") content += delta.content;
  }
  if (frames === 0) { bad("stream " + provider, "no SSE data frames: " + clip(text)); return false; }
  if (content.indexOf(marker) === -1) { bad("stream " + provider, "marker missing in " + frames + " frames"); return false; }
  ok("stream " + provider, "agent=" + agentId + " model=" + model + " " + frames + " OpenAI chunk frames");
  return true;
}

function catalog(rowsAll) {
  let good = true;
  const pairs = [["GROQ_MODELS", "groq"], ["GEMINI_MODELS", "gemini"], ["CUSTOM_PROVIDER_1_MODELS", "custom_1"]];
  for (let i = 0; i < pairs.length; i++) {
    const key = pairs[i][0], id = pairs[i][1];
    if (!String(ENV[key] || "").trim()) { bad("env " + key, "empty — next boot would prune " + id); good = false; }
    else ok("env " + key, clip(ENV[key], 100));
    const mine = rowsAll.filter(function (r) { return r.provider === id; });
    if (!mine.length) { bad("catalog " + id, "no served rows in models.db"); good = false; }
    else ok("catalog " + id, mine.length + " served: " + mine.slice(0, 3).map(function (r) { return r.name; }).join(", "));
  }
  return good;
}

function agents(rowsAll) {
  const names = new Set(rowsAll.map(function (r) { return r.name; }));
  const all = agentRows();
  if (!all.length) { bad("agents", "no rows"); return false; }
  const missing = all.filter(function (a) { return !names.has(a.model); });
  if (missing.length) {
    bad("agents", missing.length + " unmapped: " + missing.map(function (a) { return a.id + "=" + a.model; }).join(", "));
    return false;
  }
  ok("agents", all.length + " mapped to served models");
  return true;
}

function pickAgent(rowsAll, provider) {
  const served = new Set(rowsAll.filter(function (r) { return r.provider === provider; }).map(function (r) { return r.name; }));
  const all = agentRows();
  for (let i = 0; i < all.length; i++) if (all[i].enabled !== 0 && served.has(all[i].model)) return all[i];
  return null;
}

async function main() {
  let health = null;
  try { health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) }); } catch (_) {}
  if (!health || !health.ok) { console.error("FAIL gateway unreachable at " + BASE); process.exit(1); }

  const token = await login();
  const rowsAll = servedRows();
  const wantNonStream = MODE !== "stream";
  const wantStream = MODE !== "nonstream";
  if (wantNonStream) { catalog(rowsAll); agents(rowsAll); }

  let nsRan = 0, sRan = 0;
  for (let i = 0; i < IDS.length; i++) {
    const provider = IDS[i];
    if (!keyFor(provider)) { skip(provider, provider === "opencode" ? "no API key — provider unavailable" : "no API key"); continue; }
    const anyRow = rowsAll.some(function (r) { return r.provider === provider; });
    if (!anyRow) { bad(provider, "key present but no served models"); continue; }
    const agent = pickAgent(rowsAll, provider);
    if (!agent) { bad(provider, "no enabled agent mapped to a " + provider + " model"); continue; }
    console.log("-- " + provider + " via " + agent.id + " (" + agent.model + ")");
    if (wantNonStream && await nonStream(token, provider, agent.id, agent.model)) nsRan++;
    if (wantStream && await stream(token, provider, agent.id, agent.model)) sRan++;
  }

  console.log("-- summary: " + passed + " pass, " + failed + " fail, " + skipped + " skip");
  if (failed > 0) { console.log("PROVIDER_PARSE_RED"); process.exit(1); }
  if (MODE === "nonstream" && nsRan > 0) { console.log("NONSTREAM_OK"); return; }
  if (MODE === "stream" && sRan > 0) { console.log("STREAM_OK"); return; }
  if (MODE === "full" && nsRan > 0 && sRan > 0) { console.log("PROVIDER_PARSE_GREEN"); return; }
  console.log("PROVIDER_PARSE_RED");
  process.exit(1);
}

main().catch(function (e) { console.error("FAIL " + clip(e && e.message ? e.message : e, 400)); process.exit(1); });
