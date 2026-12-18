// Tests for Phase Z (agent-call parsing, gap #39). Boots the real server
// on PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// proves the full path end to end: a model answer holding a
// [CALL:agent-id] marker is parsed, the named agent is called with ONLY
// the task, and the marker is replaced by that agent's reply — in chat
// and in mission. Also the per-turn cap, the unknown-agent failure
// (marker stays), and the alias-only rule (no real model name leaks).
// No provider key is set; the canned provider is keyless loopback.
//
// Run: node tests/test-phase-z.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5158;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-z-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-z-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-z-model";
const TARGET_ANSWER = "TARGET-ANSWER";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS = path.join(TMP, "mcp.sock");
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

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

async function post(route, key, payload, method) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: method || "POST",
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function get(route, key) {
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// The marker target: set after /api/agents loads (an agent other than
// the chat source, so the call is genuinely agent-to-agent).
let markerTarget = "code-guru";
const marker = (n) => "[CALL:" + markerTarget + "]TASK: call " + n + "[/CALL]";

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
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
      let parsed = {};
      try { parsed = JSON.parse(raw || "{}"); } catch (_) { parsed = {}; }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const userTexts = messages.filter((m) => m && m.role === "user").map((m) => String(m.content || ""));
      const lastUser = userTexts.length ? userTexts[userTexts.length - 1] : "";
      const firstUser = userTexts.length ? userTexts[0] : "";
      const hasToolResult = messages.some((m) => m && m.role === "tool");
      let content;
      let toolCalls = null;
      if (hasToolResult) {
        content = TARGET_ANSWER + " ok";
      } else if (lastUser.indexOf("TASK-TOOL") === 0) {
        // The delegated agent calls the dispatcher tool first; the
        // loop runs get_time and the next round answers.
        content = "";
        toolCalls = [{
          id: "call_tool_1", type: "function",
          function: { name: "dispatch_tool", arguments: JSON.stringify({ tool: "get_time", args: {} }) },
        }];
      } else if (lastUser.indexOf("TASK:") === 0) {
        content = TARGET_ANSWER + " ok";
      } else if (firstUser.indexOf("MANY-CALLS") !== -1) {
        content = "Four calls: " + marker(1) + " " + marker(2) + " " + marker(3) + " " + marker(4);
      } else if (firstUser.indexOf("BAD-AGENT") !== -1) {
        content = "Bad call: [CALL:no-such-agent]TASK: x[/CALL] end.";
      } else if (firstUser.indexOf("TOOL-TEST") !== -1) {
        content = "Plan ready. [CALL:" + markerTarget + "]TASK-TOOL: what time is it?[/CALL] done.";
      } else {
        content = "Plan ready. " + marker(1) + " done.";
      }
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: parsed.model || REAL_MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content, tool_calls: toolCalls },
          finish_reason: toolCalls ? "tool_calls" : "stop",
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await get("/health", "");
    if (res.status === 200 && res.body && res.body.ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function chatAnswer(body) {
  return body && body.choices && body.choices[0] && body.choices[0].message
    ? body.choices[0].message.content : "";
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phasez-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;

  const agents = await get("/api/agents", adminKey);
  check("agents list loads", agents.status === 200 && Array.isArray(agents.body.agents) && agents.body.agents.length >= 2);
  const source = agents.body.agents[0];
  const target = agents.body.agents[1];
  markerTarget = target.id;

  // ── Chat: one marker → parsed → executed → replaced ──
  const chat1 = await post("/v1/chat/completions", adminKey, {
    agentId: source.id,
    messages: [{ role: "user", content: "MARKER-TEST please plan the deploy" }],
    stream: false,
  });
  const answer1 = chatAnswer(chat1.body);
  check("chat marker test is 200", chat1.status === 200);
  check("chat answer holds the target agent reply", typeof answer1 === "string" && answer1.indexOf(TARGET_ANSWER) !== -1);
  check("chat answer holds no marker", typeof answer1 === "string" && answer1.indexOf("[CALL:") === -1);
  check("chat answer names the replying agent", typeof answer1 === "string" && answer1.indexOf("[Reply from " + target.name + "]") !== -1);
  check("chat answer has no real model name (alias only)", typeof answer1 === "string" && answer1.indexOf(REAL_MODEL) === -1);
  check("chat model field is the alias, not the real name", chat1.body.model && chat1.body.model !== REAL_MODEL);
  check("chat agentCalls records one successful call",
    chat1.body.agentCalls && Array.isArray(chat1.body.agentCalls.calls) &&
    chat1.body.agentCalls.calls.length === 1 &&
    chat1.body.agentCalls.calls[0].ok === true &&
    chat1.body.agentCalls.calls[0].targetAgent === target.id);
  check("chat agentCalls has no stop", chat1.body.agentCalls && chat1.body.agentCalls.stopped === null);
  check("chat callsUsed counts the agent call", typeof chat1.body.callsUsed === "number" && chat1.body.callsUsed >= 2);

  // ── Chat: the delegated agent uses the dispatcher tool (get_time)
  // through the tool loop, then answers ──
  const chatTool = await post("/v1/chat/completions", adminKey, {
    agentId: source.id,
    messages: [{ role: "user", content: "TOOL-TEST please plan the deploy" }],
    stream: false,
  });
  const answerTool = chatAnswer(chatTool.body);
  check("chat tool test is 200", chatTool.status === 200);
  check("chat tool answer holds the target agent reply", typeof answerTool === "string" && answerTool.indexOf(TARGET_ANSWER) !== -1);
  check("chat tool answer holds no marker", typeof answerTool === "string" && answerTool.indexOf("[CALL:") === -1);
  check("chat tool agentCalls records one successful call",
    chatTool.body.agentCalls && Array.isArray(chatTool.body.agentCalls.calls) &&
    chatTool.body.agentCalls.calls.length === 1 &&
    chatTool.body.agentCalls.calls[0].ok === true &&
    chatTool.body.agentCalls.calls[0].targetAgent === target.id);
  check("chat tool callsUsed counts both rounds", typeof chatTool.body.callsUsed === "number" && chatTool.body.callsUsed >= 3);

  // ── Chat: four markers → per-turn cap (3) stops the fourth ──
  const chatMany = await post("/v1/chat/completions", adminKey, {
    agentId: source.id,
    messages: [{ role: "user", content: "MANY-CALLS please plan the deploy" }],
    stream: false,
  });
  const answerMany = chatAnswer(chatMany.body);
  check("chat many-calls test is 200", chatMany.status === 200);
  check("chat cap resolves three calls", (answerMany.match(/TARGET-ANSWER/g) || []).length === 3);
  check("chat cap leaves the fourth marker", typeof answerMany === "string" && answerMany.indexOf(marker(4)) !== -1);
  check("chat cap stops with agent-call-cap",
    chatMany.body.agentCalls && chatMany.body.agentCalls.stopped === "agent-call-cap" &&
    chatMany.body.agentCalls.calls.length === 3);

  // ── Chat: unknown agent → marker stays, failure recorded ──
  const chatBad = await post("/v1/chat/completions", adminKey, {
    agentId: source.id,
    messages: [{ role: "user", content: "BAD-AGENT please plan the deploy" }],
    stream: false,
  });
  const answerBad = chatAnswer(chatBad.body);
  check("chat bad-agent test is 200", chatBad.status === 200);
  check("chat unknown-agent marker stays", typeof answerBad === "string" && answerBad.indexOf("[CALL:no-such-agent]") !== -1);
  check("chat unknown-agent failure recorded",
    chatBad.body.agentCalls && chatBad.body.agentCalls.calls.length === 1 &&
    chatBad.body.agentCalls.calls[0].ok === false &&
    chatBad.body.agentCalls.calls[0].reason === "unknown-agent");
  check("chat unknown-agent has no stop", chatBad.body.agentCalls && chatBad.body.agentCalls.stopped === null);

  // ── Mission: the combiner's final marker resolves the same way ──
  const mission = await post("/v1/mission", adminKey, { input: "MISSION-MARKER plan the deploy" });
  check("mission marker test is 200", mission.status === 200);
  const final = mission.body && typeof mission.body.final === "string" ? mission.body.final : "";
  check("mission final holds the target agent reply", final.indexOf(TARGET_ANSWER) !== -1);
  check("mission final holds no marker", final.indexOf("[CALL:") === -1);
  check("mission final has no real model name", final.indexOf(REAL_MODEL) === -1);
  check("mission agentCalls records one successful call",
    mission.body.agentCalls && Array.isArray(mission.body.agentCalls.calls) &&
    mission.body.agentCalls.calls.length === 1 &&
    mission.body.agentCalls.calls[0].ok === true &&
    mission.body.agentCalls.calls[0].targetAgent === target.id);
  check("mission callsUsed counts the agent call", typeof mission.body.callsUsed === "number" && mission.body.callsUsed >= 2);

  server.close();
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_Z_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_Z_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_Z_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
