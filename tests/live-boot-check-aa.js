// Live-boot check for Phase AA: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the git-sync route
// is listed on GET /, and POST /api/admin/git-sync without auth is
// 401. No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-aa.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5159;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aa-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-aa-boot-model";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aa-boot-root-"));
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

const { main } = require("../api");

const canned = http.createServer((req, res) => {
  const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
});

async function req(route, method, payload) {
  const headers = { connection: "close" };
  if (payload !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: method || "GET",
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function run() {
  await new Promise((r) => canned.listen(CANNED_PORT, "127.0.0.1", r));
  const server = await main();
  let ok = true;
  const check = (name, cond) => {
    console.log((cond ? "PASS " : "FAIL ") + name);
    if (!cond) ok = false;
  };
  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const h = await req("/health");
      if (h.status === 200 && h.body && h.body.ok) { healthy = true; break; }
    } catch (_) { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  check("health ok", healthy);
  const root = await req("/");
  check("git-sync route listed", root.status === 200 && Array.isArray(root.body.endpoints) && root.body.endpoints.includes("POST /api/admin/git-sync"));
  const noAuth = await req("/api/admin/git-sync", "POST", { skills: true });
  check("git-sync without auth is 401", noAuth.status === 401);
  server.close();
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(ok ? "LIVE_BOOT_AA_OK" : "LIVE_BOOT_AA_FAILED");
  process.exitCode = ok ? 0 : 1;
}

run().catch((e) => {
  console.error("LIVE_BOOT_AA_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
