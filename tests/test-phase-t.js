// Tests for Phase T (admin mutations: gaps #8, #116, #117). Boots the
// real server on a test port with a fresh temp DATA_DIR, a canned
// provider (records the system prompt, so the runtime config's live
// effect on the context budget and the memory cap is provable), a
// canned search server (proves web_search_max_results takes effect),
// and a canned MCP server (proves add/remove connects and persists).
// EXTERNAL_MCP_CONFIG + MCP_CLIENTS_FILE point at temp files, and
// MCP_ALLOW_PRIVATE_URLS=1 lets the test add a loopback MCP server;
// the loopback rejection without the flag is covered by the unit tests
// (external-mcp/test-external-mcp.js). The real internet is never
// touched.
//
// Run: node tests/test-phase-t.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5135;
const CANNED_PORT = 5136;
const SEARCH_PORT = 5137;
const MCP_PORT = 5138;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-t-"));
const MCP_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-t-mcp-"));
const SERVERS_FILE = path.join(MCP_TMP, "servers.json");
const CLIENTS_FILE = path.join(MCP_TMP, "mcp-clients.json");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const CODE_INPUT = "Review this code for a design pattern issue";
const SSOT_HEAD = "PHASE-T-SSOT-HEAD";
const SSOT_TAIL = "PHASE-T-SSOT-TAIL";
const SEARCH_MARKER = "PHASE-T-SEARCH-MARKER";
const SEARCH_URL = "https://example.com/phase-t-dhaka";
const MCP_URL = "http://127.0.0.1:" + MCP_PORT + "/mcp";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.WEB_SEARCH_URL = "http://127.0.0.1:" + SEARCH_PORT + "/html/";
process.env.EXTERNAL_MCP_CONFIG = SERVERS_FILE;
process.env.MCP_CLIENTS_FILE = CLIENTS_FILE;
process.env.MCP_ALLOW_PRIVATE_URLS = "1";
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

function readServersFile() {
  try {
    return JSON.parse(fs.readFileSync(SERVERS_FILE, "utf8")).servers || [];
  } catch (_) {
    return [];
  }
}

// The system prompt the canned provider last saw (messages[0].content).
let lastSystemPrompt = "";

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
        message: { role: "assistant", content: "Here is the answer, and I am " + REAL_MODEL + "." },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

const searchServer = http.createServer((req, res) => {
  const page =
    "<html><body>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + "&rut=abc\">" + SEARCH_MARKER + " Dhaka weather</a></h2>" +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + '&rut=abc">sunny and 32C in Dhaka</a>' +
    "</div></div>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/weather-bd") + '">Bangladesh weather today</a></h2>' +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/weather-bd") + '">forecast for Dhaka</a>' +
    "</div></div>" +
    "</body></html>";
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});

const mcpServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    res.writeHead(200, { "content-type": "application/json" });
    if (body.method === "initialize") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "phase-t-mcp", version: "1.0.0" } } }));
    } else if (body.method === "tools/list") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "phase_t_tool", description: "test tool", inputSchema: { type: "object", properties: {} } }] } }));
    } else {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id || 0, result: {} }));
    }
  });
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => searchServer.listen(SEARCH_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => mcpServer.listen(MCP_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phaset-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaset-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── A project with a long SSOT (head + tail markers) ──
  const proj = await state.workingDir.createProject({ name: "phase-t-shop" });
  check("project created", fs.existsSync(proj.workingDir));
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_HEAD + "\n" + "The shop sells shoes for 500 taka. ".repeat(40) + "\n" + SSOT_TAIL + "\n", "utf8");
  fs.writeFileSync(wsPaths.syllabus, "# Syllabus\nPHASE-T-SYLLABUS-RULE\nRule 1: never invent a price.\n", "utf8");

  async function chat(input) {
    const r = await post("/v1/chat/completions", userKey, {
      project: "phase-t-shop",
      messages: [{ role: "user", content: input }],
      stream: false,
    });
    check("chat status 200 for " + input.slice(0, 30), r.status === 200);
    return r;
  }

  // ── #8: config read + validation ──
  const cfgList = await get("/api/config", adminKey);
  check("config list status 200", cfgList.status === 200);
  check("config list carries runtime defaults", cfgList.body.runtime && cfgList.body.runtime.context_budget_total === 6000 && cfgList.body.runtime.web_search_max_results === 5);
  check("config list forbidden for a regular user", (await get("/api/config", userKey)).status === 403);
  check("config list needs auth", (await get("/api/config")).status === 401);

  const setOk = await post("/api/config", adminKey, { key: "context_budget_total", value: 8000 });
  check("config set status 200", setOk.status === 200);
  check("config set returns the value", setOk.body.ok === true && setOk.body.key === "context_budget_total" && setOk.body.value === 8000 && setOk.body.source === "db");
  const cfgOne = await get("/api/config?key=context_budget_total", adminKey);
  check("config single key reads the runtime value", cfgOne.status === 200 && cfgOne.body.value === 8000 && cfgOne.body.source === "runtime");
  await post("/api/config", adminKey, { key: "context_budget_total", value: 6000 });

  check("config set rejects a secret key", (await post("/api/config", adminKey, { key: "CUSTOM_PROVIDER_1_KEY", value: "x" })).status === 400);
  check("config set rejects PORT", (await post("/api/config", adminKey, { key: "PORT", value: 9999 })).status === 400);
  check("config set rejects an unknown key", (await post("/api/config", adminKey, { key: "nope_key", value: 1 })).status === 400);
  check("config set rejects a string value", (await post("/api/config", adminKey, { key: "context_budget_total", value: "8000" })).status === 400);
  check("config set rejects an out-of-range value", (await post("/api/config", adminKey, { key: "context_budget_total", value: 999999 })).status === 400);
  check("config set rejects a missing value", (await post("/api/config", adminKey, { key: "context_budget_total" })).status === 400);
  check("config set forbidden for a regular user", (await post("/api/config", userKey, { key: "context_budget_total", value: 8000 })).status === 403);
  check("config set needs auth", (await post("/api/config", "", { key: "context_budget_total", value: 8000 })).status === 401);
  check("config missing key still 404", (await get("/api/config?key=DOES_NOT_EXIST_XYZ", adminKey)).status === 404);

  // ── #8 live effect: the context budget really trims the prompt ──
  await chat(CODE_INPUT);
  check("default budget keeps the SSOT tail", lastSystemPrompt.includes(SSOT_TAIL));
  await post("/api/config", adminKey, { key: "context_budget_total", value: 1000 });
  await chat(CODE_INPUT);
  // Phase AR (D-22): the persona reserves its space first. A budget the
  // persona already fills (code-guru's persona alone is ~1.5k chars)
  // leaves no pack at all — no trimmed pack, so no "...[context cut]"
  // marker. The cut is still provable: no SSOT layer (head gone) and no
  // syllabus layer (rule gone), while the persona itself survives.
  check("small budget cuts the context", !lastSystemPrompt.includes(SSOT_HEAD) && !lastSystemPrompt.includes("PHASE-T-SYLLABUS-RULE"));
  check("small budget keeps the persona", lastSystemPrompt.includes("You are Code Guru"));
  check("small budget drops the SSOT tail", !lastSystemPrompt.includes(SSOT_TAIL));
  await post("/api/config", adminKey, { key: "context_budget_total", value: 6000 });

  // ── #8 live effect: the memory cap really keeps only N turns ──
  await post("/api/config", adminKey, { key: "agent_memory_max_entries", value: 2 });
  await chat(CODE_INPUT + " PHASE-T-TURN-ONE");
  await chat(CODE_INPUT + " PHASE-T-TURN-TWO");
  await chat(CODE_INPUT + " PHASE-T-TURN-THREE");
  await chat(CODE_INPUT);
  check("memory cap keeps 2 turns", lastSystemPrompt.includes("last 2 turns"));
  check("memory keeps turn two", lastSystemPrompt.includes("PHASE-T-TURN-TWO"));
  check("memory keeps turn three", lastSystemPrompt.includes("PHASE-T-TURN-THREE"));
  check("memory drops turn one", !lastSystemPrompt.includes("PHASE-T-TURN-ONE"));
  await post("/api/config", adminKey, { key: "agent_memory_max_entries", value: 10 });

  // ── #8 live effect: the search cap really limits results ──
  await post("/api/config", adminKey, { key: "web_search_max_results", value: 1 });
  const oneResult = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("search cap 1 returns one result", oneResult.status === 200 && Array.isArray(oneResult.body.results) && oneResult.body.results.length === 1);
  await post("/api/config", adminKey, { key: "web_search_max_results", value: 5 });
  const twoResults = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("search cap 5 returns both results", twoResults.status === 200 && Array.isArray(twoResults.body.results) && twoResults.body.results.length === 2);

  // ── #116: add a remote MCP server ──
  const added = await post("/api/mcp-remote/add", adminKey, { name: "phase-t-mcp", url: MCP_URL });
  check("mcp add status 200", added.status === 200);
  const addedRow = (added.body.servers || []).find((s) => s.name === "phase-t-mcp");
  check("added server is connected", addedRow && addedRow.status === "connected");
  check("added server lists its tool", addedRow && addedRow.tools === 1);
  check("servers.json holds the added entry", readServersFile().some((s) => s.name === "phase-t-mcp" && s.url === MCP_URL));
  check("mcp add rejects a duplicate name", (await post("/api/mcp-remote/add", adminKey, { name: "phase-t-mcp", url: MCP_URL })).status === 400);
  check("mcp add rejects a bad name", (await post("/api/mcp-remote/add", adminKey, { name: "Bad Name!", url: MCP_URL })).status === 400);
  check("mcp add rejects an ftp URL", (await post("/api/mcp-remote/add", adminKey, { name: "phase-t-ftp", url: "ftp://example.com/mcp" })).status === 400);
  check("mcp add forbidden for a regular user", (await post("/api/mcp-remote/add", userKey, { name: "phase-t-x", url: MCP_URL })).status === 403);
  check("mcp add needs auth", (await post("/api/mcp-remote/add", "", { name: "phase-t-x", url: MCP_URL })).status === 401);
  const listed = await get("/api/mcp-remote", adminKey);
  check("mcp list shows the added server", listed.status === 200 && (listed.body.servers || []).some((s) => s.name === "phase-t-mcp"));

  // ── #117: remove a remote MCP server ──
  const removed = await post("/api/mcp-remote/remove", adminKey, { name: "phase-t-mcp" });
  check("mcp remove status 200", removed.status === 200);
  check("removed server leaves the status", !(removed.body.servers || []).some((s) => s.name === "phase-t-mcp"));
  check("removed server leaves the file", !readServersFile().some((s) => s.name === "phase-t-mcp"));
  check("mcp remove of a missing name is 404", (await post("/api/mcp-remote/remove", adminKey, { name: "phase-t-mcp" })).status === 404);
  check("mcp remove forbidden for a regular user", (await post("/api/mcp-remote/remove", userKey, { name: "phase-t-mcp" })).status === 403);
  check("mcp remove needs auth", (await post("/api/mcp-remote/remove", "", { name: "phase-t-mcp" })).status === 401);

  // ── New routes need auth ──
  check("config set needs auth (again)", (await post("/api/config", "", { key: "web_search_max_results", value: 5 })).status === 401);

  server.close();
  canned.close();
  searchServer.close();
  mcpServer.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(MCP_TMP, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_T_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_T_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_T_ERROR", e && e.stack ? e.stack : e);
  // The gateway server is listening at this point; exit outright so a
  // mid-test error cannot leave the process hanging on the open port.
  process.exit(1);
});
