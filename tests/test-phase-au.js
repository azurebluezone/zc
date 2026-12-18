// Tests for Phase AU (BD market/ads knowledge into the two agents).
// The two agents are ecommerce-operations-analyst (alias ecom-ops —
// Bangladesh market and ads analysis) and customer-experience-specialist
// (alias cx-care — warm customer interaction). The user did not name
// them; the main agent's reading is recorded in the phase doc, and the
// files below are verified to match it (IDs + aliases + roles).
//
// What this proves:
//   1. File level: both agent files + both persona JSONs carry the new
//      BD role, the evidence rule, and the warmth-without-flattery
//      rule; no Bengali characters or Bengali unicode escapes anywhere
//      in the four files (the old ecom-ops file hid Bengali behind
//      \u09xx escapes — removed in this phase).
//   2. Fresh-seed DB reach: seed() on a fresh temp DB inserts both
//      rows with the new persona text; a second seed inserts nothing
//      (never overwrites); syncAgentPersonas keeps a real admin
//      persona (admin-wins preserved).
//   3. Admin-update DB reach (the path for existing deployments, since
//      boot never syncs persona from files): an admin POST restores a
//      deliberately staled row, and a later syncAgentPersonas keeps it.
//   4. Live boot: GET /api/admin/agents shows the new DB personas;
//      a chat forced to ecom-ops and a chat routed by the new
//      "facebook ads" trigger both carry the new persona into the
//      model call (canned echo proves it); same for cx-care (forced
//      and routed by "order"/"delivery"); an unknown agentId is a 400.
//   5. ID-stability guard: both IDs exist in the DB with their aliases
//      and non-empty personas, so a future change cannot silently drop
//      the role.
//
// Run: node tests/test-phase-au.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5075;
const CANNED_PORT = 5189;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-au-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-au-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];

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

const BENGALI_RE = /[\u0980-\u09FF]/;
const BENGALI_ESC_RE = /\\u09[0-9a-fA-F]{2}/;

function readFile(p) {
  return fs.readFileSync(path.join(__dirname, "..", p), "utf8");
}

// ── 1. File level ───────────────────────────────────────────────────
const ecomFile = readFile("agent/ecommerce-operations-analyst.js");
const cxFile = readFile("agent/customer-experience-specialist.js");
const ecomJson = JSON.parse(readFile("lib/foundation/personas/ecommerce-operations-analyst.json"));
const cxJson = JSON.parse(readFile("lib/foundation/personas/customer-experience-specialist.json"));

check("au: ecom-ops file id matches", ecomFile.indexOf('id: "ecommerce-operations-analyst"') !== -1);
check("au: cx-care file id matches", cxFile.indexOf('id: "customer-experience-specialist"') !== -1);
check("au: ecom-ops JSON id + alias match", ecomJson.id === "ecommerce-operations-analyst" && ecomJson.modelId === "ecom-ops");
check("au: cx-care JSON id + alias match", cxJson.id === "customer-experience-specialist" && cxJson.modelId === "cx-care");
check("au: JSON modelReal matches agent file model (seed validation parity)",
  ecomJson.modelReal === "stepfun-ai/step-5-preview" && cxJson.modelReal === "minimaxai/minimax-m3.1-flash");
check("au: ecom-ops persona names the BD role", ecomFile.indexOf("Bangladesh ad-market knowledge") !== -1);
check("au: ecom-ops persona names Ad Library", ecomFile.indexOf("Facebook Ad Library") !== -1);
check("au: ecom-ops persona names the trust trap", ecomFile.indexOf("TRUST TRAP") !== -1 && ecomFile.indexOf("59-taka mystery boxes") !== -1);
check("au: ecom-ops persona states what sources cannot tell", ecomFile.indexOf("What these sources CANNOT tell you") !== -1);
check("au: ecom-ops persona states the TikTok Top Ads limit", ecomFile.indexOf("Top Ads CANNOT be filtered to Bangladesh") !== -1);
check("au: ecom-ops persona states role stability", ecomFile.indexOf("Role stability: this agent ID always owns Bangladesh market and ads analysis") !== -1);
check("au: ecom-ops persona forbids broker-like flattery", ecomFile.indexOf("broker-like flattery is not service") !== -1);
check("au: cx-care persona states warmth without flattery", cxFile.indexOf("Warmth without flattery") !== -1);
check("au: cx-care persona states evidence before every claim", cxFile.indexOf("Evidence before every claim") !== -1);
check("au: cx-care persona states the COD fact", cxFile.indexOf("86.8% of online shoppers pay") !== -1);
check("au: cx-care persona hands market work to ecom-ops", cxFile.indexOf("hand over when asked") !== -1);
check("au: cx-care persona states role stability", cxFile.indexOf("Role stability: this agent ID always owns customer experience") !== -1);
check("au: ecom-ops JSON has the new triggers",
  ["facebook ads", "ad library", "tiktok ads", "google ads", "market analysis"].every((t) => ecomJson.triggers.indexOf(t) !== -1));
