// Tests for the bridge removal (2026-12-10, user decision: the local LLM
// bridge is deleted permanently — llama.cpp via custom_1 + Ollama builtins
// already cover it, and spawnLlamaServer() was the open OS-entry risk).
// Proves the removal from the code side and that the gateway still boots,
// serves models and answers chat without it:
//
//   Static: no bridge/ dir, no lib/bridge-upstreams.js, no
//     tests/bridge-discovery-check.js; no "bridge" in BUILTINS;
//     resolveBaseUrl("bridge") === ""; builtinConfig("bridge") === null;
//     buildEnvProviders lists no bridge id; no BRIDGE_* in .env.example;
//     no "bridge" (case-insensitive) in api.js, start.js, lib/env.js,
//     provider/defaults.js, lib/provider-timeout.js, lib/net.js and the
//     other touched sources; resolveProviderTimeouts("bridge") falls
//     through to the generic 300s defaults.
//   Live: the real server boots on PORT 5080 with a fresh temp DATA_DIR
//     and a canned provider, answers /health, lists alias-only models
//     with no bridge-served model, and answers one chat turn.
//
// Run: node tests/test-bridge-removed.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5080;
const CANNED_PORT = 5185;
// The VM sets NODE_USE_ENV_PROXY=1 + an egress proxy that rejects
// non-standard ports — this test talks to localhost only, so it must
// not go through the proxy. (The gateway itself uses http/https
// directly, not fetch, so this changes nothing for the server.)
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.http_proxy;
delete process.env.https_proxy;
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;
delete process.env.all_proxy;
delete process.env.ALL_PROXY;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-removed-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-removed-data-"));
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
const ALIASES = new Set([
  "debug-reasoning", "code-arch", "cx-care", "doc-scribe", "ecom-ops",
  "perf-tune", "qa-gate", "sec-guard", "team-sync",
]);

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

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// ── Static: the bridge is gone ──
check("bridge/ directory is gone", !fs.existsSync(path.join(ROOT, "bridge")));
check(
  "lib/bridge-upstreams.js is gone",
  !fs.existsSync(path.join(ROOT, "lib", "bridge-upstreams.js")),
);
check(
  "tests/bridge-discovery-check.js is gone",
  !fs.existsSync(path.join(ROOT, "tests", "bridge-discovery-check.js")),
);

const { BUILTINS, builtinConfig, resolveBaseUrl } = require("../provider/defaults");
check("no bridge id in BUILTINS", !Object.prototype.hasOwnProperty.call(BUILTINS, "bridge"));
check(
  "BUILTINS is exactly the five remaining providers",
  JSON.stringify(Object.keys(BUILTINS)) ===
    JSON.stringify(["opencode", "groq", "gemini", "ollama", "ollama_cloud"]),
);
check('resolveBaseUrl("bridge") is empty', resolveBaseUrl("bridge") === "");
check('builtinConfig("bridge") is null', builtinConfig("bridge") === null);

const { buildEnvProviders } = require("../provider/provider-admin/provider-admin");
const envIds = buildEnvProviders({}).map((p) => p.id);
check(
  "buildEnvProviders lists no bridge id and no unconfigured builtin",
  envIds.indexOf("bridge") === -1 && envIds.length === 0,
);
const configuredIds = buildEnvProviders({
  GROQ_BASE: "http://127.0.0.1:9/v1",
}).map((p) => p.id);
check(
  "buildEnvProviders lists only the env-defined builtin",
  JSON.stringify(configuredIds) === JSON.stringify(["groq"]),
);

const envExample = read(".env.example");
check(".env.example has no BRIDGE_ key", !/BRIDGE_/i.test(envExample));
check(".env.example has no bridge word at all", !/bridge/i.test(envExample));

const SOURCES = [
  "api.js",
  "start.js",
  "lib/env.js",
  "lib/net.js",
  "lib/provider-timeout.js",
  "provider/defaults.js",
  "provider/capabilities.js",
  "provider/openai.js",
  "provider/transport.js",
  "scripts/boot-all.sh",
  "scripts/env-ensure.js",
  "scripts/install-verify.sh",
  "scripts/rebuild-restart.sh",
  "scripts/verify-db-failfast.sh",
  "scripts/verify-start-dist.sh",
];
for (const rel of SOURCES) {
  check("no bridge word in " + rel, !/bridge/i.test(read(rel)));
}

const { resolveProviderTimeouts } = require("../lib/provider-timeout");
const bridgeTimeouts = resolveProviderTimeouts("bridge", {});
check(
  'resolveProviderTimeouts("bridge") falls through to generic defaults',
  bridgeTimeouts.timeout === 300000 && bridgeTimeouts.streamTimeout === 300000,
);
const ollamaTimeouts = resolveProviderTimeouts("ollama", {});
check(
  "resolveProviderTimeouts still works for a live provider",
  ollamaTimeouts.timeout === 300000 && ollamaTimeouts.streamTimeout === 300000,
);

// ── Live: the gateway boots and serves without the bridge ──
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
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: TEST_PORT, path: route, method, headers },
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

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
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
      if (res.status === 200 && parse(res.text).ok) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const bootLines = [];
  const origLog = console.log;
  console.log = (...a) => {
    bootLines.push(a.join(" "));
    origLog(...a);
  };
  const server = await main();
  console.log = origLog;
  check("gateway boots without the bridge", await waitHealth(30000));
  check(
    "boot log never mentions the bridge",
    !bootLines.some((l) => /bridge/i.test(l)),
  );

  const admin = state.auth.createUser({ name: "bridge-removed-admin", role: "admin" });
  check("test admin created", admin.ok === true);
  const adminKey = admin.apiKey;

  const health = await req("GET", "/health", {});
  check("health answers 200", health.status === 200);

  const models = await req("GET", "/v1/models", { key: adminKey });
  check("models answers 200", models.status === 200);
  const modelIds = (parse(models.text).data || []).map((m) => m.id);
  check(
    "models are alias-only, six served",
    modelIds.length === 6 &&
      modelIds.every((id) => ALIASES.has(id)),
  );
  check(
    "no model id mentions the bridge",
    !modelIds.some((id) => /bridge/i.test(id)),
  );
  check(
    "no real model name leaks in /v1/models",
    !REAL_NAMES.some((n) => models.text.indexOf(n) !== -1),
  );

  const chat = await req("POST", "/v1/chat/completions", {
    key: adminKey,
    body: { messages: [{ role: "user", content: "Say hello" }] },
  });
  check("chat answers 200 without the bridge", chat.status === 200);
  check(
    "chat reply comes back",
    chat.text.indexOf("hello") !== -1,
  );

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  console.log("\npassed=" + passed + " failed=" + failed);
  process.exit(failed ? 1 : 0);
}

mainTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
