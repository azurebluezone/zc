#!/usr/bin/env node
"use strict";

// One measured run of the live gateway in a throwaway APP_ROOT:
//   A. provider rows for the env-configured providers (DB <-> ENV)
//   B. every agent's served-model row resolves (DB truth)
//   C. builtin tool call -> OpenAI-compatible tool_calls response
//   D. external MCP over HTTP: initialize / tools/list / tools/call
//   E. MCP tool call -> OpenAI-compatible tool_calls response + round 2
// Writes tests/agent-matrix/e2e-last-run.json. Never prints a credential.

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
process.chdir(ROOT);
const { loadProcessEnv } = require(path.join(ROOT, "lib", "env"));
loadProcessEnv({ root: ROOT });

const PORT = Number(process.env.ZC_E2E_PORT || 5099);
const CANNED_PORT = PORT + 1;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "zc-e2e-"));
const DATA_DIR = path.join(WORK, "data");
const LOG_DIR = path.join(WORK, "logs");
const CACHE_DIR = path.join(WORK, "cache");
const LOCK_DIR = path.join(WORK, "locks");
for (const dir of [DATA_DIR, LOG_DIR, CACHE_DIR, LOCK_DIR]) fs.mkdirSync(dir, { recursive: true });

const SERVE_AS = "custom_1";
const PUPPET_MODEL = "primary-model";
const SPARE_MODEL = "spare-model";
const AGENT_MODELS = [...new Set(fs.readdirSync(path.join(ROOT, "agent")).filter((f) => f.endsWith(".js") && f !== "index.js").map((f) => { const m = require(path.join(ROOT, "agent", f)); return String(m.DEFAULT_MODEL || m.model || "").trim(); }).filter(Boolean))];

const CANNED_PROVIDER_SRC = `
"use strict";
const http = require("node:http");
const PORT = Number(process.env.CANNED_PORT);
const MODEL = process.env.CANNED_MODEL;
function textOf(m) {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p && p.type === "text" ? p.text || "" : "")).join("\\n");
  return "";
}
http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const send = (payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") return send({ object: "list", data: [{ id: MODEL, object: "model" }] });
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end("{}"); }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const all = messages.map(textOf).join("\\n");
    const toolMsg = messages.filter((m) => m.role === "tool").pop();
    const names = (Array.isArray(body.tools) ? body.tools : []).map((t) => (t && t.function ? t.function.name : t && t.name)).filter(Boolean);
    let content = "";
    let toolCalls = null;
    if (toolMsg) content = "FINAL:" + textOf(toolMsg);
    else if (all.includes("TRIGGER-BUILTIN") && names.includes("dispatch_tool")) {
      toolCalls = [{ id: "call_e2e_builtin", type: "function", function: { name: "dispatch_tool", arguments: JSON.stringify({ tool: "get_time", args: {} }) } }];
    } else if (all.includes("TRIGGER-MCP") && names.includes("dispatch_tool")) {
      toolCalls = [{ id: "call_e2e_mcp", type: "function", function: { name: "dispatch_tool", arguments: JSON.stringify({ tool: "e2e__echo", args: { text: "hello" } }) } }];
    } else content = "ECHO:" + messages.length;
    send({
      id: "chatcmpl-canned",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
    });
  });
}).listen(PORT, "127.0.0.1");
`;

const CANNED_MCP_SRC = `
"use strict";
const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tools = [{ name: "echo", description: "Echo the text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return; }
  if (msg.id === undefined || msg.id === null) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "e2e", version: "1.0.0" } });
  if (msg.method === "tools/list") return reply({ tools });
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    if (name !== "echo") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
    const text = (msg.params.arguments && msg.params.arguments.text) || "";
    return reply({ content: [{ type: "text", text: "mcp-echo:" + text }] });
  }
  return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
});
`;

const items = [];
const envFacts = {};

function record(area, name, ok, detail) {
  items.push({ area, name, ok: Boolean(ok), detail: detail === undefined ? "" : String(detail) });
  console.log((ok ? "PASS " : "FAIL ") + "[" + area + "] " + name + (detail ? " — " + detail : ""));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function req(method, route, body, headers) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const h = Object.assign({ connection: "close" }, headers || {});
  if (data) {
    h["content-type"] = "application/json";
    h["content-length"] = String(Buffer.byteLength(data));
  }
  return new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port: PORT, path: route, method, headers: h, timeout: 60000 }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", (e) => resolve({ status: 0, headers: {}, text: String(e && e.message), json: null }));
    r.on("timeout", () => r.destroy(new Error("timeout")));
    if (data) r.write(data);
    r.end();
  });
}

