// Tests for Phase P (streaming SSE + POST routes). Boots the real server
// on a test port with a fresh temp DATA_DIR and a canned STREAMING
// provider (a local HTTP server that answers like OpenAI, SSE when
// stream:true). The served model is "nvidia/nemotron-3.5-bolt-e4b"
// (alias "code-arch", persona code-guru). The canned answer names the
// real model — split across two tokens, so the holdback strip is tested.
//
// Run: node tests/test-phase-p.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5110;
const CANNED_PORT = 5111;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-p-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const SECRET = "sk-secret-123-should-never-leave";
// The real name is split across two tokens (holdback test).
const STREAM_TOKENS = ["Hello, ", "I am nvidia/nemotron-3.5-bolt", "-e4b, ", "the code-arch model."];
const STREAM_EXPECTED = "Hello, I am code-arch, the code-arch model.";
const FINAL_ANSWER = "The time is now, and I am " + REAL_MODEL + ".";
const FINAL_EXPECTED = "The time is now, and I am code-arch.";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
// Serve every persona's real model, so any routed agent resolves (the
// canned provider answers for all of them — it ignores the model field).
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

// Read an SSE stream to the end and split it into events
// ({event, data}) plus the raw text.
async function postStream(route, key, payload) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  const events = [];
  let currentEvent = "message";
  for (const block of raw.split("\n\n")) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    for (const line of lines) {
      if (line.startsWith("event: ")) currentEvent = line.slice(7).trim();
      else if (line.startsWith("data: ")) events.push({ event: currentEvent, data: line.slice(6) });
    }
    currentEvent = "message";
  }
  return { status: res.status, contentType: res.headers.get("content-type"), raw, events };
}

function chunkText(events) {
  // Concatenate the delta.content of every chat.completion.chunk.
  let text = "";
  for (const e of events) {
    if (e.event !== "message" || e.data === "[DONE]") continue;
    try {
      const obj = JSON.parse(e.data);
      const delta = obj.choices && obj.choices[0] && obj.choices[0].delta;
      if (delta && typeof delta.content === "string") text += delta.content;
    } catch (_) { /* not a chunk */ }
  }
  return text;
}