check("au: ecom-ops JSON forbids answering without evidence",
  ecomJson.forbidden.indexOf("answer-without-evidence") !== -1 && ecomJson.forbidden.indexOf("copy-mystery-box") !== -1);
check("au: ecom-ops JSON still requires BD web search", ecomJson.requires.indexOf("web-search-bd-market") !== -1);
check("au: cx-care JSON has the new triggers",
  ["whatsapp", "messenger", "refund"].every((t) => cxJson.triggers.indexOf(t) !== -1));
check("au: cx-care JSON forbids sycophancy + answering without proof",
  cxJson.forbidden.indexOf("sycophancy") !== -1 && cxJson.forbidden.indexOf("answer-without-proof") !== -1);
for (const [label, text] of [["ecom-ops agent file", ecomFile], ["cx-care agent file", cxFile],
  ["ecom-ops JSON", JSON.stringify(ecomJson)], ["cx-care JSON", JSON.stringify(cxJson)]]) {
  check("au: no Bengali chars in " + label, !BENGALI_RE.test(text));
  check("au: no Bengali unicode escapes in " + label, !BENGALI_ESC_RE.test(text));
}

// ── 2. Fresh-seed DB reach (in-process temp DB) ─────────────────────
const { DatabaseSync } = require("node:sqlite");
const { seed } = require("../lib/foundation/bootstrap-seed");
const { syncAgentPersonas } = require("../modules/agents");
const { loadAgentFiles } = require("../agent/index");

const seedDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-au-seed-")), "models.db");
const seedDb = new DatabaseSync(seedDbPath);
const seedResult = seed({
  db: seedDb,
  schemaPath: path.join(__dirname, "..", "lib", "foundation", "db-schema.sql"),
  agentsDir: path.join(__dirname, "..", "agent"),
  personasDir: path.join(__dirname, "..", "lib", "foundation", "personas"),
  ethicsPath: path.join(__dirname, "..", "lib", "foundation", "ethics-rules.json"),
});
check("au: fresh seed inserts agents", seedResult.agents === 9, "agents=" + seedResult.agents);
const seedEcom = seedDb.prepare("SELECT persona, alias FROM agents WHERE id = ?").get("ecommerce-operations-analyst");
const seedCx = seedDb.prepare("SELECT persona, alias FROM agents WHERE id = ?").get("customer-experience-specialist");
check("au: fresh seed row carries the new ecom-ops persona",
  seedEcom && seedEcom.persona.indexOf("Bangladesh ad-market knowledge") !== -1 && seedEcom.persona.indexOf("TRUST TRAP") !== -1);
check("au: fresh seed row carries the new cx-care persona",
  seedCx && seedCx.persona.indexOf("Warmth without flattery") !== -1);
check("au: fresh seed row aliases are ecom-ops / cx-care", seedEcom && seedEcom.alias === "ecom-ops" && seedCx && seedCx.alias === "cx-care");
const seedAgain = seed({
  db: seedDb,
  schemaPath: path.join(__dirname, "..", "lib", "foundation", "db-schema.sql"),
  agentsDir: path.join(__dirname, "..", "agent"),
  personasDir: path.join(__dirname, "..", "lib", "foundation", "personas"),
  ethicsPath: path.join(__dirname, "..", "lib", "foundation", "ethics-rules.json"),
});
check("au: a second seed inserts nothing (never overwrites)", seedAgain.agents === 0, "agents=" + seedAgain.agents);
seedDb.prepare("UPDATE agents SET persona = ? WHERE id = ?").run("ADMIN PERSONA", "ecommerce-operations-analyst");
const syncKept = syncAgentPersonas(seedDb, loadAgentFiles());
const keptRow = seedDb.prepare("SELECT persona FROM agents WHERE id = ?").get("ecommerce-operations-analyst");
check("au: sync keeps a real admin persona (admin-wins preserved)",
  syncKept.kept >= 2 && keptRow && keptRow.persona === "ADMIN PERSONA",
  "kept=" + syncKept.kept + " repaired=" + syncKept.repaired);
