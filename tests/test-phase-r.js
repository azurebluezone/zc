// Tests for Phase R (the context pack — the tray). Boots the real server
// on a test port with a fresh temp DATA_DIR and a canned provider (a local
// HTTP server that answers like OpenAI). The served model is
// "nvidia/nemotron-3.5-bolt-e4b" (alias "code-arch", persona code-guru).
// The canned provider records the system prompt of each request, so the
// test can prove the context pack (SSOT + syllabus + agent memory) was
// injected — and that it is NOT injected when no project is set.
// A project is created with an SSOT + a syllabus (unique marker strings).
//
// Run: node tests/test-phase-r.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5130;
const CANNED_PORT = 5131;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-r-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const CODE_INPUT = "Review this code for a design pattern issue";
const CODE_ANSWER = "This code has a design pattern issue, and I am " + REAL_MODEL + ".";
const CODE_EXPECTED = "This code has a design pattern issue, and I am code-arch.";
const SSOT_MARKER = "PHASE-R-SSOT-SHOES-500-TAKA";
const SYLLABUS_MARKER = "PHASE-R-SYLLABUS-NEVER-INVENT-PRICE";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
].join(",");

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

async function get(route, key) {
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function post(route, key, payload) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// The system prompt the canned provider last saw (messages[0].content).
let lastSystemPrompt = "";

// The canned provider: answers like OpenAI (JSON) and records the system
// prompt, so the test can prove what the model was sent.
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const first = Array.isArray(body.messages) && body.messages[0];
    lastSystemPrompt = first && first.role === "system" ? String(first.content || "") : "";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: CODE_ANSWER },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phaser-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaser-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  const userId = user.user.id;

  // ── A project with an SSOT + a syllabus (#29/#34).
  const proj = await state.workingDir.createProject({ name: "phase-r-shop" });
  check("project created", fs.existsSync(proj.workingDir));
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_MARKER + "\nThe shop sells shoes. Price is 500 taka.\n", "utf8");
  fs.writeFileSync(wsPaths.syllabus, "# Syllabus\n" + SYLLABUS_MARKER + "\nRule 1: never invent a price.\n", "utf8");

  // ── Chat WITH a project: the context pack is injected (#34).
  const chat1 = await post("/v1/chat/completions", userKey, {
    project: "phase-r-shop",
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("chat with project status 200", chat1.status === 200);
  check("chat answer is stripped", chat1.body.choices && chat1.body.choices[0].message.content === CODE_EXPECTED);
  check("chat model is the alias", chat1.body.model === ALIAS);
  check("system prompt has the SSOT", lastSystemPrompt.includes(SSOT_MARKER));
  check("system prompt has the syllabus", lastSystemPrompt.includes(SYLLABUS_MARKER));
  check("system prompt still has the persona", lastSystemPrompt.includes("code-guru") || lastSystemPrompt.includes("Code"));
  check("system prompt never carries the real name", !lastSystemPrompt.includes(REAL_MODEL));
  // The agent memory was saved (layer 3, #32) — the DB row exists.
  const memRow = state.db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ?").get("code-guru");
  check("agent memory row saved", !!memRow);
  const memEntries = memRow ? JSON.parse(memRow.entries) : [];
  check("agent memory has the first turn", memEntries.length === 1 && memEntries[0].input === CODE_INPUT && memEntries[0].answer === CODE_EXPECTED);

  // ── A second chat (same project, same user): the agent memory is now
  // loaded into the system prompt (layer 3).
  const chat2 = await post("/v1/chat/completions", userKey, {
    project: "phase-r-shop",
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("second chat status 200", chat2.status === 200);
  check("second system prompt still has the SSOT", lastSystemPrompt.includes(SSOT_MARKER));
  check("second system prompt has the agent memory", lastSystemPrompt.includes("AGENT MEMORY") && lastSystemPrompt.includes(CODE_INPUT));
  check("agent memory grew to 2 turns", JSON.parse(state.db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ?").get("code-guru").entries).length === 2);

  // ── Chat WITHOUT a project: no context pack (the old behavior).
  const chatNoProj = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("chat without project status 200", chatNoProj.status === 200);
  check("no-project system prompt has no SSOT", !lastSystemPrompt.includes(SSOT_MARKER));
  check("no-project system prompt has no syllabus", !lastSystemPrompt.includes(SYLLABUS_MARKER));
  check("no-project system prompt has no agent memory", !lastSystemPrompt.includes("AGENT MEMORY"));

  // ── Client list persistence (#33): the heartbeat was recorded on every
  // authenticated request, and the file exists in the data dir.
  check("clients.json exists in the data dir", fs.existsSync(path.join(DATA_DIR, "clients.json")));
  const clients = await get("/api/clients", userKey);
  check("clients status 200", clients.status === 200);
  const me = (clients.body.clients || []).find((c) => c.client_id === userId);
  check("the user is in the client list", !!me);
  check("the client list has a last_seen", !!me && typeof me.last_seen === "string" && me.last_seen.length > 0);
  const persisted = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "clients.json"), "utf8"));
  check("clients.json has the user", Array.isArray(persisted) && persisted.some((c) => c.id === userId));
  check("clients need auth", (await get("/api/clients")).status === 401);

  // ── The SSOT/syllabus routes still read the same files (no regression).
  // The SSOT route returns readTextCached's {text, truncated} shape.
  const ssot = await get("/api/ssot?project=phase-r-shop", userKey);
  check("ssot route reads the project SSOT", ssot.status === 200 && ssot.body.ssot && typeof ssot.body.ssot.text === "string" && ssot.body.ssot.text.includes(SSOT_MARKER));
  const syllabus = await get("/api/syllabus?project=phase-r-shop", userKey);
  check("syllabus route reads the project syllabus", syllabus.status === 200 && syllabus.body.syllabus && syllabus.body.syllabus.includes(SYLLABUS_MARKER));

  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_R_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_R_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_R_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
