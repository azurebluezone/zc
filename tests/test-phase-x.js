// Tests for Phase X (auto-setup, gap #10). Boots the real server on
// PORT 5050 with a fresh temp DATA_DIR and a temp APP_ROOT, so the live
// repo's .missionbarisal is never touched. No provider, no network: the
// boot needs no model key, and the generated files must never contain a
// model name, a secret, or a timestamp.
//
// Run: node tests/test-phase-x.js
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const TEST_PORT = 5050;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-x-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-x-data-"));
const UDS_PATH = path.join(TMP, "mcp.sock");
const SETUP_DIR = path.join(TMP, ".missionbarisal");
const LIVE_CONFIG = path.join(ROOT, ".missionbarisal", "mcp-config.json");
const FILES = [
  "version.json",
  "mcp-config.json",
  "vscode.json",
  "jetbrains.json",
  "editor-config.json",
];
// Marker model names: the setup must never read model env, so even a
// configured model list must not leak into the generated files.
const MARKER_MODELS = ["phase-x-marker-model-alpha", "phase-x-marker-model-beta"];

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.UDS = UDS_PATH;
process.env.CUSTOM_PROVIDER_1_MODELS = MARKER_MODELS.join(",");
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:9/v1";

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

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function liveHash() {
  return fs.existsSync(LIVE_CONFIG) ? sha(LIVE_CONFIG) : null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function snapshot() {
  const out = {};
  for (const f of FILES) out[f] = sha(path.join(SETUP_DIR, f));
  return out;
}

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + TEST_PORT + "/health");
      if (res.status === 200) return true;
    } catch (_) {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function mainTest() {
  const liveBefore = liveHash();
  let server = null;
  try {
    server = await main();
    check("live boot health ok", await waitHealth(30000));
    check("state.setup recorded the run", Array.isArray(state.setup) && state.setup.length === 6);
    check(
      "setup reported no failures on a fresh boot",
      state.setup.every((r) => !String(r.action).endsWith("-failed") && r.action !== "corrupt" && r.action !== "refused"),
    );
    check(
      "all five files exist under the temp APP_ROOT",
      FILES.every((f) => fs.existsSync(path.join(SETUP_DIR, f))),
    );
    check("live repo config untouched by the temp boot", liveHash() === liveBefore);

    const identity = JSON.parse(fs.readFileSync(path.join(ROOT, "identity.json"), "utf8")).system_identity;
    const version = readJson(path.join(SETUP_DIR, "version.json"));
    check("version.json version matches identity.json", version.version === identity.version);
    check("version.json name matches identity product", version.name === identity.product);

    const mcp = readJson(path.join(SETUP_DIR, "mcp-config.json"));
    check("mcp-config socket is the temp UDS path", mcp.transport.socket === UDS_PATH);
    check("mcp-config endpoints.uds matches", mcp.endpoints.uds === UDS_PATH);
    const expectedOrigin = String(process.env.APP_URL || "").trim() || ("http://localhost:" + TEST_PORT);
    check(
      "mcp-config http endpoint is the public origin (APP_URL, else localhost)",
      mcp.endpoints.http === expectedOrigin.replace(/\/+$/, ""),
      "endpoints.http=" + mcp.endpoints.http,
    );
    const vscode = readJson(path.join(SETUP_DIR, "vscode.json"));
    check("vscode udsPath matches", vscode.settings["mission-barisal.udsPath"] === UDS_PATH);

    const allText = FILES.map((f) => fs.readFileSync(path.join(SETUP_DIR, f), "utf8")).join("\n");
    check(
      "no configured model name leaks into the generated files",
      MARKER_MODELS.every((m) => !allText.includes(m)),
    );
    check("no secret-looking value in the generated files", !/sk-|api[_-]?key\s*[:=]\s*\S|secret\s*[:=]/i.test(allText.replace("ADMIN_API_KEY", "")));
    check("no timestamp in the generated files", !/lastUpdated|createdAt|generatedAt/i.test(allText));

    // ── Second boot: user edits survive, nothing is rewritten ──
    const vscodePath = path.join(SETUP_DIR, "vscode.json");
    const edited = readJson(vscodePath);
    edited.settings["mission-barisal.agentMode"] = "single";
    edited.settings["phase-x.custom"] = "keep-me";
    fs.writeFileSync(vscodePath, JSON.stringify(edited, null, 2) + "\n");
    const hashesAfterEdit = snapshot();
    server.close();
    server = await main();
    check("second boot health ok", await waitHealth(30000));
    const afterSecond = readJson(vscodePath);
    check("user agentMode survives the second boot", afterSecond.settings["mission-barisal.agentMode"] === "single");
    check("user custom key survives the second boot", afterSecond.settings["phase-x.custom"] === "keep-me");
    const hashesSecond = snapshot();
    check(
      "second boot rewrites nothing (all hashes identical)",
      FILES.every((f) => hashesSecond[f] === hashesAfterEdit[f]),
    );
    check("live repo config still untouched after the second boot", liveHash() === liveBefore);

    // ── Third boot: a corrupt file is reported, never clobbered ──
    const badPath = path.join(SETUP_DIR, "mcp-config.json");
    fs.writeFileSync(badPath, "{ broken json");
    server.close();
    server = await main();
    check("third boot health ok with a corrupt config file", await waitHealth(30000));
    check("corrupt file bytes are untouched after boot", fs.readFileSync(badPath, "utf8") === "{ broken json");
    check(
      "corrupt file is reported in state.setup",
      state.setup.some((r) => r.name === "mcp-config.json" && r.action === "corrupt"),
    );
    check(
      "other files are still fine after the corrupt boot",
      FILES.filter((f) => f !== "mcp-config.json").every((f) => fs.existsSync(path.join(SETUP_DIR, f))),
    );
    check("live repo config still untouched after the corrupt boot", liveHash() === liveBefore);
  } finally {
    if (server) {
      try {
        server.close();
      } catch (_) {
        // Already closed.
      }
    }
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    console.log("\npassed=" + passed + " failed=" + failed);
    if (failed > 0) {
      console.log("TEST_PHASE_X_FAILED");
      process.exitCode = 1;
    } else {
      console.log("TEST_PHASE_X_OK");
    }
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_X_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
