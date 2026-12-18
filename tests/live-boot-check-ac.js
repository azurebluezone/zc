// Live-boot check for Phase AC: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the lock log is
// wired at boot (lock dir created, log starts empty), the route list
// answers on GET /, a set-working-dir call without auth is 401 (and
// writes nothing), and an authed session write lands in the daily
// lock file. No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ac.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5160;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ac-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ac-boot-model";
const LOCK_DIR = path.join(DATA_DIR, "locks");

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ac-boot-root-"));
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS = path.join(process.env.APP_ROOT, "mcp.sock");
process.env.ZC_MODEL = REAL_MODEL;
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

async function req(method, route, key, payload) {
  const headers = { connection: "close" };
  if (key) headers["x-api-key"] = key;
  if (payload !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await req("GET", "/health", "");
  console.log("health: " + health.status + " ok=" + (health.body && health.body.ok));
  const root = await req("GET", "/", "");
  console.log("route list: " + root.status + " endpoints=" + (root.body && root.body.endpoints ? root.body.endpoints.length : 0));
  console.log("lock log wired at boot: " + !!state.lockLog);
  console.log("lock dir created at boot: " + fs.existsSync(LOCK_DIR));
  console.log("log starts empty: " + (state.lockLog.readLockLogs().length === 0));

  const shopDir = path.join(DATA_DIR, "projects", "shop-a");
  const noAuth = await req("POST", "/api/set-working-dir", "", { workingDir: shopDir });
  console.log("set-working-dir without auth: " + noAuth.status);
  console.log("refused call wrote nothing: " + (state.lockLog.readLockLogs().length === 0));

  const admin = state.auth.createUser({ name: "phaseac-boot-admin", role: "admin" });
  const ok = await req("POST", "/api/set-working-dir", admin.apiKey, { workingDir: shopDir });
  console.log("set-working-dir as admin: " + ok.status);
  const entries = state.lockLog.readLockLogs();
  console.log("lock entries after one session: " + entries.length);
  if (entries.length === 1) {
    console.log("entry: operation=" + entries[0].operation + " status=" + entries[0].status + " agent=" + entries[0].agent + " lock_id=" + entries[0].lock_id);
  }
  console.log("stats total=" + state.lockLog.getLockStats().total + " stale=" + state.lockLog.getLockStats().stale.count);

  const good =
    health.status === 200 && health.body && health.body.ok &&
    root.status === 200 &&
    !!state.lockLog && fs.existsSync(LOCK_DIR) &&
    noAuth.status === 401 && ok.status === 200 && entries.length === 1 &&
    entries[0].operation === "session_create" && entries[0].status === "success";
  server.close();
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(good ? "LIVE_BOOT_AC_OK" : "LIVE_BOOT_AC_FAILED");
  if (!good) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AC_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
