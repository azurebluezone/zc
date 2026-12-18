// Live-boot check for Phase AI: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the usage tracker is
// wired at boot, and GET /api/admin/session-log without auth is 401 and
// for a non-admin user is 403, while an admin gets the live session log
// (empty on a fresh boot, limit 100 from the env SSOT) with no absolute
// path and no real model name in it. No provider key is set. Cleans up
// its temp dirs.
//
// Run: node tools/live-boot-check-ai.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5173;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ai-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ai-boot-model";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ai-boot-root-"));

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
// TRANSPORT_UDS_ENABLED is deliberately NOT set: the default must
// be off, and no socket file may appear.
delete process.env.TRANSPORT_UDS_ENABLED;

const { main, state } = require("../api");

const canned = httpCreateServer();

function httpCreateServer() {
  const http = require("http");
  return http.createServer((req, res) => {
    const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await fetch("http://127.0.0.1:" + TEST_PORT + "/health", { headers: { connection: "close" } });
  const healthBody = await health.json().catch(() => ({}));
  console.log("health: " + health.status + " ok=" + (healthBody && healthBody.ok));
  console.log("usage tracker wired at boot: " + !!state.usage);
  if (state.usage) {
    console.log("session log rows at boot: " + state.usage.listSessionLog(10).length);
    console.log("agent calls at boot: " + state.usage.countAgentCalls());
  }

  const noAuth = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/session-log", { headers: { connection: "close" } });
  console.log("session-log without auth: " + noAuth.status);
  await noAuth.text().catch(() => {});

  const admin = state.auth.createUser({ name: "phaseai-boot-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phaseai-boot-user", role: "user" });
  const nonAdmin = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/session-log", {
    headers: { connection: "close", "x-api-key": plain.apiKey },
  });
  console.log("session-log for non-admin: " + nonAdmin.status);
  await nonAdmin.text().catch(() => {});

  const inv = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/session-log", {
    headers: { connection: "close", "x-api-key": admin.apiKey },
  });
  const invText = await inv.text();
  let invBody = {};
  try {
    invBody = JSON.parse(invText);
  } catch (_) {}
  console.log("session-log for admin: " + inv.status);
  console.log("session-log limit: " + invBody.limit + " sessions: " + (invBody.sessions || []).length + " recent: " + (invBody.recent || []).length + " agent_calls: " + invBody.agent_calls);
  console.log("session-log leaks tmp path: " + (invText.indexOf(TMP) !== -1));
  console.log("session-log leaks data dir: " + (invText.indexOf(DATA_DIR) !== -1));
  console.log("session-log leaks model name: " + (invText.indexOf(REAL_MODEL) !== -1));

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && healthBody.ok === true &&
    !!state.usage &&
    noAuth.status === 401 &&
    nonAdmin.status === 403 &&
    inv.status === 200 && invBody.ok === true &&
    invBody.limit === 100 &&
    Array.isArray(invBody.sessions) && invBody.sessions.length === 0 &&
    Array.isArray(invBody.recent) && invBody.recent.length === 0 &&
    invBody.agent_calls === 0 &&
    invText.indexOf(TMP) === -1 && invText.indexOf(DATA_DIR) === -1 &&
    invText.indexOf(REAL_MODEL) === -1;
  console.log(ok ? "LIVE_BOOT_AI_OK" : "LIVE_BOOT_AI_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AI_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
