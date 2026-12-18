// Live-boot check for the VERIFY-E2E pass (2026-12-06): boot the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned provider,
// prove /health is ok, /v1/models is alias-only, and an unauthenticated
// request is 401. No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-verify.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5162;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-verify-boot-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;

const { main, state } = require("../api");

const canned = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  }));
});

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  const admin = state.auth.createUser({ name: "boot-admin", role: "admin" });
  const key = admin.apiKey;

  const healthRes = await fetch("http://127.0.0.1:" + TEST_PORT + "/health");
  const health = await healthRes.json();
  console.log("health: " + healthRes.status + " ok=" + health.ok + " servedModels=" + health.servedModels + " agents=" + health.agents);
  const noAuth = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/agents");
  console.log("no-auth /api/agents: " + noAuth.status);
  const modelsRes = await fetch("http://127.0.0.1:" + TEST_PORT + "/v1/models", { headers: { "x-api-key": key } });
  const modelsText = await modelsRes.text();
  console.log("models: " + modelsRes.status + " raw=" + modelsText);
  const modelsOk = modelsRes.status === 200 && modelsText.includes(ALIAS) && !modelsText.includes(REAL_MODEL);
  console.log("models alias-only: " + modelsOk);

  const good = healthRes.status === 200 && health.ok === true &&
    Number.isInteger(health.servedModels) && health.servedModels > 0 &&
    noAuth.status === 401 && modelsOk;
  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(good ? "LIVE_BOOT_VERIFY_OK" : "LIVE_BOOT_VERIFY_FAILED");
  if (!good) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_VERIFY_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
