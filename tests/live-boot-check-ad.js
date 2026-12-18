// Live-boot check for Phase AD: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the CORS allowlist
// is wired at boot (2 origins from env, the "*" refused and logged),
// an allowed origin gets the CORS header, a disallowed origin gets
// none, a preflight on an allowed origin is 204 with the full header
// set, and an allowed origin without auth still gets 401. No provider
// key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ad.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5161;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ad-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ad-boot-model";
const ALLOWED_ORIGIN = "https://app.example.com";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ad-boot-root-"));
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
process.env.CORS_ALLOWED_ORIGINS = "*," + ALLOWED_ORIGIN;

const { main, state } = require("../api");

const canned = http.createServer((req, res) => {
  const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
});

async function req(method, route, origin, key, payload) {
  const headers = { connection: "close" };
  if (origin) headers.origin = origin;
  if (key) headers["x-api-key"] = key;
  if (payload !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await req("GET", "/health", "", "", undefined);
  console.log("health: " + health.status + " ok=" + (health.body && health.body.ok));
  console.log("cors wired at boot: " + !!state.cors);
  console.log("cors allowed: " + JSON.stringify(state.cors.allowed));
  console.log("cors refused: " + JSON.stringify(state.cors.refused));

  const allowed = await req("GET", "/health", ALLOWED_ORIGIN, "", undefined);
  console.log("allowed origin header: " + allowed.headers.get("access-control-allow-origin"));
  const denied = await req("GET", "/health", "https://evil.example.com", "", undefined);
  console.log("disallowed origin header: " + denied.headers.get("access-control-allow-origin"));
  const pre = await req("OPTIONS", "/health", ALLOWED_ORIGIN, "", undefined);
  console.log("preflight allowed: " + pre.status + " allow-origin=" + pre.headers.get("access-control-allow-origin") + " max-age=" + pre.headers.get("access-control-max-age"));
  const preBad = await req("OPTIONS", "/health", "https://evil.example.com", "", undefined);
  console.log("preflight disallowed: " + preBad.status + " allow-origin=" + preBad.headers.get("access-control-allow-origin"));

  const shopDir = path.join(DATA_DIR, "projects", "shop-a");
  const noAuth = await req("POST", "/api/set-working-dir", ALLOWED_ORIGIN, "", { workingDir: shopDir });
  console.log("allowed origin without auth: " + noAuth.status + " allow-origin=" + noAuth.headers.get("access-control-allow-origin"));

  const good =
    health.status === 200 && health.body && health.body.ok &&
    !!state.cors &&
    JSON.stringify(state.cors.allowed) === JSON.stringify([ALLOWED_ORIGIN]) &&
    JSON.stringify(state.cors.refused) === JSON.stringify(["*"]) &&
    allowed.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN &&
    denied.headers.get("access-control-allow-origin") === null &&
    pre.status === 204 && pre.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN &&
    pre.headers.get("access-control-max-age") === "86400" &&
    preBad.status === 204 && preBad.headers.get("access-control-allow-origin") === null &&
    noAuth.status === 401 && noAuth.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN;
  server.close();
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(good ? "LIVE_BOOT_AD_OK" : "LIVE_BOOT_AD_FAILED");
  if (!good) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AD_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