// The canned provider: answers like OpenAI, SSE when stream:true.
// - TRIGGER-PROVIDER-ERROR: a 401 carrying a secret (M1).
// - a tool message in the history: the final answer (after the tool ran).
// - TRIGGER-TOOL: a get_time tool call (stream or JSON).
// - otherwise: the streaming answer (split real name) / JSON answer.
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const text = JSON.stringify(body);
    if (text.includes("TRIGGER-PROVIDER-ERROR")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key " + SECRET, type: "auth" } }));
      return;
    }
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === "tool");
    const wantsTool = text.includes("TRIGGER-TOOL") && !hasToolResult;
    if (body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const frame = (delta, finish) => "data: " + JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n";
      if (wantsTool) {
        res.write(frame({
          role: "assistant", content: "",
          tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }],
        }, null));
        res.write(frame({}, "tool_calls"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const tokens = hasToolResult ? [FINAL_ANSWER] : STREAM_TOKENS;
      for (const token of tokens) {
        res.write(frame({ content: token }, null));
      }
      res.write(frame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (wantsTool) {
      res.end(JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: hasToolResult ? FINAL_ANSWER : STREAM_TOKENS.join("") },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phasep-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phasep-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  const proj = await state.workingDir.createProject({ name: "phase-p-test" });
  check("project created", fs.existsSync(proj.workingDir));

  // ── Streaming: tokens arrive, the real name is stripped (split across
  // two tokens), the model is the alias, verification + [DONE] follow.
  // The input routes to code-guru (its model is the canned one).
  const CODE_INPUT = "Review this code for a design pattern issue";
  const stream = await postStream("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: true,
  });
  check("stream status 200", stream.status === 200);
  check("stream content-type is SSE", (stream.contentType || "").includes("text/event-stream"));
  check("stream content is the stripped answer", chunkText(stream.events) === STREAM_EXPECTED);
  check("stream never carries the real name", !stream.raw.includes(REAL_MODEL));
  check("stream never carries the secret", !stream.raw.includes(SECRET));
  const streamModels = stream.events
    .filter((e) => e.data !== "[DONE]" && e.event === "message")
    .map((e) => { try { return JSON.parse(e.data).model; } catch (_) { return null; } })
    .filter(Boolean);
  check("stream model field is the alias", streamModels.length > 0 && streamModels.every((m) => m === ALIAS));
  const verifyEvent = stream.events.find((e) => e.event === "verification");
  check("stream carries a verification event", !!verifyEvent);
  if (verifyEvent) {
    const v = JSON.parse(verifyEvent.data);
    check("verification is an object with a score", typeof v.score === "number");
  }
  check("stream ends with [DONE]", stream.events.some((e) => e.data === "[DONE]"));

  // ── Streaming + tool: the loop runs get_time, the final answer streams.
  const toolStream = await postStream("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }],
    stream: true,
  });
  check("tool stream status 200", toolStream.status === 200);
  check("tool stream content is the stripped final answer", chunkText(toolStream.events) === FINAL_EXPECTED);
  check("tool stream never carries the real name", !toolStream.raw.includes(REAL_MODEL));
  check("tool stream ends with [DONE]", toolStream.events.some((e) => e.data === "[DONE]"));

  // ── Non-streaming still works (stream:false) and is stripped.
  const plain = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("plain chat status 200", plain.status === 200);
  check("plain chat answer is stripped", plain.body.choices && plain.body.choices[0].message.content === STREAM_EXPECTED);
  check("plain chat model is the alias", plain.body.model === ALIAS);

  // ── Streaming + provider error: an error event, a fixed code, no secret.
  const errStream = await postStream("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-PROVIDER-ERROR" }],
    stream: true,
  });
  check("error stream status 200 (SSE carries the error)", errStream.status === 200);
  const errEvent = errStream.events.find((e) => e.event === "error");
  check("error stream carries an error event", !!errEvent);
  if (errEvent) {
    const e = JSON.parse(errEvent.data);
    // Phase AS: the SSE error event carries the OpenAI-shaped error
    // object — the fixed code is error.message, and no secret leaks.
    check("error event is a fixed code", e.error && e.error.message === "provider-failed" && !JSON.stringify(e).includes(SECRET));
  }
  check("error stream never carries the secret", !errStream.raw.includes(SECRET));
  check("error stream has no [DONE]", !errStream.events.some((e) => e.data === "[DONE]"));
  // The failed provider is in cooldown; reset it for the routes below.
  state.health.markSuccess("custom_1");

  // ── POST /api/mcp-remote/sync (#115): re-reads the sources.
  const sync = await post("/api/mcp-remote/sync", adminKey, {});
  check("mcp-remote/sync status 200", sync.status === 200);
  check("mcp-remote/sync returns a servers array", sync.body.ok === true && Array.isArray(sync.body.servers));

  // ── POST /api/set-working-dir (#100): project slug, outside path, neither.
  const setDir = await post("/api/set-working-dir", userKey, { project: "phase-p-test" });
  check("set-working-dir status 200", setDir.status === 200);
  check("set-working-dir returns a stripped session", setDir.body.ok === true && !!setDir.body.session && !("ip" in setDir.body.session) && !("metadata" in setDir.body.session));
  const setDirOutside = await post("/api/set-working-dir", userKey, { workingDir: "/etc" });
  check("set-working-dir outside projects is 403", setDirOutside.status === 403);
  const setDirEmpty = await post("/api/set-working-dir", userKey, {});
  check("set-working-dir with neither is 400", setDirEmpty.status === 400);

  // ── POST /api/v1/anti-dote (#107): mission + monitor block.
  const anti = await post("/api/v1/anti-dote", userKey, { input: "What is 2 + 2?" });
  check("anti-dote status 200", anti.status === 200);
  check("anti-dote carries the monitor block", anti.body.antiDoteMonitor && anti.body.antiDoteMonitor.applied === true);

  // ── POST /api/workspace (#109): under projects, outside, and syllabus.
  const ws = await post("/api/workspace", adminKey, { path: path.join(DATA_DIR, "projects", "phase-p-test") });
  check("workspace status 200", ws.status === 200);
  check("workspace returns a name + id, no absolute path", ws.body.ok === true && ws.body.workspace === "phase-p-test" && typeof ws.body.id === "string" && !JSON.stringify(ws.body).includes(DATA_DIR));
  const wsOutside = await post("/api/workspace", adminKey, { path: "/etc" });
  check("workspace outside projects is 403", wsOutside.status === 403);
  const syl = await post("/api/syllabus", adminKey, { project: "phase-p-test" });
  check("syllabus status 200", syl.status === 200);
  check("syllabus returns text", syl.body.ok === true && typeof syl.body.syllabus === "string" && syl.body.syllabus.length > 0);
  const sylMissing = await post("/api/syllabus", adminKey, { project: "no-such-project" });
  check("syllabus for a missing project is 404", sylMissing.status === 404);

  // ── POST /api/input (#110): plain chat, project_create, stream, empty.
  const inputChat = await post("/api/input", userKey, { input: CODE_INPUT });
  check("input chat status 200", inputChat.status === 200);
  check("input chat returns a reply", typeof inputChat.body.reply === "string" && inputChat.body.reply.length > 0);
  check("input chat reply never carries the real name", !JSON.stringify(inputChat.body).includes(REAL_MODEL));
  // The classifier captures everything after "project " as the name, so
  // "named X" is not a slug — the name goes directly after "project".
  const inputProject = await post("/api/input", userKey, { input: "create a project phase-p-input" });
  check("input project_create status 200", inputProject.status === 200);
  check("input project_create returns name + id, no working dir", inputProject.body.intent === "project_create" && inputProject.body.project && inputProject.body.project.name === "phase-p-input" && !("workingDir" in inputProject.body.project));
  const inputStream = await postStream("/api/input", userKey, { input: CODE_INPUT, stream: true });
  check("input stream status 200", inputStream.status === 200);
  check("input stream ends with [DONE]", inputStream.events.some((e) => e.data === "[DONE]"));
  check("input stream never carries the real name", !inputStream.raw.includes(REAL_MODEL));
  const inputEmpty = await post("/api/input", userKey, { input: "   " });
  check("input with no text is 400", inputEmpty.status === 400);

  server.close();
  canned.close();
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_P_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_P_OK");
  }
}

mainTest().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
