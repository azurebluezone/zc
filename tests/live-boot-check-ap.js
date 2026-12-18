// Live-boot check for Phase AP: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the agents-repair
// boot step ran, the newly mounted admin agents route answers through
// the auth gate (401 without a key, 403 for a non-admin, 200 with a
// persona for an admin), and /v1/models stays alias-only. No provider
// key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ap.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ap-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ap-boot-root-"));
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

const canned = http.createServer((req, res) => {
  const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
});

async function get(route, key) {
  const headers = { connection: "close" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  return { status: res.status, text: await res.text() };
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const bootLines = [];
  const origLog = console.log;
  console.log = (...a) => {
    bootLines.push(a.join(" "));
    origLog(...a);
  };
  const server = await main();
  console.log = origLog;

  const health = await get("/health");
  console.log("health: " + health.status + " ok=" + (JSON.parse(health.text).ok === true));
  console.log(
    "agents-repair step ran: " +
      bootLines.some((l) => l.indexOf("agents-repair") !== -1 && l.indexOf("ok") !== -1),
  );
  const noAuth = await get("/api/admin/agents");
  console.log("admin/agents without auth: " + noAuth.status);
  const admin = state.auth.createUser({ name: "ap-boot-admin", role: "admin" });
  const user = state.auth.createUser({ name: "ap-boot-user", role: "user" });
  const asUser = await get("/api/admin/agents", user.apiKey);
  console.log("admin/agents as non-admin: " + asUser.status);
  const asAdmin = await get("/api/admin/agents", admin.apiKey);
  let personaSeen = false;
  try {
    const body = JSON.parse(asAdmin.text);
    const guru = (body.agents || []).find((a) => a.id === "code-guru") || {};
    personaSeen = typeof guru.persona === "string" && guru.persona.indexOf("Code Guru") !== -1;
  } catch (_) {}
  console.log("admin/agents as admin: " + asAdmin.status + " persona-seen=" + personaSeen);
  const conns = await get("/api/admin/mcp-connections");
  console.log("mcp-connections without auth: " + conns.status);
  const models = await get("/v1/models");
  console.log("models alias-only: " + (models.text.indexOf(REAL_MODEL) === -1));

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && JSON.parse(health.text).ok === true &&
    bootLines.some((l) => l.indexOf("agents-repair") !== -1 && l.indexOf("ok") !== -1) &&
    noAuth.status === 401 && asUser.status === 403 &&
    asAdmin.status === 200 && personaSeen &&
    conns.status === 401 &&
    models.text.indexOf(REAL_MODEL) === -1;
  console.log(ok ? "LIVE_BOOT_AP_OK" : "LIVE_BOOT_AP_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AP_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
