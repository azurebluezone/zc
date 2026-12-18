// tools/live-verify-e2e.js — full end-to-end VERIFICATION probe (2026-12-06).
// NOT a feature phase: it boots the real gateway on a test port with TWO
// canned providers + a fresh DATA_DIR, then runs one scripted conversation
// per subsystem and checks the answer against the code's own claims:
// provider normalizer, tools, auth, verification, session/context budget,
// identity, metadata, execution, syllabus, SSOT, masking, OpenAI surface.
// Run: node tools/live-verify-e2e.js
// Prints passed=/failed= and exits non-zero on any failure. The probe
// file itself is the reusable verification vehicle (see
// document/phase/VERIFY-E2E-2026-12-06.md).
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const TEST_PORT = 5150;
const CANNED1_PORT = 5151;
const CANNED2_PORT = 5152;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-verify-e2e-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const SECRET = "sk-secret-123-should-never-leave";
const ALL_REAL = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
const SSOT_MARKER = "VERIFY-SSOT-SHOES-500-TAKA";
const SYLLABUS_MARKER = "VERIFY-SYLLABUS-NEVER-INVENT-PRICE";
const CODE_INPUT = "Review this code for a design pattern issue";
const STREAM_TOKENS = ["Hello, ", "I am nvidia/nemotron-3.5-bolt", "-e4b, ", "the code-arch model."];
const STREAM_EXPECTED = "Hello, I am code-arch, the code-arch model.";
const FINAL_ANSWER = "The time is now, and I am " + REAL_MODEL + ".";
const FINAL_EXPECTED = "The time is now, and I am code-arch.";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED1_PORT + "/v1";
process.env.CUSTOM_PROVIDER_2_URL = "http://127.0.0.1:" + CANNED2_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = ALL_REAL.join(",");
process.env.CUSTOM_PROVIDER_2_MODELS = ALL_REAL.join(",");

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");
const { readSyllabus } = require("../modules/syllabus");
const { verifySingle, PASS_THRESHOLD } = require("../modules/mission/mission-router");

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
function section(title) {
  console.log("\n── " + title + " ──");
}
function hasRealName(text) {
  const s = typeof text === "string" ? text : JSON.stringify(text);
  return ALL_REAL.some((n) => s.includes(n));
}

// ── HTTP helpers ──────────────────────────────────────────────────────
async function get(route, key, extraHeaders) {
  const headers = key ? { "x-api-key": key } : {};
  Object.assign(headers, extraHeaders || {});
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch (_) { body = {}; }
  return { status: res.status, body, raw: text };
}
async function post(route, key, payload, extraHeaders) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  Object.assign(headers, extraHeaders || {});
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch (_) { body = {}; }
  return { status: res.status, body, raw: text };
}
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
    for (const line of block.split("\n")) {
      if (line.startsWith("event: ")) currentEvent = line.slice(7).trim();
      else if (line.startsWith("data: ")) events.push({ event: currentEvent, data: line.slice(6) });
    }
    currentEvent = "message";
  }
  return { status: res.status, raw, events };
}
function chunkText(events) {
  let text = "";
  for (const e of events) {
    if (e.event !== "message" || e.data === "[DONE]") continue;
    try {
      const d = JSON.parse(e.data).choices[0].delta;
      if (d && typeof d.content === "string") text += d.content;
    } catch (_) { /* not a chunk */ }
  }
  return text;
}

// ── Raw WebSocket client (RFC 6455, masked client frames) ─────────────
function clientFrame(opcode, payload) {
  const data = Buffer.from(String(payload || ""), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
  else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
function wsCall(message, key) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(TEST_PORT, "127.0.0.1", () => {
      socket.write(
        "GET /ws HTTP/1.1\r\nHost: 127.0.0.1:" + TEST_PORT + "\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
        "x-api-key: " + key + "\r\n\r\n",
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; socket.destroy(); reject(new Error("ws timeout")); } }, 8000);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString("utf8");
        if (!head.includes("101")) { done = true; clearTimeout(timer); socket.destroy(); reject(new Error("ws upgrade failed: " + head.split("\r\n")[0])); return; }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        socket.write(clientFrame(0x01, JSON.stringify(message)));
        return;
      }
      // Parse server frames (unmasked) until a text frame with our id arrives.
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len).toString("utf8");
        buf = buf.subarray(off + len);
        if (opcode === 0x01) {
          try {
            const obj = JSON.parse(payload);
            if (obj && obj.id === message.id) {
              done = true; clearTimeout(timer); socket.end(); resolve(obj); return;
            }
          } catch (_) { /* keep waiting */ }
        }
      }
    });
    socket.on("error", (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
  });
}

