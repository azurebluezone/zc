// Tests for Phase Q (usage tracking + admin observability). Boots the real
// server on a test port with a fresh temp DATA_DIR and a canned provider
// (a local HTTP server that answers like OpenAI). The served model is
// "nvidia/nemotron-3.5-bolt-e4b" (alias "code-arch", persona code-guru).
// The canned provider returns usage (prompt_tokens 1, completion_tokens 1)
// so token tracking is tested, and records the tools array of each request
// so the tool on/off store is tested (a disabled tool is not offered).
//
// Run: node tests/test-phase-q.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5120;
const CANNED_PORT = 5121;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-q-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const FINAL_ANSWER = "The time is now, and I am " + REAL_MODEL + ".";
const FINAL_EXPECTED = "The time is now, and I am code-arch.";
const CODE_INPUT = "Review this code for a design pattern issue";
const CODE_ANSWER = "This code has a design pattern issue, and I am " + REAL_MODEL + ".";
const CODE_EXPECTED = "This code has a design pattern issue, and I am code-arch.";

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

// The tools array the canned provider last saw (the dispatcher tool's
// description lists the allowed tools, so a disabled tool shows up here).
let lastTools = null;

// The canned provider: answers like OpenAI (JSON).
// - a tool message in the history: the final answer (after the tool ran).
// - TRIGGER-TOOL: a get_time tool call.
// - otherwise: the code answer.
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    lastTools = Array.isArray(body.tools) ? body.tools : null;
    const text = JSON.stringify(body);
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === "tool");
    const wantsTool = text.includes("TRIGGER-TOOL") && !hasToolResult;
    res.writeHead(200, { "content-type": "application/json" });
    if (wantsTool) {
      res.end(JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: hasToolResult ? FINAL_ANSWER : CODE_ANSWER },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

function dispatcherDescription() {
  // The model sees ONE dispatcher tool; its description lists the tools.
  if (!Array.isArray(lastTools) || lastTools.length === 0) return "";
  const fn = lastTools[0] && lastTools[0].function;
  return (fn && typeof fn.description === "string") ? fn.description : "";
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phaseq-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseq-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  const userId = user.user.id;

  // ── Admin stats + tools are admin-only (#92/#95).
  const statsEmpty = await get("/api/admin/stats", adminKey);
  check("admin stats status 200", statsEmpty.status === 200);
  check("admin stats starts empty", statsEmpty.body.ok === true && statsEmpty.body.totals.requests === 0);
  check("admin stats forbidden for a regular user", (await get("/api/admin/stats", userKey)).status === 403);
  check("admin stats needs auth", (await get("/api/admin/stats")).status === 401);
  const toolsEmpty = await get("/api/admin/tools", adminKey);
  check("admin tools status 200", toolsEmpty.status === 200);
  check("admin tools lists the builtins", toolsEmpty.body.ok === true && Array.isArray(toolsEmpty.body.tools));
  const toolNames = (toolsEmpty.body.tools || []).map((t) => t.name);
  check("admin tools has get_time + calculate", toolNames.includes("get_time") && toolNames.includes("calculate"));
  check("admin tools are enabled by default", (toolsEmpty.body.tools || []).every((t) => t.enabled === true));
  check("admin tools start with zero calls", (toolsEmpty.body.tools || []).every((t) => t.calls === 0));
  check("admin tools forbidden for a regular user", (await get("/api/admin/tools", userKey)).status === 403);
  check("admin rate-limits status 200 (Phase N)", (await get("/api/admin/rate-limits", adminKey)).status === 200);
  check("admin rate-limits forbidden for a regular user", (await get("/api/admin/rate-limits", userKey)).status === 403);

  // ── One chat call records usage (#22): model + agent + provider + request.
  const chat = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("chat status 200", chat.status === 200);
  check("chat answer is stripped", chat.body.choices && chat.body.choices[0].message.content === CODE_EXPECTED);
  check("chat model is the alias", chat.body.model === ALIAS);
  const stats = await get("/api/admin/stats", adminKey);
  check("stats totals requests 1", stats.body.totals.requests === 1);
  check("stats totals tokens 1 + 1", stats.body.totals.tokensIn === 1 && stats.body.totals.tokensOut === 1);
  // Phase AO: the stats rows carry the model ALIAS now, never the
  // real name — the row is found by alias, and the whole body is
  // checked clean below.
  const modelRow = (stats.body.models || []).find((m) => m.model === ALIAS);
  check("model stats recorded", !!modelRow && modelRow.calls === 1 && modelRow.tokens_in === 1 && modelRow.tokens_out === 1);
  check("stats body carries no real model name", !JSON.stringify(stats.body).includes(REAL_MODEL));
  const agentRow = (stats.body.agents || []).find((a) => a.agent === "code-guru");
  check("agent stats recorded", !!agentRow && agentRow.calls === 1);
  const providerRow = (stats.body.providers || []).find((p) => p.provider === "custom_1");
  check("provider stats recorded", !!providerRow && providerRow.calls === 1 && providerRow.errors === 0);
  const reqRow = (stats.body.recentRequests || [])[0];
  check("request log recorded", !!reqRow && reqRow.route === "chat" && reqRow.status === "ok" && reqRow.agent === "code-guru" && reqRow.user_id === userId);
  check("session log recorded", Array.isArray(stats.body.recentSessions) && stats.body.recentSessions.some((s) => s.user_id === userId && s.route === "chat"));
  // The rows are really in the DB (not just the endpoint's shape).
  check("DB model_stats row", state.db.prepare("SELECT calls FROM model_stats WHERE model = ?").get(REAL_MODEL).calls === 1);
  check("DB request_log row", state.db.prepare("SELECT COUNT(*) AS n FROM request_log").get().n === 1);

  // ── A tool call records tool stats (#22).
  const toolChat = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }],
    stream: false,
  });
  check("tool chat status 200", toolChat.status === 200);
  check("tool chat final answer is stripped", toolChat.body.choices && toolChat.body.choices[0].message.content === FINAL_EXPECTED);
  const toolsAfter = await get("/api/admin/tools", adminKey);
  const getTime = (toolsAfter.body.tools || []).find((t) => t.name === "get_time");
  check("tool stats recorded (get_time calls 1)", !!getTime && getTime.calls === 1 && getTime.errors === 0);
  check("DB tool_stats row", state.db.prepare("SELECT calls FROM tool_stats WHERE tool = ?").get("get_time").calls === 1);
  check("dispatcher offered both tools", dispatcherDescription().includes("get_time") && dispatcherDescription().includes("calculate"));

  // ── POST /api/admin/tools (#93): disable get_time, and the model is no
  // longer offered it (the dispatcher description loses it). A tool call
  // for it is then rejected (unknown-tool) and recorded as an error.
  const off = await post("/api/admin/tools", adminKey, { tool: "get_time", enabled: false });
  check("disable tool status 200", off.status === 200 && off.body.ok === true && off.body.enabled === false);
  const toolsOff = await get("/api/admin/tools", adminKey);
  const getTimeOff = (toolsOff.body.tools || []).find((t) => t.name === "get_time");
  check("get_time is now disabled", !!getTimeOff && getTimeOff.enabled === false);
  check("calculate stays enabled", (toolsOff.body.tools || []).find((t) => t.name === "calculate").enabled === true);
  check("disable tool forbidden for a regular user", (await post("/api/admin/tools", userKey, { tool: "get_time", enabled: false })).status === 403);
  check("disable tool rejects an unknown tool", (await post("/api/admin/tools", adminKey, { tool: "no-such-tool", enabled: false })).status === 400);
  check("disable tool rejects a missing enabled", (await post("/api/admin/tools", adminKey, { tool: "get_time" })).status === 400);
  const disabledChat = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }],
    stream: false,
  });
  check("disabled-tool chat still returns 200", disabledChat.status === 200);
  check("disabled-tool chat final answer is stripped", disabledChat.body.choices && disabledChat.body.choices[0].message.content === FINAL_EXPECTED);
  check("dispatcher no longer offers get_time", !dispatcherDescription().includes("get_time") && dispatcherDescription().includes("calculate"));
  const toolsDisabled = await get("/api/admin/tools", adminKey);
  const getTimeDisabled = (toolsDisabled.body.tools || []).find((t) => t.name === "get_time");
  check("disabled tool call recorded as an error", !!getTimeDisabled && getTimeDisabled.calls === 2 && getTimeDisabled.errors === 1);
  // Re-enable it, so the gateway is left in its normal state.
  const on = await post("/api/admin/tools", adminKey, { tool: "get_time", enabled: true });
  check("re-enable tool status 200", on.status === 200 && on.body.enabled === true);
  check("get_time is enabled again", (await get("/api/admin/tools", adminKey)).body.tools.find((t) => t.name === "get_time").enabled === true);

  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_Q_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_Q_OK");
  }
}

mainTest().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
