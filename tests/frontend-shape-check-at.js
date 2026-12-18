// Frontend-shape check for Phase AT: proves the service routes the
// way a browser frontend reaches them — global fetch + FormData,
// multipart bodies, an API-key header. Boots the real gateway on
// PORT 5073 with a fresh temp DATA_DIR and a canned provider, runs
// the checks, and writes a plain-text transcript to the path given
// as argv[2] (default ./phase-at-frontend-log.txt). Exit 0 only when
// every expected status matches.
//
// Run: node tools/frontend-shape-check-at.js [log-path]
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5073;
const CANNED_PORT = 5187;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-at-fe-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-at-fe-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  REAL_MODEL,
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
const ALIAS = "team-sync";

const LOG_PATH = process.argv[2] || path.join(process.cwd(), "phase-at-frontend-log.txt");
const lines = [];
function log(s) {
  lines.push(s);
  console.log(s);
}

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const text = JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "ECHO", tool_calls: null }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + TEST_PORT + "/health");
      if (res.status === 200) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

async function run() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  const base = "http://127.0.0.1:" + TEST_PORT;
  log("frontend-shape check — Phase AT");
  log("gateway: " + base + " (fresh temp DATA_DIR, canned provider)");
  log("boot: " + ((await waitHealth(30000)) ? "health 200" : "HEALTH TIMEOUT"));
  const admin = state.auth.createUser({ name: "fe-admin", role: "admin" });
  const user = state.auth.createUser({ name: "fe-user", role: "user" });
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  let failures = 0;
  const expect = (name, got, want) => {
    const ok = got === want;
    if (!ok) failures += 1;
    log((ok ? "PASS" : "FAIL") + " — " + name + " (got " + got + ", want " + want + ")");
  };

  // 1. List services (admin) — the three groups, all empty at boot.
  let r = await fetch(base + "/api/admin/services", { headers: { "x-api-key": adminKey } });
  let b = await r.text();
  log("GET /api/admin/services -> " + r.status + " " + b.slice(0, 400));
  expect("services list 200", r.status, 200);

  // 2. FormData upload of a text file — exactly what a browser sends.
  const upForm = new FormData();
  upForm.append("file", new Blob(["hello from the frontend"], { type: "text/plain" }), "hello.txt");
  r = await fetch(base + "/api/chat/upload", { method: "POST", headers: { "x-api-key": userKey }, body: upForm });
  b = await r.text();
  log("POST /api/chat/upload (FormData text file) -> " + r.status + " " + b.slice(0, 300));
  expect("upload 200", r.status, 200);
  let upId = "";
  try { upId = JSON.parse(b).id || ""; } catch (_) { upId = ""; }

  // 3. Chat with the uploaded attachment.
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { "x-api-key": userKey, "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Say hello" }], attachments: [upId] }),
  });
  b = await r.text();
  log("POST /v1/chat/completions (attachment " + upId.slice(0, 12) + "...) -> " + r.status + " " + b.slice(0, 200));
  expect("chat with attachment 200", r.status, 200);

  // 4. Audio route as multipart (file + model field) — empty service.
  const audioForm = new FormData();
  audioForm.append("file", new Blob(["fake audio bytes"], { type: "audio/mpeg" }), "test.mp3");
  audioForm.append("model", ALIAS);
  r = await fetch(base + "/v1/audio/transcriptions", { method: "POST", headers: { "x-api-key": userKey }, body: audioForm });
  b = await r.text();
  log("POST /v1/audio/transcriptions (FormData audio + model) -> " + r.status + " " + b.slice(0, 300));
  expect("transcriptions empty-service 501", r.status, 501);

  // 5. Admin maps a model to audio; the route finds it (adapter 501).
  r = await fetch(base + "/api/admin/services/audio/models", {
    method: "POST",
    headers: { "x-api-key": adminKey, "content-type": "application/json" },
    body: JSON.stringify({ provider: "custom_1", model: REAL_MODEL }),
  });
  b = await r.text();
  log("POST /api/admin/services/audio/models -> " + r.status + " " + b.slice(0, 300));
  expect("admin map 200", r.status, 200);
  const audioForm2 = new FormData();
  audioForm2.append("file", new Blob(["fake audio bytes"], { type: "audio/mpeg" }), "test.mp3");
  audioForm2.append("model", ALIAS);
  r = await fetch(base + "/v1/audio/transcriptions", { method: "POST", headers: { "x-api-key": userKey }, body: audioForm2 });
  b = await r.text();
  log("POST /v1/audio/transcriptions (mapped model) -> " + r.status + " " + b.slice(0, 300));
  expect("transcriptions mapped-model 501 adapter", r.status, 501);

  // 6. Video route — empty service, direct message.
  r = await fetch(base + "/v1/video/generations", {
    method: "POST",
    headers: { "x-api-key": userKey, "content-type": "application/json" },
    body: JSON.stringify({ model: ALIAS, prompt: "a cat" }),
  });
  b = await r.text();
  log("POST /v1/video/generations -> " + r.status + " " + b.slice(0, 300));
  expect("video empty-service 501", r.status, 501);

  log("frontend-shape check: " + (failures === 0 ? "ALL PASS" : failures + " FAILURE(S)"));
  fs.writeFileSync(LOG_PATH, lines.join("\n") + "\n", "utf8");
  try { server.close(); } catch (_) { /* already closed */ }
  try { canned.close(); } catch (_) { /* already closed */ }
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => {
  console.error("frontend-shape check crashed: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