// ── Canned providers ──────────────────────────────────────────────────
// canned1 (custom_1, priority first): fails on the trigger inputs so the
// fallback chain is exercised. canned2 (custom_2): always answers, except
// the provider-error trigger (both must fail for the error path to surface).
const seen = { bodies: [], lastSystemPrompt: "", lastTools: undefined, lastModel: "", lastTemperature: undefined };
function capture(body) {
  seen.bodies.push(body);
  const first = Array.isArray(body.messages) && body.messages[0];
  seen.lastSystemPrompt = first && first.role === "system" ? String(first.content || "") : "";
  seen.lastTools = body.tools;
  seen.lastModel = body.model || "";
  seen.lastTemperature = body.temperature;
}
function makeCanned(port, failing) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
      capture(body);
      const text = JSON.stringify(body);
      const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === "tool");
      if (text.includes("TRIGGER-PROVIDER-ERROR")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key " + SECRET, type: "auth" } }));
        return;
      }
      if (failing && text.includes("TRIGGER-RATE-LIMIT")) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limit exceeded, quota hit" } }));
        return;
      }
      if (failing && text.includes("TRIGGER-FALLBACK")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      const wantsTool = text.includes("TRIGGER-TOOL") && !hasToolResult;
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const frame = (delta, finish) => "data: " + JSON.stringify({
          id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + "\n\n";
        if (wantsTool) {
          res.write(frame({ role: "assistant", content: "", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }] }, null));
          res.write(frame({}, "tool_calls"));
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        const tokens = hasToolResult ? [FINAL_ANSWER] : STREAM_TOKENS;
        for (const token of tokens) res.write(frame({ content: token }, null));
        res.write(frame({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (wantsTool) {
        res.end(JSON.stringify({
          id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
          choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
        }));
        return;
      }
      res.end(JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: hasToolResult ? FINAL_ANSWER : STREAM_TOKENS.join("") }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
}

async function mainTest() {
  const canned1 = makeCanned(CANNED1_PORT, true);
  const canned2 = makeCanned(CANNED2_PORT, false);
  await new Promise((r) => canned1.listen(CANNED1_PORT, "127.0.0.1", r));
  await new Promise((r) => canned2.listen(CANNED2_PORT, "127.0.0.1", r));
  const server = await main();

  const admin = state.auth.createUser({ name: "verify-admin", role: "admin" });
  const user = state.auth.createUser({ name: "verify-user", role: "user" });
  const user2 = state.auth.createUser({ name: "verify-user2", role: "user" });
  check("setup: test users created", admin.ok && user.ok && user2.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  const user2Key = user2.apiKey;
  const userId = user.user.id;

  const proj = await state.workingDir.createProject({ name: "verify-shop" });
  check("setup: project created", fs.existsSync(proj.workingDir));
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_MARKER + "\nThe shop sells shoes. Price is 500 taka.\n", "utf8");
  fs.writeFileSync(wsPaths.syllabus, "# Syllabus\n" + SYLLABUS_MARKER + "\nRule 1: never invent a price.\n", "utf8");

  // ── 3. AUTH ───────────────────────────────────────────────────────
  section("3. AUTH");
  check("auth: no key -> 401", (await get("/api/agents")).status === 401);
  check("auth: wrong key -> 401", (await get("/api/agents", "zc_wrong")).status === 401);
  check("auth: user key works on authed route", (await get("/api/agents", userKey)).status === 200);
  check("auth: user key on admin route -> 403", (await get("/api/admin/users", userKey)).status === 403);
  check("auth: admin key on admin route -> 200", (await get("/api/admin/users", adminKey)).status === 200);
  const verify = await post("/api/auth/verify", null, { api_key: userKey });
  check("auth: /api/auth/verify issues a session token", verify.status === 200 && typeof verify.body.token === "string" && verify.body.token.startsWith("sess_"));
  const sessRes = await post("/api/auth/session", null, {}, { authorization: "Bearer " + verify.body.token });
  check("auth: Bearer session token works", sessRes.status === 200 && sessRes.body.user && sessRes.body.user.id === userId);
  const logout = await post("/api/auth/logout", null, {}, { authorization: "Bearer " + verify.body.token });
  check("auth: logout -> 200", logout.status === 200);
  const afterLogout = await get("/api/verify-session?token=" + encodeURIComponent(verify.body.token), userKey);
  check("auth: revoked session no longer verifies", afterLogout.body.verified === false);
  const noCreds = await post("/api/auth/session", null, {});
  check("auth: /api/auth/session without credentials -> 401", noCreds.status === 401);

  // ── 6. IDENTITY ───────────────────────────────────────────────────
  section("6. IDENTITY");
  const identUser = await get("/identity", userKey);
  check("identity: user sees the identity", identUser.status === 200 && identUser.body.identity && identUser.body.identity.name === "ZombieCoder");
  check("identity: user does NOT see contact.email", identUser.body.identity && identUser.body.identity.contact && identUser.body.identity.contact.email === undefined);
  const identAdmin = await get("/identity", adminKey);
  check("identity: admin sees contact.email", identAdmin.body.identity && identAdmin.body.identity.contact && identAdmin.body.identity.contact.email === "sahonsrabon40@gmail.com");
  check("identity: version 3.2.1, owner Sahon Srabon", identAdmin.body.identity.version === "3.2.1" && identAdmin.body.identity.branding.owner === "Sahon Srabon");
  check("identity: anchor is zombiecoder-mission-barisal", identAdmin.body.identity.identity_anchor === "zombiecoder-mission-barisal");

  // ── 11. MASKING (models list) + 12. OpenAI surface (models) ─────
  section("11/12. MASKING + MODELS LIST");
  const models = await get("/v1/models", userKey);
  check("models: status 200, object list", models.status === 200 && models.body.object === "list" && Array.isArray(models.body.data));
  check("models: ids are aliases only", models.body.data.length > 0 && models.body.data.every((m) => m.id === ALIAS || !ALL_REAL.includes(m.id)));
  check("models: no real name anywhere in the raw body", !hasRealName(models.raw));
  check("models: no api_model / real name field", !models.raw.includes("api_model") && !models.raw.includes("nemotron") && !models.raw.includes("gemma"));
  const normList = await get("/api/normalize-list", userKey);
  check("normalize-list: models are aliases only", normList.body.models && normList.body.models.every((m) => !ALL_REAL.includes(m)));
  check("normalize-list: no real name in raw body", !hasRealName(normList.raw));
  const agents = await get("/api/agents", userKey);
  check("agents: model field is the alias", agents.body.agents && agents.body.agents.some((a) => a.id === "code-guru" && a.model === ALIAS));
  check("agents: no real name in raw body", !hasRealName(agents.raw));

  // ── 1. PROVIDER NORMALIZER (POST /api/normalize) ──────────────────
  section("1. PROVIDER NORMALIZER");
  const normOllama = await post("/api/normalize", userKey, { raw: { model: "x", message: { role: "assistant", content: "ollama-hi" }, done: true } });
  check("normalizer: ollama shape -> OpenAI content", normOllama.body.choices && normOllama.body.choices[0].message.content === "ollama-hi");
  const normGemini = await post("/api/normalize", userKey, { raw: { candidates: [{ content: { parts: [{ text: "gem" }, { text: "ini" }] }, finishReason: "STOP" }] } });
  check("normalizer: gemini parts -> joined content", normGemini.body.choices && normGemini.body.choices[0].message.content === "gemini");
  const normOpenai = await post("/api/normalize", userKey, { raw: { choices: [{ message: { role: "assistant", content: "oa-hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } } });
  check("normalizer: openai shape passes through + usage mapped", normOpenai.body.choices && normOpenai.body.choices[0].message.content === "oa-hi" && normOpenai.body.usage && normOpenai.body.usage.total_tokens === 5);
  const normAnthropic = await post("/api/normalize", userKey, { raw: { content: [{ type: "text", text: "anth-hi" }], stop_reason: "end_turn" } });
  check("normalizer: anthropic shape -> content", normAnthropic.body.choices && normAnthropic.body.choices[0].message.content === "anth-hi");
  const normUnknown = await post("/api/normalize", userKey, { raw: { nonsense: true } });
  check("normalizer: unknown shape -> unrecognised_response_shape, never throws", normUnknown.status === 200 && normUnknown.body.error === "unrecognised_response_shape" && Array.isArray(normUnknown.body.choices) && normUnknown.body.choices.length === 0);
  const normMissing = await post("/api/normalize", userKey, {});
  check("normalizer: missing raw -> 400", normMissing.status === 400);

  // ── 12. OPENAI SURFACE: chat (non-stream) ─────────────────────────
  section("12. CHAT (non-stream)");
  const plain = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("chat: status 200", plain.status === 200);
  check("chat: object is chat.completion", plain.body.object === "chat.completion");
  check("chat: model is the alias", plain.body.model === ALIAS);
  check("chat: answer is stripped", plain.body.choices && plain.body.choices[0].message.content === STREAM_EXPECTED);
  check("chat: finish_reason stop", plain.body.choices[0].finish_reason === "stop");
  check("chat: verification object present with score", plain.body.verification && typeof plain.body.verification.score === "number");
  check("chat: no real name in raw body", !hasRealName(plain.raw));
  check("chat: no usage field (OpenAI deviation, recorded)", !("usage" in plain.body));
  check("chat: no created field (OpenAI deviation, recorded)", !("created" in plain.body));
  check("chat: provider saw the alias-agnostic model", seen.lastModel === REAL_MODEL);

  // ── 12. OPENAI SURFACE: chat (stream) + 11. MASKING (holdback) ───
  section("12. CHAT (stream) + holdback");
  const stream = await postStream("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: true,
  });
  check("stream: status 200", stream.status === 200);
  check("stream: streamed text is the stripped answer", chunkText(stream.events) === STREAM_EXPECTED);
  check("stream: raw stream never carries the real name (split-token holdback)", !stream.raw.includes(REAL_MODEL));
  check("stream: model field is the alias on every chunk", stream.events.filter((e) => e.data !== "[DONE]" && e.event === "message").every((e) => { try { return JSON.parse(e.data).model === ALIAS; } catch (_) { return false; } }));
  check("stream: ends with [DONE]", stream.events.some((e) => e.data === "[DONE]"));
  check("stream: verification event present", stream.events.some((e) => e.event === "verification"));

  // ── 12. OPENAI DEVIATIONS: client params ignored ──────────────────
  section("12. OPENAI DEVIATIONS (params)");
  await post("/v1/chat/completions", userKey, {
    model: "gpt-4",
    temperature: 0.7,
    top_p: 0.5,
    max_tokens: 10,
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("compat: client model is ignored (gateway routes by input)", seen.lastModel === REAL_MODEL);
  check("compat: temperature is ignored (not forwarded)", seen.lastTemperature === undefined);

  // ── 2. TOOL: dispatcher, loop, on/off store ───────────────────────
  section("2. TOOL");
  const toolChat = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }],
    stream: false,
  });
  check("tool: chat with tool trigger -> 200", toolChat.status === 200);
  check("tool: final answer is stripped", toolChat.body.choices && toolChat.body.choices[0].message.content === FINAL_EXPECTED);
  check("tool: toolCalls recorded (get_time, ok)", Array.isArray(toolChat.body.toolCalls) && toolChat.body.toolCalls.some((t) => t.name === "get_time" && t.ok === true));
  check("tool: provider got exactly ONE dispatcher tool", Array.isArray(seen.lastTools) && seen.lastTools.length === 1 && seen.lastTools[0].function && seen.lastTools[0].function.name === "dispatch_tool");
  check("tool: dispatcher enum is get_time + calculate", seen.lastTools && seen.lastTools[0].function.parameters.properties.tool.enum.slice().sort().join(",") === "calculate,get_time");
  check("tool: no real name in tool chat body", !hasRealName(toolChat.raw));
  const manifest = await get("/api/tools/manifest", userKey);
  check("tool: manifest core lists the builtins", manifest.body.manifest && manifest.body.manifest.core && Array.isArray(manifest.body.manifest.core.tools) && manifest.body.manifest.core.tools.includes("get_time") && manifest.body.manifest.core.tools.includes("calculate"));
  const disableTime = await post("/api/admin/tools", adminKey, { tool: "get_time", enabled: false });
  check("tool: admin can disable get_time", disableTime.status === 200);
  await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-TOOL what time is it" }],
    stream: false,
  });
  check("tool: disabled get_time is NOT offered (enum is calculate only)", seen.lastTools && seen.lastTools[0].function.parameters.properties.tool.enum.join(",") === "calculate");
  await post("/api/admin/tools", adminKey, { tool: "calculate", enabled: false });
  await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("tool: both disabled -> no tools sent to provider", seen.lastTools === undefined);
  const reEnable = await post("/api/admin/tools", adminKey, { tool: "get_time", enabled: true });
  await post("/api/admin/tools", adminKey, { tool: "calculate", enabled: true });
  check("tool: re-enable works", reEnable.status === 200);
  const disableUnknown = await post("/api/admin/tools", adminKey, { tool: "no_such_tool", enabled: false });
  check("tool: unknown tool toggle -> 400", disableUnknown.status === 400);
  const disableAsUser = await post("/api/admin/tools", userKey, { tool: "get_time", enabled: false });
  check("tool: user cannot toggle tools -> 403", disableAsUser.status === 403);

  // ── 5. SESSION PER CONVERSATION + CONTEXT BUDGET ──────────────────
  section("5. SESSION + CONTEXT BUDGET");
  const chat1 = await post("/v1/chat/completions", userKey, {
    project: "verify-shop",
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("context: chat with project -> 200", chat1.status === 200);
  check("context: system prompt has the SSOT marker", seen.lastSystemPrompt.includes(SSOT_MARKER));
  check("context: system prompt has the syllabus marker", seen.lastSystemPrompt.includes(SYLLABUS_MARKER));
  check("context: system prompt still has the persona", seen.lastSystemPrompt.includes("code-guru"));
  check("context: system prompt never carries the real name", !seen.lastSystemPrompt.includes(REAL_MODEL));
  check("context: system prompt never carries the server path", !seen.lastSystemPrompt.includes(DATA_DIR));
  const memRow = state.db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ?").get("code-guru");
  check("context: agent memory row saved (layer 3)", !!memRow && JSON.parse(memRow.entries).length === 1);
  const chat2 = await post("/v1/chat/completions", userKey, {
    project: "verify-shop",
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("context: second chat loads agent memory", seen.lastSystemPrompt.includes("AGENT MEMORY") && seen.lastSystemPrompt.includes(CODE_INPUT));
  const chatNoProj = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  check("context: no-project chat has no SSOT", !seen.lastSystemPrompt.includes(SSOT_MARKER));
  check("context: no-project chat has no agent memory", !seen.lastSystemPrompt.includes("AGENT MEMORY"));
  // Budgets, directly on the module (numbers, not vibes).
  const packDefault = state.contextPack.injectContext({ agentId: "code-guru", projectDir: proj.workingDir, sessionId: "verify-s1", budget: 100 });
  check("budget: injectContext honours a 100-char total budget", packDefault.chars <= 100 && packDefault.truncated === true);
  const packFull = state.contextPack.injectContext({ agentId: "code-guru", projectDir: proj.workingDir, sessionId: "verify-s1" });
  check("budget: default total is 6000 (chars <= 6000)", packFull.chars <= 6000);
  check("budget: default layers are SSOT 2500 / syllabus 2500 / memory 1000", packFull.layers.ssot.chars <= 2500 && packFull.layers.syllabus.chars <= 2500);
  const ssotTiny = state.contextPack.readSSOT(proj.workingDir, 50);
  check("budget: readSSOT trims with ...[context cut]", ssotTiny.endsWith("...[context cut]") && ssotTiny.length <= 68);
  // Runtime config knob, live: total 1000 -> the pack the model gets is cut.
  const cfgBefore = await get("/api/config?key=context_budget_total", adminKey);
  check("budget: runtime default context_budget_total is 6000", cfgBefore.body.value === 6000 && cfgBefore.body.source === "runtime");
  await post("/api/config", adminKey, { key: "context_budget_total", value: 1000 });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_MARKER + "\n" + "X".repeat(8000) + "\n", "utf8");
  await post("/v1/chat/completions", userKey, {
    project: "verify-shop",
    messages: [{ role: "user", content: CODE_INPUT }],
    stream: false,
  });
  const packStart = seen.lastSystemPrompt.indexOf("SSOT (single source of truth):");
  const packLen = packStart === -1 ? -1 : seen.lastSystemPrompt.length - packStart;
  check("budget: runtime total=1000 cuts the live pack (<= 1000 chars)", packLen !== -1 && packLen <= 1000);
  check("budget: live cut carries the marker", seen.lastSystemPrompt.includes("...[context cut]"));
  await post("/api/config", adminKey, { key: "context_budget_total", value: 6000 });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_MARKER + "\nThe shop sells shoes. Price is 500 taka.\n", "utf8");

  // ── 9. SYLLABUS ───────────────────────────────────────────────────
  section("9. SYLLABUS");
  const sylRoute = await get("/api/syllabus?project=verify-shop", userKey);
  check("syllabus: route returns the marker", sylRoute.status === 200 && typeof sylRoute.body.syllabus === "string" && sylRoute.body.syllabus.includes(SYLLABUS_MARKER));
  check("syllabus: missing project -> 404", (await get("/api/syllabus?project=no-such-project", userKey)).status === 404);
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-verify-nosyll-"));
  check("syllabus: missing file reads as empty, never crashes", readSyllabus(emptyDir) === "");
  fs.mkdirSync(path.join(emptyDir, ".zombie"), { recursive: true });
  fs.writeFileSync(path.join(emptyDir, ".zombie", "syllabus.md"), Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x42]), "utf8");
  let corruptOk = false;
  try { const t = readSyllabus(emptyDir); corruptOk = typeof t === "string"; } catch (_) { corruptOk = false; }
  check("syllabus: corrupt bytes read without throwing", corruptOk);

  // ── 10. SSOT ──────────────────────────────────────────────────────
  section("10. SSOT");
  const ssotRoute = await get("/api/ssot?project=verify-shop", userKey);
  check("ssot: route returns the marker", ssotRoute.status === 200 && ssotRoute.body.ssot && typeof ssotRoute.body.ssot.text === "string" && ssotRoute.body.ssot.text.includes(SSOT_MARKER));
  check("ssot: fingerprint dir is the slug, never an absolute path", ssotRoute.body.fingerprint && ssotRoute.body.fingerprint.dir === "verify-shop" && !JSON.stringify(ssotRoute.body.fingerprint).includes(DATA_DIR));
  check("ssot: missing project -> 404", (await get("/api/ssot?project=no-such-project", userKey)).status === 404);
  check("ssot: missing file reads as empty, never crashes", state.contextPack.readSSOT(emptyDir) === "");

  // ── 7. METADATA + SESSION REGISTRY ────────────────────────────────
  section("7. METADATA + SESSIONS");
  const setDir = await post("/api/set-working-dir", userKey, { project: "verify-shop" });
  check("session: set-working-dir -> 200", setDir.status === 200);
  check("session: returned session is stripped (no ip, no metadata)", setDir.body.session && !("ip" in setDir.body.session) && !("metadata" in setDir.body.session));
  const stored = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "sessions.json"), "utf8"));
  const myStored = stored.find((s) => s.id === setDir.body.session.id);
  check("session: stored session carries working_dir in metadata", !!myStored && myStored.metadata && myStored.metadata.working_dir === proj.workingDir);
  check("session: stored session carries system_identity (ZombieCoder)", !!myStored && myStored.metadata && myStored.metadata.system_identity && myStored.metadata.system_identity.name === "ZombieCoder");
  check("session: stored session carries the client ip", !!myStored && typeof myStored.ip === "string" && myStored.ip.length > 0);
  const sessions = await get("/api/sessions", userKey);
  check("session: list is stripped (no ip/metadata on any)", sessions.body.sessions && sessions.body.sessions.every((s) => !("ip" in s) && !("metadata" in s)));
  check("session: outside-projects working dir -> 403", (await post("/api/set-working-dir", userKey, { workingDir: "/etc" })).status === 403);
  const clients = await get("/api/clients", userKey);
  check("metadata: client list has the user (heartbeat)", clients.body.clients && clients.body.clients.some((c) => c.client_id === userId));
  check("metadata: clients.json persisted in the data dir", fs.existsSync(path.join(DATA_DIR, "clients.json")));

  // ── CONNECT (Phase V) ─────────────────────────────────────────────
  section("CONNECT");
  const connNoKey = await post("/api/connect", null, { action: "handshake", project: "verify-shop" });
  check("connect: handshake without key -> 401 (default env)", connNoKey.status === 401 && connNoKey.body.reason === "api-key-required");
  const connHs = await post("/api/connect", adminKey, { action: "handshake", project: "verify-shop" });
  check("connect: handshake with admin key -> 200 + session", connHs.status === 200 && typeof connHs.body.session_id === "string");
  check("connect: handshake never returns an absolute path", !JSON.stringify(connHs.body).includes(DATA_DIR));
  const connSession = connHs.body.session_id;
  const connReadNoKey = await post("/api/connect", null, { action: "read_file", session_id: connSession, path: ".zombie/SSOT.md" });
  check("connect: keyed session cannot be used keylessly -> 401", connReadNoKey.status === 401);
  const connRead = await post("/api/connect", adminKey, { action: "read_file", session_id: connSession, path: ".zombie/SSOT.md" });
  check("connect: read_file with admin key + session_id -> 200", connRead.status === 200 && typeof connRead.body.content === "string" && connRead.body.content.includes(SSOT_MARKER));
  // The 403 admin-only write needs a session owned by the USER (a session
  // owned by the admin answers 401 for another user first).
  const connHsUser = await post("/api/connect", userKey, { action: "handshake", project: "verify-shop" });
  check("connect: handshake with user key -> 200 + session", connHsUser.status === 200 && typeof connHsUser.body.session_id === "string");
  const connWriteUser = await post("/api/connect", userKey, { action: "write_file", session_id: connHsUser.body.session_id, path: "verify-x.txt", content: "x" });
  check("connect: write_file with user key -> 403 (admin-only)", connWriteUser.status === 403);
  const connWrite = await post("/api/connect", adminKey, { action: "write_file", session_id: connSession, path: "verify-connect.txt", content: "hello-connect" });
  check("connect: write_file with admin key -> 200", connWrite.status === 200);
  const connReadBack = await post("/api/connect", adminKey, { action: "read_file", session_id: connSession, path: "verify-connect.txt" });
  check("connect: written file reads back", connReadBack.status === 200 && connReadBack.body.content === "hello-connect");
  const connEnv = await post("/api/connect", adminKey, { action: "read_file", session_id: connSession, path: ".env" });
  check("connect: credential file refused -> 403", connEnv.status === 403);
  const connCross = await post("/api/connect", user2Key, { action: "read_file", session_id: connSession, path: ".zombie/SSOT.md" });
  check("connect: another user's session -> 401", connCross.status === 401);
  const connInfo = await post("/api/connect", adminKey, { action: "info", session_id: connSession });
  check("connect: info -> 200", connInfo.status === 200 && connInfo.body.project === "verify-shop");

  // ── 4. VERIFICATION + MISSION ───────────────────────────────────────
  section("4. VERIFICATION + MISSION");
  check("verify: PASS_THRESHOLD is 0.6", PASS_THRESHOLD === 0.6);
  const vGood = verifySingle("The fix is in file api.js line 42. Test evidence: npm test passed, 3 tests. The answer references the design pattern issue.", CODE_INPUT);
  check("verify: evidenced answer passes", vGood.passed === true && vGood.score >= 0.6);
  const vBad = verifySingle("maybe yes no", "design pattern architecture refactor code review solid principles");
  check("verify: unevidenced answer fails", vBad.passed === false && vBad.score < 0.6);
  const bodiesBeforeMission = seen.bodies.length;
  const mission = await post("/v1/mission", userKey, { input: CODE_INPUT + " and fix the bug" });
  check("mission: status 200", mission.status === 200);
  check("mission: kind mission, >= 2 agents", mission.body.kind === "mission" && Array.isArray(mission.body.agents) && mission.body.agents.length >= 2);
  check("mission: final is a string without a real name", typeof mission.body.final === "string" && !hasRealName(mission.body.final));
  check("mission: callsUsed > 0 and within budget", mission.body.callsUsed > 0 && mission.body.callsUsed <= mission.body.maxCalls);
  check("mission: finalIssues is an array", Array.isArray(mission.body.finalIssues));
  check("mission: no tools offered on the mission path (tools undefined in every provider call)", seen.bodies.slice(bodiesBeforeMission).every((b) => b.tools === undefined));
  check("mission: no real name in raw body", !hasRealName(mission.raw));

  // ── 1. PROVIDER FALLBACK + RATE LIMIT ─────────────────────────────
  section("1. FALLBACK + RATE LIMIT");
  const fb = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-FALLBACK " + CODE_INPUT }],
    stream: false,
  });
  check("fallback: chat succeeds when provider 1 fails (500)", fb.status === 200);
  check("fallback: provider 1 marked down after the failure", state.health.getHealth("custom_1").state === "down");
  check("fallback: provider 2 marked up (it answered)", state.health.getHealth("custom_2").state === "up");
  state.health.markSuccess("custom_1");
  const rl = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-RATE-LIMIT " + CODE_INPUT }],
    stream: false,
  });
  check("rate-limit: chat still succeeds via fallback after a 429", rl.status === 200);
  const rlReport = await get("/api/rate-limit", userKey);
  check("rate-limit: ledger shows custom_1 limited", rlReport.body.rateLimits && rlReport.body.rateLimits.custom_1 && rlReport.body.rateLimits.custom_1.limited === true);
  const rlReset = await post("/api/rate-limit/reset", adminKey, {});
  check("rate-limit: admin reset -> 200", rlReset.status === 200);
  state.health.markSuccess("custom_1");
  state.health.markSuccess("custom_2");
  check("rate-limit: ledger clear after reset", !state.health.getRateLimitState("custom_1").limited);

  // ── 1. PROVIDER ERROR (both fail) + 11. MASKING (error path) ─────
  section("1/11. PROVIDER ERROR PATH");
  const errChat = await post("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-PROVIDER-ERROR " + CODE_INPUT }],
    stream: false,
  });
  check("provider-error: both providers down -> 503 provider-failed", errChat.status === 503 && errChat.body.error === "provider-failed");
  check("provider-error: the provider secret never leaves the server", !errChat.raw.includes(SECRET));
  check("provider-error: no real name in the error body", !hasRealName(errChat.raw));
  const errStream = await postStream("/v1/chat/completions", userKey, {
    messages: [{ role: "user", content: "TRIGGER-PROVIDER-ERROR " + CODE_INPUT }],
    stream: true,
  });
  check("provider-error: stream carries an error event, no [DONE]", errStream.events.some((e) => e.event === "error") && !errStream.events.some((e) => e.data === "[DONE]"));
  check("provider-error: stream error never carries the secret", !errStream.raw.includes(SECRET));
  state.health.markSuccess("custom_1");
  state.health.markSuccess("custom_2");

  // ── 2. TOOL (WS MCP path): on/off store now enforced (fix 2026-12-06)
  section("2. TOOL (WS MCP on/off)");
  const origTools = state.mcp.getAllExternalTools.bind(state.mcp);
  const origCall = state.mcp.callExternalTool.bind(state.mcp);
  state.mcp.getAllExternalTools = () => [{ name: "fake_tool", fullName: "fake__fake_tool", serverName: "fake" }];
  state.mcp.callExternalTool = async () => ({ content: [{ type: "text", text: "FAKE-TOOL-OK" }] });
  const wsOk = await wsCall({ type: "mcp", id: 91, tool: "fake_tool", args: {} }, userKey);
  check("ws-mcp: external tool runs when enabled", wsOk.type === "mcp_result" && wsOk.content && wsOk.content[0].text === "FAKE-TOOL-OK");
  const disFake = await post("/api/admin/tools", adminKey, { tool: "fake_tool", enabled: false });
  check("ws-mcp: admin can disable the external tool", disFake.status === 200);
  const wsOff = await wsCall({ type: "mcp", id: 92, tool: "fake_tool", args: {} }, userKey);
  check("ws-mcp: disabled external tool -> tool-disabled (the fix)", wsOff.type === "mcp_error" && wsOff.error === "tool-disabled");
  await post("/api/admin/tools", adminKey, { tool: "fake_tool", enabled: true });
  const wsOn = await wsCall({ type: "mcp", id: 93, tool: "fake_tool", args: {} }, userKey);
  check("ws-mcp: re-enabled external tool runs again", wsOn.type === "mcp_result");
  state.mcp.getAllExternalTools = origTools;
  state.mcp.callExternalTool = origCall;

  // ── CORS + HEALTH + 404 ───────────────────────────────────────────
  section("CORS + HEALTH + MISC");
  const corsNoAuth = await get("/api/agents", null, { Origin: "https://app.example.com" });
  check("cors: allowed origin without auth still -> 401", corsNoAuth.status === 401);
  const health = await get("/health");
  check("health: public, no key needed", health.status === 200 && health.body.ok === true);
  check("health: servedModels is a count, not names", typeof health.body.servedModels === "number" && !hasRealName(health.raw));
  check("health: public report has no lastError", !health.raw.includes("lastError"));
  const notFound = await get("/no-such-route", userKey);
  check("misc: unknown route -> 404 not-found", notFound.status === 404 && notFound.body.error === "not-found");

  // ── 4. VERIFICATION (direct, threshold) ───────────────────────────
  section("4. VERIFICATION (direct)");
  const vCode = verifySingle("```js\nconst x = 1;\n```\nThe code above has no file reference.", CODE_INPUT);
  check("verify: code without file/line refs loses those checks", vCode.checks.some((c) => c.check === "code_has_path_ref" && c.passed === false));

  server.close();
  canned1.close();
  canned2.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("VERIFY_E2E_FAILED");
  } else {
    console.log("VERIFY_E2E_OK");
  }
  // server.close() waits for keep-alive connections, so exit explicitly.
  process.exit(failed > 0 ? 1 : 0);
}

mainTest().catch((e) => {
  console.error("VERIFY_E2E_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
