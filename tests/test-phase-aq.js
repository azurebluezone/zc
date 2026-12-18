// Tests for Phase AQ (Batch 2 — mission waste + correctness). Boots the
// real server on PORT 5051 with a fresh temp DATA_DIR and a canned
// provider, then proves each audit/review item is fixed — and that
// legitimate use still works:
//   D-12: debate + challenge answers are KEPT and reach the combiner —
//         the final actually contains them (4-agent mission, 3N+1 calls).
//   D-13: /v1/models hides a disabled provider's models (JOIN).
//   D-14: /v1/chat/completions sends a BOUNDED multi-turn history —
//         earlier turns reach the model; 15 turns are capped to 10.
//   D-15: trimMessages caps a provider call at SESSION_MAX_BYTES — an
//         oversized message set is trimmed before the call, newest kept.
//   D-16: disabling a provider does NOT delete its models — a real
//         reboot keeps the rows, and re-enabling serves them again.
//   D-17: /api/input gets persona + context pack + tools through the
//         same shared runChatLoop as /v1/chat/completions.
//   D-18: handleChatStream validates BEFORE sending headers — a bad
//         input answers JSON 400 on the SSE path, never 200+error.
//   D-19: ONE mission implementation remains — api.js holds only the
//         thin wrapper over mission-executor.executeMission.
//   D-20: capability NULL means DENY in provider/index.js (and
//         provider/tools.js + model-registry.js agree); an explicit
//         {tools:true} still allows tools.
//
// Run: node tests/test-phase-aq.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("node:child_process");

const TEST_PORT = 5051;
const CANNED_PORT = 5175;
const START_PORT = 5056;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aq-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aq-data-"));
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
const ROOT = path.join(__dirname, "..");

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name + (detail === undefined ? "" : " — " + detail));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Copy a tree without the excluded top-level names (runtime state, the
// built dist/, VCS metadata). Used for the D-16 reboot child so the
// start-all launcher runs from its own isolated checkout.
function copyTreeExcept(src, dest, excluded) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excluded.indexOf(entry.name) !== -1) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyTreeExcept(s, d, []);
    } else if (entry.isSymbolicLink()) {
      try { fs.symlinkSync(fs.readlinkSync(s), d); } catch (_) { fs.copyFileSync(fs.realpathSync(s), d); }
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS_OPENAI = "0";
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state, callModel } = require("../api");
const providerIndex = require("../provider/index");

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
  const text = await res.text();
  return { status: res.status, text };
}

