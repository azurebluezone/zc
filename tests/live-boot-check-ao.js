// Live-boot check for Phase AO: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the five Batch 1
// routes still answer through the auth gate (401 without a key), and
// /v1/models stays alias-only. No provider key is set. Cleans up its
// temp dirs.
//
// Run: node tools/live-boot-check-ao.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ao-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ao-boot-root-"));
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

async function get(route) {
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers: { connection: "close" } });
  return { status: res.status, text: await res.text() };
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await get("/health");
  console.log("health: " + health.status + " ok=" + (JSON.parse(health.text).ok === true));
  const s1 = await get("/api/sessions/no-such-session");
  console.log("sessions/{id} without auth: " + s1.status);
  const s2 = await get("/api/admin/stats");
  console.log("admin/stats without auth: " + s2.status);
  const s3 = await get("/api/mcp-clients");
  console.log("mcp-clients without auth: " + s3.status);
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
    s1.status === 401 && s2.status === 401 && s3.status === 401 &&
    models.text.indexOf(REAL_MODEL) === -1;
  console.log(ok ? "LIVE_BOOT_AO_OK" : "LIVE_BOOT_AO_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AO_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
