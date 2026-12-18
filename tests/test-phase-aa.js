// Tests for Phase AA (git runtime download, gap #45). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned provider,
// then proves the admin git-sync route end to end against a local
// fixture git server: auth matrix, skills land in the skills dir with
// sanitized names, instructions land in _instructions.md, a bad URL
// answers honestly with no partial write, and boot never downloads.
// No provider key is set; the canned provider is keyless loopback.
//
// Run: node tests/test-phase-aa.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5158;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aa-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aa-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-aa-model";
const SKILLS_DIR = path.join(TMP, "skills");

const SKILLS_TEXT =
  "Preamble — dropped.\n### Hello World!\nFirst skill body.\n### second-skill\nSecond body.\n";
const INSTRUCTIONS_TEXT = "House rules.\nLine two.\n";
const PERSONAS_TEXT = "persona: someone\n";

let fixturePort = 0;
let gitHits = 0;
const fixture = http.createServer((req, res) => {
  gitHits += 1;
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(body);
  };
  if (req.url === "/skills") return send(200, SKILLS_TEXT);
  if (req.url === "/instructions") return send(200, INSTRUCTIONS_TEXT);
  if (req.url === "/personas") return send(200, PERSONAS_TEXT);
  if (req.url === "/not-found") return send(404, "nope");
  return send(404, "unknown");
});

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
process.env.GIT_ALLOW_PRIVATE_URLS = "1";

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
  // connection: close — fetch pools keep-alive sockets, and a pooled
  // socket to the pre-restart server would fail the first post-restart
  // request (and stall server.close() until it times out).
  const headers = { "content-type": "application/json", connection: "close" };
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
  const headers = { connection: "close" };
  if (key) headers["x-api-key"] = key;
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
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let res = null;
    try {
      res = await get("/health", "");
    } catch (_) {
      res = null;
    }
    if (res && res.status === 200 && res.body && res.body.ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function listSkills() {
  try {
    return fs.readdirSync(SKILLS_DIR).sort();
  } catch (_) {
    return [];
  }
}

async function mainTest() {
  await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  fixturePort = fixture.address().port;
  process.env.GIT_SKILLS_URL = "http://127.0.0.1:" + fixturePort + "/skills";
  process.env.GIT_INSTRUCTIONS_URL = "http://127.0.0.1:" + fixturePort + "/instructions";
  process.env.GIT_PERSONAS_URL = "http://127.0.0.1:" + fixturePort + "/personas";

  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  let server = await main();
  check("gateway boots", await waitHealth(30000));
  check("git runtime wired at boot", !!state.gitRuntime);
  check("boot never downloads (fixture untouched)", gitHits === 0);

  const admin = state.auth.createUser({ name: "phaseaa-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const user = state.auth.createUser({ name: "phaseaa-user", role: "user" });
  check("test user created", user.ok);
  const userKey = user.apiKey;

  const root = await get("/", "");
  check("route listed at GET /", root.status === 200 && root.body.endpoints.includes("POST /api/admin/git-sync"));

  // ── Auth matrix ──
  const noAuth = await post("/api/admin/git-sync", "", { skills: true });
  check("no auth is 401", noAuth.status === 401);
  const asUser = await post("/api/admin/git-sync", userKey, { skills: true });
  check("user role is 403", asUser.status === 403);
  check("no download happened on refused calls", gitHits === 0);

  // ── Body validation ──
  const empty = await post("/api/admin/git-sync", adminKey, {});
  check("empty body is 400 nothing-selected", empty.status === 400 && empty.body.error === "nothing-selected");
  const unknown = await post("/api/admin/git-sync", adminKey, { skills: true, bogus: true });
  check("unknown key is 400 unknown-key", unknown.status === 400 && unknown.body.error === "unknown-key");
  check("unknown key names the key", Array.isArray(unknown.body.keys) && unknown.body.keys[0] === "bogus");
  const nonBool = await post("/api/admin/git-sync", adminKey, { skills: "yes" });
  check("non-boolean selection is 400", nonBool.status === 400 && nonBool.body.error === "nothing-selected");

  // ── Skills sync: files land sanitized, response holds no secret/path ──
  const skills = await post("/api/admin/git-sync", adminKey, { skills: true });
  check("skills sync 200", skills.status === 200 && skills.body.ok === true);
  check(
    "skills sync files",
    JSON.stringify(skills.body.results.skills.files) === JSON.stringify(["Hello_World_.md", "second-skill.md"]),
  );
  check(
    "skills file on disk",
    fs.readFileSync(path.join(SKILLS_DIR, "Hello_World_.md"), "utf8") === "### Hello World!\nFirst skill body.\n",
  );
  check("skills dir has exactly the synced files", JSON.stringify(listSkills()) === JSON.stringify(["Hello_World_.md", "second-skill.md"]));
  const skillsJson = JSON.stringify(skills.body);
  check("response holds no url", !skillsJson.includes("http://") && !skillsJson.includes("https://"));
  check("response holds no absolute path", !skillsJson.includes(TMP) && !skillsJson.includes("/tmp/"));
  check("response holds no tmp marker", !skillsJson.includes(".tmp-"));

  // ── Instructions sync ──
  const inst = await post("/api/admin/git-sync", adminKey, { instructions: true });
  check("instructions sync 200", inst.status === 200 && inst.body.ok === true);
  check(
    "instructions file content",
    fs.readFileSync(path.join(SKILLS_DIR, "_instructions.md"), "utf8") === INSTRUCTIONS_TEXT,
  );

  // ── Personas: downloaded, never applied ──
  const per = await post("/api/admin/git-sync", adminKey, { personas: true });
  check("personas sync is 400 unsupported", per.status === 400);
  check("personas reason is honest", per.body.error === "personas-remote-unsupported");
  check("personas wrote nothing new", JSON.stringify(listSkills()) === JSON.stringify(["Hello_World_.md", "_instructions.md", "second-skill.md"]));

  // ── Bad URL: honest 502, no partial write ──
  const beforeBad = listSkills();
  await new Promise((resolve) => server.close(resolve));
  process.env.GIT_SKILLS_URL = "http://127.0.0.1:" + fixturePort + "/not-found";
  server = await main();
  check("gateway reboots with bad skills url", await waitHealth(30000));
  check("reboot still never downloads", gitHits === 3);
  const bad = await post("/api/admin/git-sync", adminKey, { skills: true });
  check("bad url is 502", bad.status === 502);
  check("bad url reason is http-error", bad.body.error === "http-error");
  check("bad url wrote nothing (no partial write)", JSON.stringify(listSkills()) === JSON.stringify(beforeBad));
  const badJson = JSON.stringify(bad.body);
  check("bad response holds no url", !badJson.includes("http://") && !badJson.includes("https://"));
  check("bad response holds no absolute path", !badJson.includes(TMP) && !badJson.includes("/tmp/"));

  // ── Mixed sync with one failing part: nothing is written ──
  const mixed = await post("/api/admin/git-sync", adminKey, { skills: true, instructions: true });
  check("mixed sync is 502", mixed.status === 502);
  check("mixed sync wrote nothing new", JSON.stringify(listSkills()) === JSON.stringify(beforeBad));

  server.close();
  canned.close();
  fixture.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_AA_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_AA_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_AA_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
