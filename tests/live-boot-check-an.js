// Live-boot check for Phase AN: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the SSOT status
// route answers for an admin (gateway-level: auto-SSOT partial with
// the four missing functions named; per-project: the SSOT file's
// status with the fingerprint hash), 401 without a key and 403 for a
// non-admin user, and the body leaks no temp path, no data dir, and
// no real model name. No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-an.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-an-boot-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-an-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-an-boot-model";
const SSOT_TEXT = "# SSOT\nProject: phase-an-boot-shop\nstructure\nLive boot shop.\n";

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

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

const canned = http.createServer((req, res) => {
  const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
});

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await fetch("http://127.0.0.1:" + TEST_PORT + "/health", { headers: { connection: "close" } });
  const healthBody = await health.json().catch(() => ({}));
  console.log("health: " + health.status + " ok=" + (healthBody && healthBody.ok));

  const admin = state.auth.createUser({ name: "phasean-boot-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phasean-boot-user", role: "user" });
  const proj = await state.workingDir.createProject({ name: "phase-an-boot-shop" });
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, SSOT_TEXT, "utf8");

  const noAuth = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/ssot-status", { headers: { connection: "close" } });
  console.log("ssot-status without key: " + noAuth.status);
  const nonAdmin = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/ssot-status", {
    headers: { connection: "close", "x-api-key": plain.apiKey },
  });
  console.log("ssot-status for non-admin: " + nonAdmin.status);
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/admin/ssot-status?project=phase-an-boot-shop", {
    headers: { connection: "close", "x-api-key": admin.apiKey },
  });
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch (_) {}
  console.log("ssot-status for admin: " + res.status);
  console.log("auto_ssot: " + (body.auto_ssot && body.auto_ssot.status) + " auto_generate=" + (body.auto_ssot && body.auto_ssot.auto_generate) + " missing=" + JSON.stringify(body.auto_ssot && body.auto_ssot.missing));
  console.log("project ssot: exists=" + (body.ssot && body.ssot.exists) + " size=" + (body.ssot && body.ssot.size) + " lines=" + (body.ssot && body.ssot.lines) + " hash=" + (body.ssot && body.ssot.hash));
  console.log("ssot-status leaks tmp path: " + (text.indexOf(TMP) !== -1));
  console.log("ssot-status leaks data dir: " + (text.indexOf(DATA_DIR) !== -1));
  console.log("ssot-status leaks model name: " + (text.indexOf(REAL_MODEL) !== -1));

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && healthBody.ok === true &&
    admin.ok && plain.ok &&
    noAuth.status === 401 &&
    nonAdmin.status === 403 &&
    res.status === 200 && body.ok === true &&
    body.auto_ssot && body.auto_ssot.status === "partial" &&
    body.auto_ssot.auto_generate === false &&
    JSON.stringify(body.auto_ssot.missing) === JSON.stringify(["scanProject", "buildTree", "generateSSOT", "refreshSSOT"]) &&
    body.ssot && body.ssot.exists === true &&
    body.ssot.size === Buffer.byteLength(SSOT_TEXT) &&
    body.ssot.lines === SSOT_TEXT.split("\n").length &&
    typeof body.ssot.hash === "string" && /^[0-9a-f]{16}$/.test(body.ssot.hash) &&
    text.indexOf(TMP) === -1 && text.indexOf(DATA_DIR) === -1 &&
    text.indexOf(REAL_MODEL) === -1;
  console.log(ok ? "LIVE_BOOT_AN_OK" : "LIVE_BOOT_AN_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AN_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
