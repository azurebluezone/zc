// Tests for Phase AN (GET /api/admin/ssot-status, gap #124). Boots the
// real server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the SSOT status end to end: the route is
// admin-only (401 without a key, 403 for a non-admin user), it reports
// the gateway-level status honestly (auto-SSOT PARTIAL — auto_generate
// false, the four missing functions named — plus the live read side:
// context-pack layer 1 with the context_budget_ssot budget, default
// 2500, and a runtime change through POST /api/config is reflected),
// with ?project=<slug> it reports that project's SSOT file (exists,
// size, modified, lines, chars, the same short hash GET /api/ssot
// reports in its fingerprint, has_project_name / has_structure — the
// old route's field meanings, without its absolute paths), an unknown
// project 404s, a project with no SSOT file reports exists false with
// nulls (never invented numbers), the route is read-only (POST falls
// through to 404), and the body carries no secret, no path, no IP, and
// no real model name. No provider key is set; the canned provider is
// keyless loopback.
//
// Run: node tests/test-phase-an.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5173;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-an-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-an-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-an-model";
const SSOT_TEXT = "# SSOT\nProject: phase-an-shop\nstructure\nThe shop sells shoes. Price is 500 taka.\n";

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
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
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health", {});
      if (res.status === 200 && JSON.parse(res.text).ok) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phasean-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const plain = state.auth.createUser({ name: "phasean-user", role: "user" });
  check("test non-admin created", plain.ok);

  // ── Two projects: one with an SSOT file, one without ──
  const proj = await state.workingDir.createProject({ name: "phase-an-shop" });
  check("project created", fs.existsSync(proj.workingDir));
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, SSOT_TEXT, "utf8");
  const emptyProj = await state.workingDir.createProject({ name: "phase-an-empty" });
  check("empty project created", fs.existsSync(emptyProj.workingDir));

  // ── Auth gate: admin-only ──
  // The old route was admin-gated too, and SSOT status (which projects
  // have a truth file) is operator state, the same class as
  // /api/config/mcp and /api/transports.
  const noAuth = await req("GET", "/api/admin/ssot-status", {});
  check("ssot-status without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/admin/ssot-status", { key: "zc_wrongkey" });
  check("ssot-status with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/admin/ssot-status", { key: plain.apiKey });
  check("ssot-status for a non-admin user is 403", nonAdmin.status === 403);
  let nonAdminBody = {};
  try {
    nonAdminBody = JSON.parse(nonAdmin.text);
  } catch (_) {}
  check("non-admin 403 names the reason", nonAdminBody.reason === "admin-role-required");

  // ── Gateway-level status (no ?project=): honest about auto-SSOT ──
  const res = await req("GET", "/api/admin/ssot-status", { key: adminKey });
  check("ssot-status for admin is 200", res.status === 200);
  let body = {};
  try {
    body = JSON.parse(res.text);
  } catch (_) {}
  check("status ok", body.ok === true);
  check("status has generated_at", typeof body.generated_at === "string" && body.generated_at.length > 0);
  check("no project selected means project null", body.project === null);
  check("no project selected means ssot null", body.ssot === null);
  check("auto_ssot status is partial, never ok", body.auto_ssot && body.auto_ssot.status === "partial");
  check("auto_generate is false", body.auto_ssot && body.auto_ssot.auto_generate === false);
  check("auto_ssot names the four missing functions",
    body.auto_ssot && JSON.stringify(body.auto_ssot.missing) === JSON.stringify(["scanProject", "buildTree", "generateSSOT", "refreshSSOT"]));
  check("auto_ssot present names readSSOT only",
    body.auto_ssot && JSON.stringify(body.auto_ssot.present) === JSON.stringify(["readSSOT"]));
  check("context pack layer is 1", body.context_pack && body.context_pack.layer === 1);
  check("context pack default budget is 2500", body.context_pack && body.context_pack.budget_chars === 2500);
  check("context pack is injected", body.context_pack && body.context_pack.injected === true);
  check("file dir is the relative name only", body.file && body.file.dir === ".zombie");
  check("file name is SSOT.md", body.file && body.file.name === "SSOT.md");
  check("status is read-only", body.read_only === true);

  // ── The budget is the live runtime value, not a copy ──
  const setBudget = await req("POST", "/api/config", { key: adminKey, body: { key: "context_budget_ssot", value: 1000 } });
  check("runtime budget change is 200", setBudget.status === 200);
  const res2 = await req("GET", "/api/admin/ssot-status", { key: adminKey });
  let body2 = {};
  try {
    body2 = JSON.parse(res2.text);
  } catch (_) {}
  check("runtime budget change is reflected", body2.context_pack && body2.context_pack.budget_chars === 1000);

  // ── Per-project status: the old fields, without the old paths ──
  const projRes = await req("GET", "/api/admin/ssot-status?project=phase-an-shop", { key: adminKey });
  check("ssot-status with project is 200", projRes.status === 200);
  let projBody = {};
  try {
    projBody = JSON.parse(projRes.text);
  } catch (_) {}
  check("project field is the slug", projBody.project === "phase-an-shop");
  const s = projBody.ssot || {};
  check("ssot exists", s.exists === true);
  check("ssot size is the file byte size", s.size === Buffer.byteLength(SSOT_TEXT));
  check("ssot modified is an ISO string", typeof s.modified === "string" && !Number.isNaN(Date.parse(s.modified)));
  check("ssot lines counts the file lines", s.lines === SSOT_TEXT.split("\n").length);
  check("ssot chars is the text length", s.chars === SSOT_TEXT.length);
  check("ssot hash is a 16-hex short hash", typeof s.hash === "string" && /^[0-9a-f]{16}$/.test(s.hash));
  check("ssot has_project_name is true", s.has_project_name === true);
  check("ssot has_structure is true", s.has_structure === true);
  check("ssot is not truncated", s.truncated === false);

  // ── The hash agrees with GET /api/ssot's fingerprint (one source) ──
  const ssotRes = await req("GET", "/api/ssot?project=phase-an-shop", { key: adminKey });
  check("ssot route fetch is 200", ssotRes.status === 200);
  let ssotBody = {};
  try {
    ssotBody = JSON.parse(ssotRes.text);
  } catch (_) {}
  check("status hash matches the ssot fingerprint", ssotBody.fingerprint && ssotBody.fingerprint.ssot === s.hash);
  check("status chars match the fingerprint chars", ssotBody.fingerprint && ssotBody.fingerprint.ssot_chars === s.chars);
  check("fingerprint dir is the slug, not a path", ssotBody.fingerprint && ssotBody.fingerprint.dir === "phase-an-shop");

  // ── Unknown project 404s, like /api/ssot ──
  const missing = await req("GET", "/api/admin/ssot-status?project=no-such-project", { key: adminKey });
  check("unknown project is 404", missing.status === 404);
  let missingBody = {};
  try {
    missingBody = JSON.parse(missing.text);
  } catch (_) {}
  check("unknown project names project-not-found", missingBody.error === "project-not-found");

  // ── A project with no SSOT file: exists false, nulls, never invented ──
  const emptyRes = await req("GET", "/api/admin/ssot-status?project=phase-an-empty", { key: adminKey });
  check("empty project status is 200", emptyRes.status === 200);
  let emptyBody = {};
  try {
    emptyBody = JSON.parse(emptyRes.text);
  } catch (_) {}
  const e = emptyBody.ssot || {};
  check("empty project ssot does not exist", e.exists === false);
  check("empty project ssot size is null", e.size === null);
  check("empty project ssot modified is null", e.modified === null);
  check("empty project ssot lines is null", e.lines === null);
  check("empty project ssot chars is 0", e.chars === 0);
  check("empty project ssot hash is missing", e.hash === "missing");
  check("empty project ssot has no markers", e.has_project_name === false && e.has_structure === false);

  // ── Read-only: no mutation endpoint on this path ──
  const post = await req("POST", "/api/admin/ssot-status", { key: adminKey, body: { project: "phase-an-shop" } });
  check("POST /api/admin/ssot-status is 404", post.status === 404);
  let postBody = {};
  try {
    postBody = JSON.parse(post.text);
  } catch (_) {}
  check("POST 404 names not-found", postBody.error === "not-found");
  const afterPost = await req("GET", "/api/admin/ssot-status?project=phase-an-shop", { key: adminKey });
  let afterBody = {};
  try {
    afterBody = JSON.parse(afterPost.text);
  } catch (_) {}
  check("the status is unchanged after the POST", afterBody.ssot && afterBody.ssot.hash === s.hash);

  // ── Nothing leaks: no path, no IP, no model name, no secret ──
  check("status body has no temp root path", res.text.indexOf(TMP) === -1);
  check("status body has no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("project body has no temp root path", projRes.text.indexOf(TMP) === -1);
  check("project body has no data dir path", projRes.text.indexOf(DATA_DIR) === -1);
  check("project body has no working dir path", projRes.text.indexOf(proj.workingDir) === -1);
  check("status body has no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("project body has no real model name", projRes.text.indexOf(REAL_MODEL) === -1);
  check("status body has no key field", body.key === undefined);
  check("status body has no path field", body.path === undefined && s.path === undefined);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/admin/ssot-status", root.text.indexOf("GET /api/admin/ssot-status") !== -1);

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
  process.exitCode = 1;
});
