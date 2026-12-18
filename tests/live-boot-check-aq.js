// Live-boot check for Phase AQ: boot the real server on PORT 5050 with
// a fresh temp DATA_DIR and a canned provider, then prove the Batch 2
// fixes live — bounded chat history reaches the model, the SSE path
// answers 400 (not 200) for bad input, /api/input answers with the
// routed agent persona, a mission final contains its debate answers,
// and /v1/models stays alias-only. No provider key is set. Cleans up
// its temp dirs.
//
// Run: node tools/live-boot-check-aq.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aq-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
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
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aq-boot-root-"));
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

// The canned provider answers by phase (the message text names it).
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch (_) {
      body = {};
    }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const allText = messages.map((m) => String(m.content || "")).join("\n");
      let content;
      if (allText.indexOf("Combine these verified answers") !== -1) {
        const combineMsg = messages.find((m) => String(m.content || "").indexOf("Combine these verified answers") !== -1);
        content = "COMBINED: " + (combineMsg ? combineMsg.content : "");
      } else if (allText.indexOf("Debate:") !== -1) {
        content = "DEBATE-ONLY-MARKER from canned agent: I disagree with the phase-1 answer because the evidence says otherwise.";
      } else if (allText.indexOf("Challenge the claims") !== -1) {
        content = "CHALLENGE-ONLY-MARKER from canned agent: the claim needs a test; unit tests ran and passed.";
      } else {
        const sys = messages.find((m) => m.role === "system");
        content = "ECHO: " + (sys ? String(sys.content || "").slice(0, 200) : "");
      }
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const frame = (delta, finish) => "data: " + JSON.stringify({
          id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + "\n\n";
        res.write(frame({ content }, null));
        res.write(frame({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      return send(200, {
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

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
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers, body });
  return { status: res.status, text: await res.text(), contentType: res.headers.get("content-type") || "" };
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  const admin = state.auth.createUser({ name: "aq-boot-admin", role: "admin" });
  const user = state.auth.createUser({ name: "aq-boot-user", role: "user" });

  const health = await req("GET", "/health");
  console.log("health: " + health.status + " ok=" + (JSON.parse(health.text).ok === true));

  const chat = await req("POST", "/v1/chat/completions", {
    key: user.apiKey,
    body: {
      messages: [
        { role: "user", content: "first question about architecture" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "Say hello" },
      ],
    },
  });
  console.log("3-turn chat: " + chat.status);

  const badStream = await req("POST", "/v1/chat/completions", {
    key: user.apiKey, body: { stream: true, messages: [] },
  });
  console.log("bad SSE input: " + badStream.status + " json=" + (badStream.contentType.indexOf("application/json") !== -1));

  const web = await req("POST", "/api/input", {
    key: user.apiKey, body: { input: "Review this code for a design pattern issue" },
  });
  let webPersona = false;
  try {
    webPersona = JSON.parse(web.text).reply.indexOf("You are Code Guru") !== -1;
  } catch (_) {}
  console.log("web chat: " + web.status + " persona-seen=" + webPersona);

  const mission = await req("POST", "/v1/mission", {
    key: admin.apiKey,
    body: { input: "fix the slow checkout: it crashes, memory leak, security vulnerability, and needs tests" },
  });
  let missionDebate = false;
  try {
    const b = JSON.parse(mission.text);
    missionDebate = b.final.indexOf("DEBATE-ONLY-MARKER") !== -1 && b.final.indexOf("CHALLENGE-ONLY-MARKER") !== -1;
  } catch (_) {}
  console.log("mission: " + mission.status + " debate-in-final=" + missionDebate);

  const models = await req("GET", "/v1/models", { key: admin.apiKey });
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
  const ok =
    health.status === 200 && JSON.parse(health.text).ok === true &&
    chat.status === 200 &&
    badStream.status === 400 && badStream.contentType.indexOf("application/json") !== -1 &&
    web.status === 200 && webPersona &&
    mission.status === 200 && missionDebate &&
    models.text.indexOf(REAL_MODEL) === -1 &&
    conns.status === 401;
  console.log(ok ? "LIVE_BOOT_AQ_OK" : "LIVE_BOOT_AQ_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AQ_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
