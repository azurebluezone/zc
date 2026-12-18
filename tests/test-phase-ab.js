// Tests for Phase AB (emoji strip, gap #48). Boots the real server on
// PORT 5050 with a fresh temp DATA_DIR and a canned provider, then proves
// the strip runs exactly where the old code ran it — on diagnostic text
// that reaches the client — and nowhere else:
//  - chat: a malformed [CALL:] marker's skipped snippet is stripped,
//    while the model answer itself keeps its emoji;
//  - mission: the verifyCodeClaims issue strings carry no emoji, while
//    the phase-1 answers and the final keep theirs.
// No provider key is set; the canned provider is keyless loopback.
// Every emoji below is a \u{...} escape on purpose: a literal ZWJ or
// variation selector in a source file would trip the hidden-char guard.
//
// Run: node tests/test-phase-ab.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5159;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ab-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ab-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ab-model";
const SMILE = "\u{1F600}";
const PARTY = "\u{1F389}";
const CHECK = "\u{2705}";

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

// Same emoji set as the strip regex, for asserting "no emoji here".
const EMOJI_DETECT = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B05}-\u{2B07}\u{2B1B}\u{2B1C}\u{2B50}\u{2B55}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{00A9}\u{00AE}\u{203C}\u{2049}\u{2122}\u{2139}\u{2194}-\u{21AA}\u{231A}\u{231B}\u{2328}\u{23CF}\u{23E9}-\u{23F3}\u{23F8}-\u{23FA}\u{24C2}\u{25AA}\u{25AB}\u{25B6}\u{25C0}\u{25FB}-\u{25FE}\u{2934}\u{2935}\u{3030}\u{303D}\u{3297}\u{3299}\u{E0020}-\u{E007F}]/u;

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
      const firstUser = userTexts.length ? userTexts[0] : "";
      let content;
      if (firstUser.indexOf("EMOJI-SNIPPET") !== -1) {
        // Malformed marker (empty agent id) + emoji on both sides.
        content = "Sure " + SMILE + " [CALL:] do it [/CALL] done " + PARTY;
      } else if (firstUser.indexOf("EMOJI-CLAIM") !== -1) {
        // Unsupported claim ("trust me" / "it will work") wrapped in emoji.
        content = "Trust me " + SMILE + " it will work " + CHECK + " — fixed in lib/foo.js:12, tested";
      } else {
        content = "Plain answer, no marker.";
      }
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: parsed.model || REAL_MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content, tool_calls: null },
          finish_reason: "stop",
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

  const admin = state.auth.createUser({ name: "phaseab-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;

  const agents = await get("/api/agents", adminKey);
  check("agents list loads", agents.status === 200 && Array.isArray(agents.body.agents) && agents.body.agents.length >= 2);
  const source = agents.body.agents[0];

  // ── Chat: malformed marker → skipped snippet is stripped, answer is not ──
  const chat = await post("/v1/chat/completions", adminKey, {
    agentId: source.id,
    messages: [{ role: "user", content: "EMOJI-SNIPPET hello" }],
    stream: false,
  });
  const answer = chatAnswer(chat.body);
  check("chat emoji-snippet test is 200", chat.status === 200);
  check("chat answer keeps the smile emoji", typeof answer === "string" && answer.indexOf(SMILE) !== -1);
  check("chat answer keeps the party emoji", typeof answer === "string" && answer.indexOf(PARTY) !== -1);
  check("chat answer keeps the failed marker", typeof answer === "string" && answer.indexOf("[CALL:]") !== -1);
  check("chat answer has no real model name (alias only)", typeof answer === "string" && answer.indexOf(REAL_MODEL) === -1);
  const skipped = chat.body && chat.body.agentCalls && Array.isArray(chat.body.agentCalls.skipped)
    ? chat.body.agentCalls.skipped : [];
  check("chat skipped records the empty-agent marker",
    skipped.length >= 1 && skipped[0].reason === "empty-agent");
  check("chat skipped snippet is stripped exactly",
    skipped.length >= 1 && skipped[0].snippet === "[CALL:] do it [/CALL] done");
  check("chat skipped snippet has no emoji",
    skipped.length >= 1 && !EMOJI_DETECT.test(skipped[0].snippet));
  const verificationText = chat.body && chat.body.verification ? JSON.stringify(chat.body.verification) : "";
  check("chat verification details have no emoji",
    verificationText !== "" && !EMOJI_DETECT.test(verificationText));

  // ── Mission: claim issues carry no emoji, answers keep theirs ──
  const mission = await post("/v1/mission", adminKey, { input: "EMOJI-CLAIM Review this code for a design pattern issue" });
  check("mission emoji-claim test is 200", mission.status === 200);
  const phase1 = mission.body && mission.body.phases && Array.isArray(mission.body.phases.phase1)
    ? mission.body.phases.phase1 : [];
  check("mission phase1 has an answer", phase1.length >= 1 && typeof phase1[0].answer === "string");
  const p1answer = phase1.length >= 1 ? phase1[0].answer : "";
  check("mission phase1 answer keeps the smile emoji", p1answer.indexOf(SMILE) !== -1);
  check("mission phase1 answer keeps the check emoji", p1answer.indexOf(CHECK) !== -1);
  const p1issues = phase1.length >= 1 && Array.isArray(phase1[0].codeIssues) ? phase1[0].codeIssues : [];
  check("mission phase1 flags the unsupported claim",
    p1issues.some((i) => typeof i === "string" && i.indexOf("unsupported claim") === 0));
  check("mission phase1 codeIssues have no emoji", !EMOJI_DETECT.test(p1issues.join("; ")));
  const final = mission.body && typeof mission.body.final === "string" ? mission.body.final : "";
  check("mission final keeps the smile emoji", final.indexOf(SMILE) !== -1);
  const finalIssues = Array.isArray(mission.body.finalIssues) ? mission.body.finalIssues : [];
  check("mission finalIssues have no emoji", !EMOJI_DETECT.test(finalIssues.join("; ")));

  server.close();
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_AB_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_AB_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_AB_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