async function reqPort(port, method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  let body = undefined;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await fetch("http://127.0.0.1:" + port + route, { method, headers, body });
  const text = await res.text();
  return { status: res.status, text };
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

// Every provider request the canned server sees, in order.
const seenRequests = [];

// The canned provider answers by phase (the message text names it), so
// the test can see exactly what the gateway sent to the model.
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
      const messages = Array.isArray(body.messages) ? body.messages : [];
      seenRequests.push({
        model: body.model || "",
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        messages: messages.map((m) => ({ role: m.role, content: String(m.content || "") })),
      });
      const allText = messages.map((m) => String(m.content || "")).join("\n");
      let content;
      if (allText.indexOf("Combine these verified answers") !== -1) {
        const combineMsg = messages.find((m) => String(m.content || "").indexOf("Combine these verified answers") !== -1);
        content = "COMBINED: " + (combineMsg ? combineMsg.content : "");
      } else if (allText.indexOf("Debate:") !== -1) {
        content = "DEBATE-ONLY-MARKER from canned agent: I disagree with the phase-1 answer because the evidence in `src/app.js` line 42 says otherwise, and unit tests passed.";
      } else if (allText.indexOf("Challenge the claims") !== -1) {
        content = "CHALLENGE-ONLY-MARKER from canned agent: the claim needs a test in `src/app.js` line 42; unit tests ran and passed.";
      } else {
        content = "ECHO: " + JSON.stringify(messages.map((m) => m.role + ":" + String(m.content || "").slice(0, 200)));
      }
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const frame = (delta, finish) => "data: " + JSON.stringify({
          id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + "\n\n";
        const half = Math.floor(content.length / 2);
        res.write(frame({ content: content.slice(0, half) }, null));
        res.write(frame({ content: content.slice(half) }, null));
        res.write(frame({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await reqPort(port, "GET", "/health", {});
      if (res.status === 200 && parse(res.text).ok) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

async function postStream(route, key, payload) {
  const headers = { "content-type": "application/json", connection: "close" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  return { status: res.status, contentType: res.headers.get("content-type"), raw };
}

function modelAliases(route) {
  const b = parse(route.text);
  return (b.data || []).map((d) => d.id);
}

const MISSION_INPUT = "fix the slow checkout: it crashes, memory leak, security vulnerability, and needs tests";

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(TEST_PORT, 30000));

  const admin = state.auth.createUser({ name: "phaseaq-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseaq-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── D-12: debate + challenge answers reach the combiner ─────────────
  const mark0 = seenRequests.length;
  const mission = await req("POST", "/v1/mission", { key: adminKey, body: { input: MISSION_INPUT } });
  const mBody = parse(mission.text);
  check("mission answers 200", mission.status === 200 && mBody.ok === true);
  const mAgents = Array.isArray(mBody.agents) ? mBody.agents : [];
  check("mission uses more than one agent", mAgents.length >= 2);
  check(
    "mission call count is phase1 N + debate N + challenge N + combine 1",
    mBody.callsUsed === mAgents.length * 3 + 1,
    "callsUsed=" + mBody.callsUsed + " agents=" + mAgents.length,
  );
  const p2 = (mBody.phases && mBody.phases.phase2) || {};
  check("debate answers are kept (one per agent)", Array.isArray(p2.debate) && p2.debate.length === mAgents.length);
  check("challenge answers are kept (one per agent)", Array.isArray(p2.challenge) && p2.challenge.length === mAgents.length);
  check(
    "D-12: the final contains debate answers",
    typeof mBody.final === "string" && mBody.final.indexOf("DEBATE-ONLY-MARKER") !== -1,
  );
  check(
    "D-12: the final contains challenge answers",
    typeof mBody.final === "string" && mBody.final.indexOf("CHALLENGE-ONLY-MARKER") !== -1,
  );
  check(
    "D-12: the combiner saw the debate context (provider got it)",
    seenRequests.slice(mark0).some((r) =>
      r.messages.some((m) => m.content.indexOf("DEBATE-ONLY-MARKER") !== -1),
    ),
  );

  // ── D-14: bounded multi-turn history reaches the model ──────────────
  const hist = [
    { role: "user", content: "first question about architecture" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question about tests" },
    { role: "assistant", content: "second answer" },
    { role: "user", content: "Say hello" },
  ];
  const mark1 = seenRequests.length;
  const chat3 = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: hist } });
  check("3-turn chat answers 200", chat3.status === 200);
  const chatReq = seenRequests[seenRequests.length - 1];
  check(
    "D-14: earlier turns reach the model",
    !!chatReq && chatReq.messages.some((m) => m.content.indexOf("first question about architecture") !== -1) &&
      chatReq.messages.some((m) => m.content.indexOf("second question about tests") !== -1),
  );
  check(
    "D-14: the last user message still routes the chat",
    !!chatReq && chatReq.messages[chatReq.messages.length - 1].content === "Say hello",
  );
  const longHist = [];
  for (let i = 0; i < 15; i++) {
    longHist.push({ role: "user", content: "turn number " + i });
    longHist.push({ role: "assistant", content: "reply " + i });
  }
  longHist.push({ role: "user", content: "Say hello" });
  const mark2 = seenRequests.length;
  const chatLong = await req("POST", "/v1/chat/completions", { key: userKey, body: { messages: longHist } });
  check("15-turn chat answers 200", chatLong.status === 200);
  const longReq = seenRequests[seenRequests.length - 1];
  const longTurns = longReq ? longReq.messages.filter((m) => m.role !== "system") : [];
  check("D-14: 15 turns are capped to MAX_HISTORY (10)", longTurns.length <= 10, "turns=" + longTurns.length);
  check(
    "D-14: the newest turn survives the cap",
    longTurns.length > 0 && longTurns[longTurns.length - 1].content === "Say hello",
  );
  void mark1;
  void mark2;

  // ── D-15: SESSION_MAX_BYTES caps a provider call ────────────────────
  const big = [];
  for (let i = 0; i < 30; i++) big.push({ role: "user", content: "filler-" + i + "-" + "x".repeat(100 * 1024) });
  big.push({ role: "user", content: "Say hello" });
  const mark3 = seenRequests.length;
  const bigOut = await callModel("team-heart", big, { callsUsed: 0, maxCalls: 6 }, undefined, { usage: { route: "aq" }, context: {} });
  check("oversized call still answers", bigOut.ok === true);
  const bigReq = seenRequests[seenRequests.length - 1];
  const bigBytes = bigReq ? Buffer.byteLength(JSON.stringify(bigReq.messages), "utf8") : 0;
  check("D-15: the provider call stays within SESSION_MAX_BYTES (2MB)", bigBytes <= 2097152, "bytes=" + bigBytes);
  check(
    "D-15: the newest message survives the trim",
    !!bigReq && bigReq.messages[bigReq.messages.length - 1].content === "Say hello",
  );
  check(
    "D-15: oldest messages were dropped, not the newest",
    !!bigReq && bigReq.messages.length < big.length,
    "sent=" + big.length + " kept=" + (bigReq ? bigReq.messages.length : 0),
  );
  void mark3;

  // ── D-17: /api/input gets persona + pack + tools ────────────────────
  // The persona is proved through seenRequests (the full system prompt
  // the model received), not the reply echo: the echo shows only the
  // first 200 chars of each message, and the Phase AR identity block
  // now precedes the persona, so "You are Code Guru" sits past the
  // echo window. Widening the echo is not an option — longer Phase 1
  // answers crowd the debate/challenge notes out of the combiner's
  // capped context (D-12). The request log is the direct observation.
  const markWeb = seenRequests.length;
  const web = await req("POST", "/api/input", { key: userKey, body: { input: "Review this code for a design pattern issue" } });
  const webBody = parse(web.text);
  check("web chat answers 200", web.status === 200 && typeof webBody.reply === "string");
  check(
    "D-17: web chat uses the routed agent persona (not the generic prompt)",
    seenRequests.slice(markWeb).some((r) =>
      r.messages.some((m) => m.role === "system" && m.content.indexOf("You are Code Guru") !== -1),
    ),
  );
  const webStream = await postStream("/api/input", userKey, { input: "Say hello", stream: true });
  check("D-17: web stream answers 200 SSE with [DONE]", webStream.status === 200 && webStream.raw.indexOf("[DONE]") !== -1);

  // ── D-18: SSE validates before headers ──────────────────────────────
  const badStream = await postStream("/v1/chat/completions", userKey, { stream: true, messages: [] });
  check("D-18: bad input on the SSE path is JSON 400, not 200", badStream.status === 400);
  check(
    "D-18: the 400 body is JSON, not an SSE error event",
    badStream.contentType.indexOf("application/json") !== -1 && badStream.raw.indexOf("event: error") === -1,
  );
  const goodStream = await postStream("/v1/chat/completions", userKey, { stream: true, messages: [{ role: "user", content: "Say hello" }] });
  check("D-18: a good stream still answers 200 SSE with [DONE]", goodStream.status === 200 && goodStream.raw.indexOf("[DONE]") !== -1);

  // ── D-19: one mission implementation ────────────────────────────────
  const apiSrc = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  const execSrc = fs.readFileSync(path.join(ROOT, "modules", "mission", "mission-executor.js"), "utf8");
  check(
    "D-19: api.js holds no second copy of the mission flow",
    apiSrc.indexOf("Phase 1: each selected agent answers once") === -1 &&
      apiSrc.indexOf("dispatchMessage") === -1 &&
      apiSrc.indexOf("executeSingle") === -1,
  );
  check(
    "D-19: the mission lives in mission-executor.executeMission",
    execSrc.indexOf("async function executeMission") !== -1 &&
      apiSrc.indexOf("executeMission(text, state.pool") !== -1,
  );

  // ── D-20: capability NULL means deny (provider/index.js) ────────────
  const cfg = { id: "custom_1", type: "openai", baseUrl: "http://127.0.0.1:" + CANNED_PORT + "/v1", key: "x" };
  const toolArg = [{ type: "function", function: { name: "get_time", description: "d", parameters: { type: "object", properties: {} } } }];
  const chatDirect = async (caps) => {
    const mark = seenRequests.length;
    const out = await providerIndex.chat({
      config: cfg, model: REAL_MODEL, apiModel: REAL_MODEL,
      messages: [{ role: "user", content: "hi" }],
      tools: toolArg,
      ...(caps === undefined ? {} : { capabilities: caps }),
    });
    const last = seenRequests[seenRequests.length - 1];
    return { out, toolsSent: last ? last.tools : -1, seen: seenRequests.length > mark };
  };
  state.db.prepare("UPDATE models SET supports_tools = NULL WHERE provider = 'custom_1' AND name = ?").run(REAL_MODEL);
  const nullNoCap = await chatDirect(undefined);
  check("D-20: NULL capability + no explicit caps sends no tools", nullNoCap.out.ok === true && nullNoCap.toolsSent === 0);
  const nullExplicit = await chatDirect({ tools: true });
  check("D-20: NULL capability + explicit {tools:true} still sends tools", nullExplicit.out.ok === true && nullExplicit.toolsSent === 1);
  state.db.prepare("UPDATE models SET supports_tools = 1 WHERE provider = 'custom_1' AND name = ?").run(REAL_MODEL);
  const oneNoCap = await chatDirect(undefined);
  check("D-20: supports_tools=1 sends tools without explicit caps", oneNoCap.out.ok === true && oneNoCap.toolsSent === 1);
  state.db.prepare("UPDATE models SET supports_tools = 0 WHERE provider = 'custom_1' AND name = ?").run(REAL_MODEL);
  const zeroNoCap = await chatDirect(undefined);
  check("D-20: supports_tools=0 sends no tools", zeroNoCap.out.ok === true && zeroNoCap.toolsSent === 0);
  const zeroExplicit = await chatDirect({ tools: true });
  check("D-20: supports_tools=0 + explicit {tools:true} still sends tools (explicit wins)", zeroExplicit.out.ok === true && zeroExplicit.toolsSent === 1);
  state.db.prepare("UPDATE models SET supports_tools = NULL WHERE provider = 'custom_1' AND name = ?").run(REAL_MODEL);

  // ── D-13 + D-16: disable hides, reboot keeps, re-enable serves ──────
  const models0 = await req("GET", "/v1/models", { key: adminKey });
  const aliases0 = modelAliases(models0);
  check("baseline /v1/models lists custom_1 aliases", aliases0.indexOf("code-arch") !== -1);
  const disabled = state.db.prepare("UPDATE providers SET enabled = 0 WHERE id = 'custom_1'").run();
  check("custom_1 disabled in the DB", disabled.changes === 1);
  const modelsOff = await req("GET", "/v1/models", { key: adminKey });
  check(
    "D-13: a disabled provider's models leave /v1/models",
    modelAliases(modelsOff).indexOf("code-arch") === -1,
  );
  // Reboot on another port, same DATA_DIR (same models.db). The child
  // boots through the real launcher — `node start.js --start-all -s` —
  // which rebuilds dist/ from source and serves dist/api.js from it.
  // (Before the start-all fix this spawn used `node api.js` directly,
  // because the dist copy could not require ./package.json — the
  // MODULE_NOT_FOUND this fix removes.) The child runs from an
  // isolated copy of the repo: start-all's cleanup kills sibling
  // `node api.js` processes from its own project dir, and a copy keeps
  // the reboot apart from the runbook tree this test runs from.
  const childRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aq-reboot-"));
  copyTreeExcept(ROOT, childRoot, ["dist", "data", "logs", "cache", "locks", ".verify", ".git", "node_modules"]);
  const startLogFile = path.join(TMP, "start.log");
  const startOut = fs.openSync(startLogFile, "a");
  const childEnv = Object.assign({}, process.env, {
    APP_ROOT: childRoot,
    PORT: String(START_PORT),
    BIND_HOST: "127.0.0.1",
    ZC_DIST_DIR: path.join(childRoot, "dist"),
  });
  const child = spawn(process.execPath, [path.join(childRoot, "start.js"), "--start-all", "-s"], {
    cwd: childRoot, env: childEnv, stdio: ["ignore", startOut, startOut],
  });
  check("rebooted server comes up", await waitHealth(START_PORT, 60000));
  let modelsReboot = { status: 0, text: "{}" };
  try {
    modelsReboot = await reqPort(START_PORT, "GET", "/v1/models", { key: adminKey });
  } catch (e) {
    check("rebooted server answers /v1/models", false, String(e && e.message ? e.message : e));
  }
  check(
    "D-16: after reboot the disabled provider is still not served",
    modelAliases(modelsReboot).indexOf("code-arch") === -1,
  );
  try {
    child.kill("SIGKILL");
  } catch (_) {}
  await sleep(500);
  fs.rmSync(childRoot, { recursive: true, force: true });
  const rowsAfterReboot = state.db.prepare("SELECT COUNT(*) c FROM models WHERE provider = 'custom_1'").get().c;
  check("D-16: the disabled provider's model rows survive the reboot", rowsAfterReboot > 0, "rows=" + rowsAfterReboot);
  const enabled = state.db.prepare("UPDATE providers SET enabled = 1 WHERE id = 'custom_1'").run();
  check("custom_1 re-enabled in the DB", enabled.changes === 1);
  const modelsBack = await req("GET", "/v1/models", { key: adminKey });
  check(
    "D-16: re-enabling serves the models again without re-seeding",
    modelAliases(modelsBack).indexOf("code-arch") !== -1,
  );

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exit(1);
});
