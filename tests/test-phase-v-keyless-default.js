// Tests for Phase V (POST /api/connect, gap #132) — the fail-closed
// default. Boots the real server with CONNECT_REQUIRE_API_KEY unset
// (default true): a keyless handshake is 401, a keyless read is 401,
// and an authed handshake stores keyless:false. The env=false half
// runs in tests/test-phase-v.js. The real internet is never touched.
//
// Run: node tests/test-phase-v-keyless-default.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_PORT = 5157;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-v-def-"));

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
delete process.env.CONNECT_REQUIRE_API_KEY;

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

async function mainTest() {
  const server = await main();

  check("boot read the default (key required)", state.connectRequireApiKey === true);

  const admin = state.auth.createUser({ name: "phasev-def-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phasev-def-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  const proj = await state.workingDir.createProject({ name: "phase-v-def-shop" });
  check("project created", fs.existsSync(proj.workingDir));
  fs.writeFileSync(path.join(proj.workingDir, "notes.txt"), "PHASE-V-DEF-NOTE\n", "utf8");

  check("keyless handshake without a key is 401 (default true)", (await post("/api/connect", "", { action: "handshake", project: "phase-v-def-shop" })).status === 401);
  check("keyless read without a key is 401", (await post("/api/connect", "", { action: "read_file", session_id: "nope", path: "notes.txt" })).status === 401);
  check("no auth at all is 401", (await post("/api/connect", "", { action: "info", session_id: "nope" })).status === 401);

  const adminHs = await post("/api/connect", adminKey, { action: "handshake", project: "phase-v-def-shop" });
  check("admin handshake is 200", adminHs.status === 200);
  check("admin handshake stores keyless:false under the default", adminHs.body.keyless === false);
  const adminId = adminHs.body.session_id;
  const adminRead = await post("/api/connect", adminKey, { action: "read_file", session_id: adminId, path: "notes.txt" });
  check("admin read_file is 200", adminRead.status === 200);
  check("admin read returns the content", adminRead.body.content && adminRead.body.content.includes("PHASE-V-DEF-NOTE"));
  check("the default-true session cannot be used keylessly", (await post("/api/connect", "", { action: "read_file", session_id: adminId, path: "notes.txt" })).status === 401);

  const userHs = await post("/api/connect", userKey, { action: "handshake", project: "phase-v-def-shop" });
  check("user handshake is 200", userHs.status === 200);
  check("user handshake stores keyless:false under the default", userHs.body.keyless === false);
  const userId = userHs.body.session_id;
  check("user read_file is 200", (await post("/api/connect", userKey, { action: "read_file", session_id: userId, path: "notes.txt" })).status === 200);
  check("user write_file is 403", (await post("/api/connect", userKey, { action: "write_file", session_id: userId, path: "x.txt", content: "x" })).status === 403);

  server.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_V_KEYLESS_DEFAULT_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_V_KEYLESS_DEFAULT_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_V_KEYLESS_DEFAULT_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