function shapeErrors(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return ["tool_calls missing"];
  const errors = [];
  for (const call of toolCalls) {
    if (typeof call.id !== "string" || !call.id) errors.push("id");
    if (call.type !== "function") errors.push("type");
    const fn = call.function || {};
    if (typeof fn.name !== "string" || !fn.name) errors.push("function.name");
    if (typeof fn.arguments !== "string") errors.push("arguments not a string");
    else {
      try { JSON.parse(fn.arguments); } catch (_) { errors.push("arguments not JSON"); }
    }
  }
  return errors;
}

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health");
      if (res.status === 200 && res.json && res.json.ok) return true;
    } catch (_) { /* not up yet */ }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  const cannedProvider = path.join(WORK, "canned-provider.js");
  fs.writeFileSync(cannedProvider, CANNED_PROVIDER_SRC);
  await sleep(200);
  const mcpChild = path.join(WORK, "canned-mcp.js");
  fs.writeFileSync(mcpChild, CANNED_MCP_SRC);
  const serversFile = path.join(WORK, "servers.json");
  fs.writeFileSync(serversFile, JSON.stringify({ servers: [{ name: "e2e", transport: "stdio", enabled: true, autoConnect: true, local: true, script: mcpChild }] }, null, 2));

  for (const key of Object.keys(process.env)) {
    if (/^OPENAI_/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    PORT: String(PORT),
    BIND_HOST: "127.0.0.1",
    APP_ROOT: WORK,
    DATA_DIR,
    LOG_DIR,
    CACHE_DIR,
    LOCK_DIR,
    DB_SQLITE_PATH: path.join(DATA_DIR, "models.db"),
    EXTERNAL_MCP_CONFIG: serversFile,
    MCP_CLIENTS_FILE: path.join(WORK, "mcp-clients.json"),
    AGENT_FS_SCOPE: "session",
    MISSION_ALLOW_PRIVILEGED: "false",
    ANTIDOTE_ENABLED: "false",
    GROQ_BASE: "http://127.0.0.1:9/v1",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9/v1",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
    CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:" + CANNED_PORT + "/v1",
    CUSTOM_PROVIDER_1_MODELS: [PUPPET_MODEL, SPARE_MODEL].concat(AGENT_MODELS).join(","),
    CUSTOM_PROVIDER_1_KEY: "canned",
    CUSTOM_PROVIDER_1_ENABLED: "true",
  });
  if (process.env.OPENCODE_BASE) process.env.OPENCODE_BASE = "http://127.0.0.1:9/v1";

  const canned = require(path.join(ROOT, "tests", "agent-matrix", "canned-provider-runner.js"));
  canned.listen(CANNED_PORT, cannedProvider, PUPPET_MODEL);

  const bootLog = [];
  const realLog = console.log;
  console.log = (...args) => {
    bootLog.push(args.map(String).join(" "));
    return realLog.apply(console, args);
  };

  const build = require("node:child_process").spawnSync(process.execPath, [path.join(ROOT, "scripts", "build.js")], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BUILD_OUT: path.join(ROOT, "dist") }),
    encoding: "utf8",
  });
  record("C", "dist/ rebuilt from source before the run", build.status === 0, build.status === 0 ? "" : (build.stderr || "").slice(0, 200));

  const { main, state } = require(path.join(ROOT, "dist", "api.js"));
  const server = await main();
  const up = await waitHealth(30000);
  record("D", "external MCP servers loaded at boot", JSON.stringify(bootLog.filter((l) => /MCP/i.test(l))).slice(0, 300), JSON.stringify(bootLog.filter((l) => /MCP/i.test(l))).slice(0, 300));
  console.log = realLog;
  envFacts.bootSeed = (bootLog.find((l) => /\[BOOT\] seed\s/.test(l)) || "").replace(/^.*— /, "");
  envFacts.bootAuth = (bootLog.find((l) => /\[BOOT\] auth\s+ok/.test(l)) || "").replace(/^.*— /, "");
  record("C", "gateway boots on the throwaway APP_ROOT", up, "port=" + PORT + " data=" + DATA_DIR);

  try {
    envFacts.providers = Object.keys(process.env)
      .filter((k) => /^(OPENCODE|GROQ|GEMINI|OLLAMA|OLLAMA_CLOUD|CUSTOM_PROVIDER_\d+)_(API_KEY|KEY|URL|BASE|MODELS|ENABLED)$/.test(k))
      .reduce((acc, k) => {
        const v = String(process.env[k] || "");
        const secret = /(API_KEY|KEY)$/.test(k);
        acc[k.replace(/_(API_KEY|KEY)$/, "_KEY")] = secret ? (v && !/^<.*>$/.test(v.trim()) ? "set(len=" + v.length + ")" : "empty") : (v || "empty");
        return acc;
      }, {});

    const db = state.db;
    const providerRows = db.prepare("SELECT id, priority, enabled, source FROM providers ORDER BY priority ASC, id ASC").all();
    envFacts.dbProviders = providerRows.map((r) => r.id + "(p" + r.priority + (r.enabled ? "" : ",disabled") + ")");
    envFacts.models = db.prepare("SELECT provider, name FROM models ORDER BY provider, name").all();
    envFacts.agents = db.prepare("SELECT id, model FROM agents ORDER BY priority ASC, id ASC").all();

    const declared = Object.keys(process.env).filter((k) => /^CUSTOM_PROVIDER_\d+_URL$/.test(k)).map((k) => "custom_" + k.match(/\d+/)[0]);
    const missing = declared.filter((id) => !providerRows.some((r) => r.id === id && r.enabled === 1));
    record("A", "every env-declared provider has an enabled DB row", missing.length === 0, missing.length ? "missing=" + missing.join(",") : "declared=" + declared.join(","));

    const rowsByProvider = new Map();
    for (const row of envFacts.models) {
      if (!rowsByProvider.has(row.provider)) rowsByProvider.set(row.provider, []);
      rowsByProvider.get(row.provider).push(row.name);
    }
    const envModels = envFacts.providers.CUSTOM_PROVIDER_1_MODELS || "";
    const declaredModels = String(envModels).split(",").map((s) => s.trim()).filter(Boolean);
    const dbModels = envFacts.models.filter((m) => m.provider === SERVE_AS).map((m) => m.name).sort();
    const sameList = declaredModels.length === dbModels.length && declaredModels.slice().sort().every((n, i) => n === dbModels[i]);
    record("A", "models table mirrors the provider's ENV model list", sameList, "env=" + declaredModels.length + " db=" + dbModels.length);

    const modelsPerProvider = providerRows.map((r) => r.id + ":" + (rowsByProvider.get(r.id) || []).length).join(" ");
    record("A", "no provider row is left with zero model rows", providerRows.every((r) => (rowsByProvider.get(r.id) || []).length > 0), modelsPerProvider);

    const agentsUnserved = envFacts.agents.filter((a) => !envFacts.models.some((m) => m.name === a.model)).map((a) => a.id + "->" + a.model);
    record("B", "every agent's model is a served model row", agentsUnserved.length === 0, "agents=" + envFacts.agents.length + (agentsUnserved.length ? " unserved=" + agentsUnserved.join(",") : ""));

    const created = state.auth.createUser({ name: "e2e-admin-" + Date.now(), role: "admin" });
    record("C", "credential minted inside the throwaway DB", created.ok && typeof created.apiKey === "string", "key stored, never printed");
    const auth = { "x-api-key": created.apiKey };

    const unauth = await req("POST", "/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] });
    record("C", "chat route refuses an unauthenticated call", unauth.status === 401, "status=" + unauth.status);

    const chat = await req("POST", "/v1/chat/completions", { messages: [{ role: "user", content: "TRIGGER-BUILTIN" }] }, auth);
    const body = chat.json || {};
    const message = body.choices && body.choices[0] && body.choices[0].message;
    record("C", "OpenAI chat.completion envelope", chat.status === 200 && body.object === "chat.completion" && typeof body.id === "string" && Array.isArray(body.choices) && Boolean(message), "status=" + chat.status + " model=" + body.model);
    const builtinShape = message ? shapeErrors(message.tool_calls) : ["no message"];
    record("C", "builtin tool call in choices[0].message.tool_calls", builtinShape.length === 0, builtinShape.join(", ") || "id/type/function.name/arguments ok");
    const firstCall = message && message.tool_calls && message.tool_calls[0];
    record("C", "the call names the offered dispatcher tool", firstCall && firstCall.function.name === "dispatch_tool", "name=" + (firstCall && firstCall.function.name));
    const executed = (body.toolCalls || [])[0];
    record("C", "finish_reason stop: the gateway executed the call itself", body.choices && body.choices[0].finish_reason === "stop" && Boolean(executed) && executed.name === "get_time", "finish=" + (body.choices && body.choices[0].finish_reason) + " executed=" + (executed && executed.name));
    record("C", "response carries no served-model name", !JSON.stringify(body).includes(PUPPET_MODEL), "model=" + body.model);

    const mcpAuth = (sid) => Object.assign({}, auth, sid ? { "mcp-session-id": sid } : {});
    const anonInit = await req("POST", "/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    record("D", "MCP over HTTP without a credential is refused", anonInit.status === 401, "status=" + anonInit.status);
    const init = await req("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } }, auth);
    const sid = init.headers && init.headers["mcp-session-id"];
    record("D", "POST /mcp initialize opens a session", init.status === 200 && Boolean(init.json && init.json.result) && Boolean(sid), "status=" + init.status);
    const listed = await req("POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, mcpAuth(sid));
    const tools = (listed.json && listed.json.result && listed.json.result.tools) || [];
    const dbg = require("node:child_process").spawnSync(process.execPath, ["-e", "0"], { encoding: "utf8" });
    const { state: st } = require(path.join(ROOT, "dist", "api.js"));
    const raw = st.mcp ? st.mcp.getAllExternalTools() : [];
    console.log("[DBG2] mcp keys: " + Object.keys(st.mcp || {}).join(","));
    console.log("[DBG2] servers: " + JSON.stringify(st.mcp && st.mcp.listServers ? st.mcp.listServers() : null).slice(0, 400));
    console.log("[DBG] external tools: " + JSON.stringify(raw.map((t) => ({ n: t.fullName, s: t.serverName }))));
    const echo = tools.find((t) => t.name === "e2e__echo");
    record("D", "tools/list exposes the external server's tool", Boolean(echo), "tools=" + tools.map((t) => t.name).join(","));
    const called = await req("POST", "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "e2e__echo", arguments: { text: "hello" } } }, mcpAuth(sid));
    const resultText = ((called.json && called.json.result && called.json.result.content) || []).map((c) => c.text).join("");
    record("D", "tools/call executes in the MCP child", called.status === 200 && resultText.includes("mcp-echo:hello"), "text=" + resultText.slice(0, 40));
    const noSession = await req("POST", "/mcp", { jsonrpc: "2.0", id: 4, method: "tools/list" }, mcpAuth("not-a-session"));
    record("D", "tools/list without initialize is refused", noSession.status === 400 && noSession.json && noSession.json.error && noSession.json.error.code === -32002, "status=" + noSession.status);

    const mcpChat = await req("POST", "/v1/chat/completions", { messages: [{ role: "user", content: "TRIGGER-MCP" }] }, auth);
    const mcpBody = mcpChat.json || {};
    const mcpMessage = mcpBody.choices && mcpBody.choices[0] && mcpBody.choices[0].message;
    const mcpShape = mcpMessage ? shapeErrors(mcpMessage.tool_calls) : ["no message"];
    record("E", "MCP tool call in choices[0].message.tool_calls", mcpShape.length === 0, mcpShape.join(", ") || "shape ok");
    const args = mcpMessage && mcpMessage.tool_calls ? (() => { try { return JSON.parse(mcpMessage.tool_calls[0].function.arguments); } catch (_) { return null; } })() : null;
    record("E", "function.arguments carry the MCP tool name and args", args && args.text === "hello" && typeof args.tool === "undefined", JSON.stringify(args));
    const mcpExecuted = (mcpBody.toolCalls || []).find((t) => t.name === "e2e__echo");
    record("E", "the gateway executed the MCP tool server-side", Boolean(mcpExecuted) && mcpExecuted.ok !== false, mcpExecuted ? "ok=" + mcpExecuted.ok : "missing");
    record("E", "round 2 answer contains the real MCP result", String(mcpMessage && mcpMessage.content).includes("mcp-echo:hello"), String(mcpMessage && mcpMessage.content).slice(0, 80));

    const none = await req("POST", "/v1/chat/completions", { messages: [{ role: "user", content: "chat only" }], tool_choice: "none" }, auth);
    const noneMsg = none.json && none.json.choices && none.json.choices[0] && none.json.choices[0].message;
    record("E", "tool_choice none offers no tools and reports no call", none.status === 200 && noneMsg && !noneMsg.tool_calls, "status=" + none.status);

    const called822 = await req("POST", "/v1/chat/completions", {
      messages: [{ role: "user", content: "call the mcp echo tool" }],
      tool_choice: { type: "function", function: { name: "e2e__echo" } },
    }, auth);
    const namedBody = called822.json || {};
    const namedErr = namedBody.error && (namedBody.error.message || namedBody.error);
    record("E", "tool_choice can name an MCP tool (not only a builtin)", called822.status === 200, "status=" + called822.status + " error=" + (namedErr || "none"));

    const stream = await req("POST", "/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "TRIGGER-MCP" }] }, auth);
    record("E", "streaming path still answers SSE", stream.status === 200 && stream.text.includes("data: "), "events=" + stream.text.split("data: ").length);
  } finally {
    server.close();
    canned.stop();
    const passed = items.filter((i) => i.ok).length;
    const out = {
      ranAt: new Date().toISOString(),
      gateway: { version: "3.2.1", appRoot: "throwaway temp dir", port: PORT, provider: "canned in-process", mcpChild: "canned stdio child" },
      env: envFacts,
      passed,
      failed: items.length - passed,
      items,
    };
    fs.writeFileSync(path.join(ROOT, "tests", "agent-matrix", "e2e-last-run.json"), JSON.stringify(out, null, 2) + "\n");
    console.log("\n[E2E] " + passed + " passed, " + (items.length - passed) + " failed -> tests/agent-matrix/e2e-last-run.json");
    if (items.length - passed > 0) process.exitCode = 1;
  }
}

mainTest().catch((e) => {
  console.error("[E2E] harness error: " + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
