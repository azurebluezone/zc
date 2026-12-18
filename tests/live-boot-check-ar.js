// Live-boot check for Phase AR: boot the real server on PORT 5050 with
// a fresh temp DATA_DIR and a canned provider, then prove the Batch 3
// fixes live — trust headers on every response with no owner name,
// the retention step runs at boot (24h interval), /api/connect
// write_file refuses a real model name but accepts a clean write, the
// connect chat system prompt stays inside the 6000 budget with all
// layers full, and /v1/models stays alias-only. No provider key is
// set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ar.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ar-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
// The project dir must sit under DATA_DIR/projects/<slug>: the
// working-dir manager resolves a slug only to a directory that exists
// under its root (an mkdtemp dir elsewhere never resolves — the
// handshake would answer 404 project-not-found). Same pattern as the
// AR test (DATA_DIR/projects/ar-proj).
const PROJECT_DIR = path.join(DATA_DIR, "projects", "ar-boot-proj");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ar-boot-root-"));
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
// Phase AR (D-23): UDS_OPENAI is deliberately NOT set — the env loader
// must not need the dead key.
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

// Plain http.request, not fetch: the VM sets NODE_USE_ENV_PROXY=1 and
// the egress proxy rejects non-standard localhost ports, so fetch fails
// here with "bad port" even though the server is up.
async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  let body = undefined;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: TEST_PORT, path: route, method, headers },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      },
    );
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

// The canned provider echoes the system prompt it was sent, so the
// check can measure exactly what the gateway sent the model.
let lastSystemPrompt = "";
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch (_) {
      body = {};
    }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const sys = (body.messages || []).find((m) => m.role === "system");
      lastSystemPrompt = sys && sys.content ? sys.content : "";
      const content = lastSystemPrompt ? "SYS-ECHO: " + lastSystemPrompt : "hello";
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  // Capture the boot log: the retention step must run at boot.
  const bootLines = [];
  const origLog = console.log;
  console.log = (...a) => {
    bootLines.push(a.join(" "));
    origLog(...a);
  };
  const server = await main();
  console.log = origLog;
  const retentionRan = bootLines.some((l) => l.indexOf("retention") !== -1 && l.indexOf("interval=24h") !== -1);
  console.log("retention step at boot: " + retentionRan);

  const admin = state.auth.createUser({ name: "ar-boot-admin", role: "admin" });
  const user = state.auth.createUser({ name: "ar-boot-user", role: "user" });

  const health = await req("GET", "/health");
  const trustHeaders = ["x-zombiecoder-version", "x-zombiecoder-server", "x-content-type-options", "strict-transport-security"];
  const headersPresent = trustHeaders.every((h) => health.headers[h] !== undefined);
  const ownerInHeaders = Object.values(health.headers).some(
    (v) => String(Array.isArray(v) ? v.join(" ") : v).indexOf("Sahon") !== -1,
  );
  console.log("health: " + health.status + " ok=" + (parse(health.text).ok === true));
  console.log("trust headers present: " + headersPresent + " owner-in-headers: " + ownerInHeaders);

  const wsPaths = ensureWorkspacePaths(PROJECT_DIR);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  const handshake = await req("POST", "/api/connect", {
    key: admin.apiKey,
    body: { action: "handshake", project: "ar-boot-proj" },
  });
  const sessionId = parse(handshake.text).session_id || "";
  console.log("connect handshake: " + handshake.status + " session=" + (sessionId.length > 0));

  const leakWrite = await req("POST", "/api/connect", {
    key: admin.apiKey,
    body: {
      action: "write_file", session_id: sessionId, path: "leak-test.txt",
      content: "the model is " + REAL_MODEL + " do not copy",
    },
  });
  console.log("leak write_file: " + leakWrite.status + " " + (parse(leakWrite.text).error || ""));

  const cleanWrite = await req("POST", "/api/connect", {
    key: admin.apiKey,
    body: {
      action: "write_file", session_id: sessionId, path: "clean-test.txt",
      content: "AR-BOOT-CLEAN hello world",
    },
  });
  console.log("clean write_file: " + cleanWrite.status);

  // D-22 live: all three layers full, the prompt must stay in budget.
  fs.writeFileSync(wsPaths.ssot, "AR-BOOT-SSOT " + "s".repeat(3000), "utf8");
  fs.writeFileSync(wsPaths.syllabus, "AR-BOOT-SYLLABUS " + "y".repeat(3000), "utf8");
  for (let i = 0; i < 10; i++) {
    state.contextPack.saveAgentMemory("code-guru", sessionId, {
      input: "ar-boot-mem-in-" + i + " " + "i".repeat(240),
      answer: "ar-boot-mem-an-" + i + " " + "a".repeat(240),
      projectDir: PROJECT_DIR,
    });
  }
  const chat = await req("POST", "/api/connect", {
    key: admin.apiKey,
    body: {
      action: "chat", session_id: sessionId, agentId: "code-guru",
      messages: [{ role: "user", content: "Say hello" }],
    },
  });
  console.log("connect chat: " + chat.status + " prompt-chars=" + lastSystemPrompt.length + " persona-seen=" + (lastSystemPrompt.indexOf("Code Guru") !== -1));

  const models = await req("GET", "/v1/models", { key: user.apiKey });
  console.log("models alias-only: " + (models.text.indexOf(REAL_MODEL) === -1));
  const conns = await req("GET", "/api/admin/mcp-connections");
  console.log("mcp-connections without auth: " + conns.status);

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  const ok =
    retentionRan &&
    health.status === 200 && parse(health.text).ok === true &&
    headersPresent && !ownerInHeaders &&
    handshake.status === 200 && sessionId.length > 0 &&
    leakWrite.status === 403 && parse(leakWrite.text).error === "content-refused" &&
    cleanWrite.status === 200 &&
    chat.status === 200 && lastSystemPrompt.length > 0 && lastSystemPrompt.length <= 6000 &&
    lastSystemPrompt.indexOf("Code Guru") !== -1 &&
    models.text.indexOf(REAL_MODEL) === -1 &&
    conns.status === 401;
  console.log(ok ? "LIVE_BOOT_AR_OK" : "LIVE_BOOT_AR_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AR_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