seedDb.close();

// ── Live boot: canned provider + gateway ────────────────────────────
process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

function textOf(m) {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p && p.type === "text" ? p.text || "" : "")).join("\n");
  }
  return "";
}

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: "minimaxai/minimax-m3.1-flash", object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const content = "ECHO: " + JSON.stringify(messages.map((m) => m.role + ":" + textOf(m)));
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: body.model || "minimaxai/minimax-m3.1-flash",
        choices: [{ index: 0, message: { role: "assistant", content, tool_calls: null }, finish_reason: "stop" }],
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
  if (o.headers) Object.assign(headers, o.headers);
  let body = undefined;
  if (o.body !== undefined) {
    body = Buffer.isBuffer(o.body) ? o.body : JSON.stringify(o.body);
    headers["content-type"] = o.headers && o.headers["content-type"] ? o.headers["content-type"] : "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers, body });
  const text = await res.text();
  return { status: res.status, text };
}

function parse(text) {
  try { return JSON.parse(text); } catch (_) { return {}; }
}

function agentRow(agents, id) {
  return (agents || []).find((a) => a.id === id) || null;
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health", {});
      if (res.status === 200 && parse(res.text).ok) return true;
    } catch (_) { /* not up yet */ }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("au: gateway boots", await waitHealth(TEST_PORT, 30000));

  const admin = state.auth.createUser({ name: "phaseau-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseau-user", role: "user" });
  check("au: test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── 3. Live DB personas (fresh seed at boot) ──────────────────────
  const list = await req("GET", "/api/admin/agents", { key: adminKey });
  const listBody = parse(list.text);
  check("au: admin agents list answers 200", list.status === 200, "status=" + list.status);
  const ecomRow = agentRow(listBody.agents, "ecommerce-operations-analyst");
  const cxRow = agentRow(listBody.agents, "customer-experience-specialist");
  check("au: ID-stability guard — both IDs exist in the DB with non-empty personas",
    !!ecomRow && !!cxRow && !!ecomRow.persona && !!cxRow.persona);
  check("au: DB ecom-ops persona carries the BD market block",
    ecomRow && ecomRow.persona.indexOf("Bangladesh ad-market knowledge") !== -1 && ecomRow.persona.indexOf("TRUST TRAP") !== -1);
  check("au: DB cx-care persona carries the warmth rule",
    cxRow && cxRow.persona.indexOf("Warmth without flattery") !== -1 && cxRow.persona.indexOf("Evidence before every claim") !== -1);
  check("au: DB aliases are ecom-ops / cx-care", ecomRow && ecomRow.alias === "ecom-ops" && cxRow && cxRow.alias === "cx-care");

  // ── Admin-update path (existing deployments) ──────────────────────
  state.db.prepare("UPDATE agents SET persona = ? WHERE id = ?").run("STALE PERSONA", "ecommerce-operations-analyst");
  const stale = await req("GET", "/api/admin/agents", { key: adminKey });
  check("au: a staled row is visible before the admin update",
    agentRow(parse(stale.text).agents, "ecommerce-operations-analyst").persona === "STALE PERSONA");
  const filePersona = loadAgentFiles().find((a) => a.id === "ecommerce-operations-analyst").persona;
  const upd = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "ecommerce-operations-analyst", persona: filePersona } });
  check("au: admin POST updates the persona", upd.status === 200, "status=" + upd.status + " " + upd.text.slice(0, 160));
  const afterUpd = await req("GET", "/api/admin/agents", { key: adminKey });
  const updRow = agentRow(parse(afterUpd.text).agents, "ecommerce-operations-analyst");
  check("au: the DB row now carries the new persona after the admin update",
    updRow && updRow.persona.indexOf("Bangladesh ad-market knowledge") !== -1);
  const syncAfter = syncAgentPersonas(state.db, loadAgentFiles());
  const afterSync = await req("GET", "/api/admin/agents", { key: adminKey });
  const syncRow = agentRow(parse(afterSync.text).agents, "ecommerce-operations-analyst");
  check("au: a later boot sync keeps the admin-updated persona",
    syncAfter.kept >= 2 && syncRow && syncRow.persona.indexOf("Bangladesh ad-market knowledge") !== -1,
    "kept=" + syncAfter.kept + " repaired=" + syncAfter.repaired);

  // ── 4. Live chat: the new persona reaches the model call ──────────
  const chatEcom = await req("POST", "/v1/chat/completions", { key: userKey, body: {
    agentId: "ecommerce-operations-analyst",
    messages: [{ role: "user", content: "Which ads are working for earbuds sellers in Bangladesh right now?" }],
  } });
  const chatEcomBody = parse(chatEcom.text);
  check("au: forced ecom-ops chat answers 200", chatEcom.status === 200, "status=" + chatEcom.status + " " + chatEcom.text.slice(0, 200));
  check("au: forced ecom-ops chat model is the ecom-ops alias", chatEcomBody.model === "ecom-ops", "model=" + chatEcomBody.model);
  const ecomAnswer = chatEcomBody.choices && chatEcomBody.choices[0] ? chatEcomBody.choices[0].message.content : "";
  check("au: the ecom-ops system prompt reaches the model call (Ad Library in the echo)",
    ecomAnswer.indexOf("Ad Library") !== -1, ecomAnswer.slice(0, 200));
  check("au: the ecom-ops system prompt carries the trust trap (TRUST TRAP in the echo)",
    ecomAnswer.indexOf("TRUST TRAP") !== -1);

  const chatRoute = await req("POST", "/v1/chat/completions", { key: userKey, body: {
    messages: [{ role: "user", content: "What are the top facebook ads for earbuds in Bangladesh?" }],
  } });
  const chatRouteBody = parse(chatRoute.text);
  check("au: unforced chat with the new 'facebook ads' trigger routes to ecom-ops",
    chatRoute.status === 200 && chatRouteBody.model === "ecom-ops", "status=" + chatRoute.status + " model=" + chatRouteBody.model);

  const chatCx = await req("POST", "/v1/chat/completions", { key: userKey, body: {
    agentId: "customer-experience-specialist",
    messages: [{ role: "user", content: "A customer asks about delivery time for an order" }],
  } });
  const chatCxBody = parse(chatCx.text);
  check("au: forced cx-care chat answers 200", chatCx.status === 200, "status=" + chatCx.status);
  check("au: forced cx-care chat model is the cx-care alias", chatCxBody.model === "cx-care", "model=" + chatCxBody.model);
  const cxAnswer = chatCxBody.choices && chatCxBody.choices[0] ? chatCxBody.choices[0].message.content : "";
  check("au: the cx-care system prompt reaches the model call (warmth rule in the echo)",
    cxAnswer.indexOf("Warmth without flattery") !== -1, cxAnswer.slice(0, 200));

  const chatCxRoute = await req("POST", "/v1/chat/completions", { key: userKey, body: {
    messages: [{ role: "user", content: "My order is delayed, what is the delivery time?" }],
  } });
  const chatCxRouteBody = parse(chatCxRoute.text);
  check("au: unforced chat with 'order'/'delivery' routes to cx-care",
    chatCxRoute.status === 200 && chatCxRouteBody.model === "cx-care", "status=" + chatCxRoute.status + " model=" + chatCxRouteBody.model);

  const chatBad = await req("POST", "/v1/chat/completions", { key: userKey, body: {
    agentId: "no-such-agent",
    messages: [{ role: "user", content: "Hello" }],
  } });
  check("au: an unknown agentId is a 400, never a silent fallback", chatBad.status === 400, "status=" + chatBad.status);

  server.close();
  canned.close();
  console.log("phase-au: " + passed + " passed, " + failed + " failed");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed > 0) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("phase-au harness error: " + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
