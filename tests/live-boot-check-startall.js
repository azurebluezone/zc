// Live-boot check for the start-all fix: boot the real server through
// the launcher — `node start.js --start-all -s` — with an isolated
// ZC_DIST_DIR and a fresh temp DATA_DIR and a canned provider, then
// prove the dist boot serves /health (with trust headers, no owner
// name), /v1/models alias-only, and a non-streaming chat answer. The
// dist copy must contain package.json (the fix: the build copies what
// dist/api.js requires for VERSION). No provider key is set. Cleans up
// its temp dirs and the child process.
//
// Run: node tools/live-boot-check-startall.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const TEST_PORT = 5057;
const CANNED_PORT = 5176;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-startall-boot-"));
const DATA_DIR = path.join(TMP, "data");
const DIST_DIR = path.join(TMP, "dist");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Plain http.request, not fetch: the VM sets NODE_USE_ENV_PROXY=1 and
// the egress proxy rejects non-standard localhost ports, so fetch fails
// here with "bad port" even though the server is up.
async function req(port, method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  let body = undefined;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path: route, method, headers },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      },
    );
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req(port, "GET", "/health");
      if (res.status === 200) return true;
    } catch (_) {}
    await sleep(500);
  }
  return false;
}

// The canned provider echoes the system prompt it was sent and answers
// every chat with a fixed assistant message.
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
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
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "hello from canned" }, finish_reason: "stop" }],
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function mainCheck() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "cache"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "locks"), { recursive: true });
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));

  const logPath = path.join(TMP, "start.log");
  const logOut = fs.openSync(logPath, "a");
  const childEnv = Object.assign({}, process.env, {
    ZC_DIST_DIR: DIST_DIR,
    PORT: String(TEST_PORT),
    BIND_HOST: "127.0.0.1",
    GRPC: "0",
    GRPC_PORT: String(TEST_PORT + 1),
    HTTPS_PORT: String(TEST_PORT + 2),
    HTTPS_CERT_PATH: path.join(TMP, "cert.pem"),
    HTTPS_KEY_PATH: path.join(TMP, "key.pem"),
    UDS: path.join(TMP, "mcp.sock"),
    UDS_PATH: path.join(TMP, "mcp.sock"),
    DATA_DIR,
    LOG_DIR: path.join(TMP, "logs"),
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    MCP_CLIENTS_FILE: path.join(DATA_DIR, "mcp-clients.json"),
    DB_SQLITE_PATH: path.join(DATA_DIR, "models.db"),
    DB_BOOTSTRAP: "1",
    CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:" + CANNED_PORT + "/v1",
    CUSTOM_PROVIDER_1_MODELS: REAL_NAMES.join(","),
    GROQ_BASE: "http://127.0.0.1:9/v1",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
  });
  const child = spawn(process.execPath, [path.join(ROOT, "start.js"), "--start-all", "-s"], {
    cwd: ROOT, env: childEnv, stdio: ["ignore", logOut, logOut],
  });

  let adminKey = "";
  let up = false;
  try {
    up = await waitHealth(TEST_PORT, 90000);
    // The first boot prints the admin key once in the child log.
    try {
      const log = fs.readFileSync(logPath, "utf8");
      const m = log.match(/ADMIN_API_KEY=(zc_[A-Za-z0-9]+)/);
      if (m) adminKey = m[1];
    } catch (_) {}
    console.log("start-all server up: " + up + " admin-key-found: " + (adminKey.length > 0));

    // The fix, observed directly: the built dist holds package.json
    // with the same version the source tree reports.
    const distPkgPath = path.join(DIST_DIR, "package.json");
    let distPkgOk = false;
    try {
      const distPkg = JSON.parse(fs.readFileSync(distPkgPath, "utf8"));
      const srcPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
      distPkgOk = distPkg.version === srcPkg.version;
    } catch (_) {}
    console.log("dist/package.json present, version matches source: " + distPkgOk);

    let health = { status: 0, text: "{}", headers: {} };
    let models = { status: 0, text: "{}" };
    let chat = { status: 0, text: "{}" };
    if (up) {
      health = await req(TEST_PORT, "GET", "/health");
      const trustHeaders = ["x-zombiecoder-version", "x-zombiecoder-server", "x-content-type-options", "strict-transport-security"];
      const headersPresent = trustHeaders.every((h) => health.headers[h] !== undefined);
      const ownerInHeaders = Object.values(health.headers).some(
        (v) => String(Array.isArray(v) ? v.join(" ") : v).indexOf("Sahon") !== -1,
      );
      console.log("health: " + health.status + " ok=" + (JSON.parse(health.text).ok === true));
      console.log("trust headers present: " + headersPresent + " owner-in-headers: " + ownerInHeaders);
      if (adminKey) {
        models = await req(TEST_PORT, "GET", "/v1/models", { key: adminKey });
        console.log("models: " + models.status + " alias-only: " + (models.text.indexOf(REAL_MODEL) === -1));
        chat = await req(TEST_PORT, "POST", "/v1/chat/completions", {
          key: adminKey,
          body: { model: "code-arch", agentId: "code-guru", messages: [{ role: "user", content: "Say hello" }] },
        });
        console.log("chat: " + chat.status + " model-alias: " + (chat.text.indexOf("code-arch") !== -1) + " real-name-leak: " + (chat.text.indexOf(REAL_MODEL) !== -1));
      }
      const ok =
        up && distPkgOk && adminKey.length > 0 &&
        health.status === 200 && JSON.parse(health.text).ok === true &&
        headersPresent && !ownerInHeaders &&
        models.status === 200 && models.text.indexOf(REAL_MODEL) === -1 &&
        chat.status === 200 && chat.text.indexOf("code-arch") !== -1 && chat.text.indexOf(REAL_MODEL) === -1;
      console.log(ok ? "LIVE_BOOT_STARTALL_OK" : "LIVE_BOOT_STARTALL_FAILED");
      if (!ok) process.exitCode = 1;
    } else {
      console.log("LIVE_BOOT_STARTALL_FAILED");
      process.exitCode = 1;
    }
  } finally {
    try { child.kill("SIGTERM"); } catch (_) {}
    await sleep(2000);
    try { child.kill("SIGKILL"); } catch (_) {}
    await sleep(500);
    try { fs.closeSync(logOut); } catch (_) {}
    canned.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_STARTALL_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
