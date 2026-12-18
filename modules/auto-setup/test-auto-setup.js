// Unit tests for Phase X (auto-setup, gap #10).
// No server, no network: the factory is exercised directly against temp
// project dirs.
//
// Run: node modules/auto-setup/test-auto-setup.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createAutoSetup,
  ensureDir,
  readJSONSafe,
  writeJSONSafe,
  CONFIG_FILES,
  DEFAULT_TOOLS,
  MCP_TIMEOUT_MS,
} = require("./auto-setup");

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

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zc-auto-setup-"));
}

// Phase AM (#112): the MCP config timeout is one constant, exported
// so GET /api/config/mcp reports the same value auto-setup writes
// into .missionbarisal/mcp-config.json — never a second literal.
check("MCP_TIMEOUT_MS exported as the single timeout source", MCP_TIMEOUT_MS === 300000);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function sha(file) {
  return require("crypto")
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

const IDENTITY = {
  product: "ZombieCoder",
  version: "3.2.1",
  tagline: "Mission Barisal — a provider-neutral AI gateway",
  branding: { organization: "ZombieCoder" },
};

function setupIn(dir, extra) {
  return createAutoSetup(
    Object.assign(
      {
        projectDir: dir,
        identity: IDENTITY,
        appUrl: "",
        port: 5050,
        udsPath: path.join(dir, "data", "run", "mcp.sock"),
      },
      extra || {},
    ),
  );
}

// ── Module-level helpers ──
{
  const dir = tmpDir();
  const sub = path.join(dir, "a", "b");
  const made = ensureDir(sub);
  check("ensureDir creates nested dirs", made.created === true);
  check("ensureDir reports existing dir", ensureDir(sub).created === false);
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "x");
  const bad = ensureDir(path.join(blocker, "sub"));
  check("ensureDir under a file returns error", typeof bad.error === "string");
  fs.writeFileSync(path.join(dir, "f.txt"), "x");
  check(
    "ensureDir on an existing file reports error",
    typeof ensureDir(path.join(dir, "f.txt")).error === "string",
  );

  const missing = path.join(dir, "nope.json");
  check("readJSONSafe missing file returns fallback", readJSONSafe(missing, { a: 1 }).a === 1);
  const good = path.join(dir, "good.json");
  fs.writeFileSync(good, JSON.stringify({ v: 2 }));
  check("readJSONSafe parses a good file", readJSONSafe(good, null).v === 2);
  const corrupt = path.join(dir, "bad.json");
  fs.writeFileSync(corrupt, "{not json");
  check("readJSONSafe corrupt file returns fallback", readJSONSafe(corrupt, 7) === 7);

  const target = path.join(dir, "w.json");
  check("writeJSONSafe writes", writeJSONSafe(target, { a: 1 }) === true);
  check("writeJSONSafe content is pretty JSON", readJson(target).a === 1);
  const before = fs.statSync(target).mtimeMs;
  check("writeJSONSafe identical content skips the rewrite", writeJSONSafe(target, { a: 1 }) === true);
  check(
    "identical rewrite leaves mtime alone",
    fs.statSync(target).mtimeMs === before,
  );
  check("writeJSONSafe new content rewrites", writeJSONSafe(target, { a: 2 }) === true);
  check("rewritten content lands", readJson(target).a === 2);
  check(
    "writeJSONSafe circular value fails closed",
    (() => {
      const c = {};
      c.self = c;
      return writeJSONSafe(path.join(dir, "c.json"), c) === false;
    })(),
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Factory validation ──
{
  let threw = false;
  try {
    createAutoSetup({});
  } catch (_) {
    threw = true;
  }
  check("missing projectDir throws", threw === true);
  threw = false;
  try {
    createAutoSetup({ projectDir: "   " });
  } catch (_) {
    threw = true;
  }
  check("blank projectDir throws", threw === true);
}

// ── Create all five files ──
{
  const dir = tmpDir();
  const setup = setupIn(dir);
  const results = setup.autoSetupConfig();
  check("setup dir is .missionbarisal under the project dir", setup.setupDir === path.join(dir, ".missionbarisal"));
  check("all five files exist", CONFIG_FILES.every((f) => fs.existsSync(path.join(setup.setupDir, f))));
  check("dir result is created on a fresh project", results.some((r) => r.type === "dir" && r.action === "created"));
  check(
    "all five file results are created",
    CONFIG_FILES.every((f) => results.some((r) => r.name === f && r.action === "created")),
  );

  const version = readJson(path.join(setup.setupDir, "version.json"));
  check("version.json version comes from identity", version.version === "3.2.1");
  check("version.json name comes from identity product", version.name === "ZombieCoder");
  check("version.json has no lastUpdated", !("lastUpdated" in version));
  check("version.json has no hardcoded build date", !("build" in version));
  check("version.json compatibleEditors kept", JSON.stringify(version.compatibleEditors) === JSON.stringify(["vscode", "jetbrains", "cursor"]));

  const mcp = readJson(path.join(setup.setupDir, "mcp-config.json"));
  check("mcp-config transport is uds", mcp.transport.type === "uds");
  check("mcp-config socket is the uds path", mcp.transport.socket === path.join(dir, "data", "run", "mcp.sock"));
  check("mcp-config endpoints.http is the public origin", mcp.endpoints.http === "http://localhost:5050");
  check("mcp-config endpoints.uds matches the socket", mcp.endpoints.uds === mcp.transport.socket);
  check("mcp-config endpoints.ws derives wss/ws", mcp.endpoints.ws === "ws://localhost:5050");
  check("mcp-config auth names the scheme, not a secret", mcp.auth.type === "bearer" && mcp.auth.header === "Authorization");
  check("mcp-config auth names only the env var", mcp.auth.keyEnv === "ADMIN_API_KEY");
  check("mcp-config tools are the verified default set", JSON.stringify(mcp.tools) === JSON.stringify(DEFAULT_TOOLS));
  check("mcp-config transport has no http url field", !("url" in mcp.transport));
  check("mcp-config http endpoint is the bare origin", mcp.endpoints.http === "http://localhost:5050");
  check("mcp-config timeout kept", mcp.timeout === 300000);

  const vscode = readJson(path.join(setup.setupDir, "vscode.json"));
  check("vscode serverUrl is the public origin", vscode.settings["mission-barisal.serverUrl"] === "http://localhost:5050");
  check("vscode udsPath matches the socket", vscode.settings["mission-barisal.udsPath"] === mcp.transport.socket);
  check("vscode agentMode is mission", vscode.settings["mission-barisal.agentMode"] === "mission");
  const jetbrains = readJson(path.join(setup.setupDir, "jetbrains.json"));
  check("jetbrains mirrors vscode settings", JSON.stringify(jetbrains.settings) === JSON.stringify(vscode.settings));
  const editor = readJson(path.join(setup.setupDir, "editor-config.json"));
  check("editor-config global serverUrl", editor.global.serverUrl === "http://localhost:5050");
  check("editor-config global udsPath", editor.global.udsPath === mcp.transport.socket);
  check("editor-config autoConnect true", editor.global.autoConnect === true);

  const allText = CONFIG_FILES.map((f) => fs.readFileSync(path.join(setup.setupDir, f), "utf8")).join("\n");
  check("no generated file mentions a secret word", !/sk-|api[_-]?key|secret|bearer [A-Za-z0-9]/i.test(allText.replace("ADMIN_API_KEY", "").replace("Authorization", "")));
  check("no generated file carries a timestamp", !/lastUpdated|createdAt|generatedAt/i.test(allText));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── APP_URL + port from env only ──
{
  const dir = tmpDir();
  const setup = setupIn(dir, { appUrl: "https://example.invalid/", port: 5444 });
  setup.autoSetupConfig();
  const mcp = readJson(path.join(setup.setupDir, "mcp-config.json"));
  check("APP_URL wins over localhost", mcp.endpoints.http === "https://example.invalid");
  check("https origin derives wss", mcp.endpoints.ws === "wss://example.invalid");
  check("custom port is not in the origin when APP_URL is set", mcp.endpoints.http.indexOf("5444") === -1);
  fs.rmSync(dir, { recursive: true, force: true });
}
{
  const dir = tmpDir();
  const setup = setupIn(dir, { appUrl: "not a url", port: 5050 });
  setup.autoSetupConfig();
  const mcp = readJson(path.join(setup.setupDir, "mcp-config.json"));
  check("invalid APP_URL falls back to localhost", mcp.endpoints.http === "http://localhost:5050");
  fs.rmSync(dir, { recursive: true, force: true });
}
{
  const dir = tmpDir();
  const setup = setupIn(dir, { port: 99999 });
  setup.autoSetupConfig();
  const mcp = readJson(path.join(setup.setupDir, "mcp-config.json"));
  check("out-of-range port falls back to DEFAULTS.PORT", mcp.endpoints.http === "http://localhost:5050");
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Idempotent re-run ──
{
  const dir = tmpDir();
  const setup = setupIn(dir);
  setup.autoSetupConfig();
  const before = {};
  for (const f of CONFIG_FILES) {
    before[f] = {
      hash: sha(path.join(setup.setupDir, f)),
      mtime: fs.statSync(path.join(setup.setupDir, f)).mtimeMs,
    };
  }
  const second = setup.autoSetupConfig();
  check(
    "second run reports every file unchanged",
    CONFIG_FILES.every((f) => second.some((r) => r.name === f && r.action === "unchanged")),
  );
  let untouched = true;
  for (const f of CONFIG_FILES) {
    const p = path.join(setup.setupDir, f);
    if (sha(p) !== before[f].hash || fs.statSync(p).mtimeMs !== before[f].mtime) untouched = false;
  }
  check("second run rewrites nothing (hash + mtime identical)", untouched === true);
  const third = createAutoSetup({
    projectDir: dir,
    identity: IDENTITY,
    port: 5050,
    udsPath: path.join(dir, "data", "run", "mcp.sock"),
  }).autoSetupConfig();
  check(
    "a fresh factory instance also reports unchanged",
    CONFIG_FILES.every((f) => third.some((r) => r.name === f && r.action === "unchanged")),
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Owned leaves refresh when the deployment changes ──
{
  const dir = tmpDir();
  const first = setupIn(dir);
  first.autoSetupConfig();
  const vscodePath = path.join(first.setupDir, "vscode.json");
  const edited = readJson(vscodePath);
  edited.settings["mission-barisal.agentMode"] = "single";
  fs.writeFileSync(vscodePath, JSON.stringify(edited, null, 2) + "\n");
  const second = setupIn(dir, { port: 5099 });
  const results = second.autoSetupConfig();
  const mcp = readJson(path.join(second.setupDir, "mcp-config.json"));
  check("owned origin refreshes when the port changes", mcp.endpoints.http === "http://localhost:5099");
  check("owned ws origin refreshes with it", mcp.endpoints.ws === "ws://localhost:5099");
  const after = readJson(vscodePath);
  check("owned serverUrl refreshes too", after.settings["mission-barisal.serverUrl"] === "http://localhost:5099");
  check("user agentMode still survives the refresh", after.settings["mission-barisal.agentMode"] === "single");
  check(
    "refresh reports updated, not unchanged",
    results.some((r) => r.name === "mcp-config.json" && r.action === "updated"),
  );
  const third = setupIn(dir, { port: 5099 }).autoSetupConfig();
  check(
    "refreshed files are stable on the next run",
    third.some((r) => r.name === "mcp-config.json" && r.action === "unchanged"),
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Existing-file protection: user edits survive, defaults fill gaps ──
{
  const dir = tmpDir();
  const setup = setupIn(dir);
  setup.autoSetupConfig();
  const vscodePath = path.join(setup.setupDir, "vscode.json");
  const edited = readJson(vscodePath);
  edited.settings["mission-barisal.agentMode"] = "single";
  edited.settings["my.custom.key"] = "keep-me";
  edited.topLevelCustom = { nested: true };
  fs.writeFileSync(vscodePath, JSON.stringify(edited, null, 2) + "\n");
  const versionPath = path.join(setup.setupDir, "version.json");
  fs.writeFileSync(versionPath, JSON.stringify({ version: "9.9.9", customNote: "mine" }, null, 2) + "\n");
  const results = setup.autoSetupConfig();
  const after = readJson(vscodePath);
  check("user agentMode edit survives a re-run", after.settings["mission-barisal.agentMode"] === "single");
  check("user custom key survives a re-run", after.settings["my.custom.key"] === "keep-me");
  check("user top-level key survives a re-run", after.topLevelCustom && after.topLevelCustom.nested === true);
  check("user-edited file still gets its serverUrl default", after.settings["mission-barisal.serverUrl"] === "http://localhost:5050");
  const versionAfter = readJson(versionPath);
  check("gateway-owned version refreshes to the identity default", versionAfter.version === "3.2.1");
  check("user-added keys on version.json survive the refresh", versionAfter.customNote === "mine");
  check("missing version.json defaults are filled in", versionAfter.name === "ZombieCoder" && versionAfter.author === "ZombieCoder");
  check(
    "value-only user edits need no rewrite (unchanged, values kept)",
    results.some((r) => r.name === "vscode.json" && r.action === "unchanged"),
  );
  check(
    "a file missing default keys is merged (updated)",
    results.some((r) => r.name === "version.json" && r.action === "updated"),
  );
  delete after.settings["mission-barisal.serverUrl"];
  fs.writeFileSync(vscodePath, JSON.stringify(after, null, 2) + "\n");
  const refilled = setup.autoSetupConfig();
  check(
    "a deleted default key is refilled on the next run",
    refilled.some((r) => r.name === "vscode.json" && r.action === "updated") &&
      readJson(vscodePath).settings["mission-barisal.serverUrl"] === "http://localhost:5050",
  );
  const again = setup.autoSetupConfig();
  check(
    "merged files are stable on the next run",
    again.some((r) => r.name === "vscode.json" && r.action === "unchanged"),
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Corrupt existing file: reported, never clobbered, others continue ──
{
  const dir = tmpDir();
  const setup = setupIn(dir);
  setup.autoSetupConfig();
  const badPath = path.join(setup.setupDir, "mcp-config.json");
  fs.writeFileSync(badPath, "{ this is not json");
  const scalarPath = path.join(setup.setupDir, "editor-config.json");
  fs.writeFileSync(scalarPath, "[1, 2, 3]");
  const results = setup.autoSetupConfig();
  check(
    "corrupt file is reported, not rewritten",
    results.some((r) => r.name === "mcp-config.json" && r.action === "corrupt"),
  );
  check("corrupt file bytes are untouched", fs.readFileSync(badPath, "utf8") === "{ this is not json");
  check(
    "non-object JSON is reported, not rewritten",
    results.some((r) => r.name === "editor-config.json" && r.action === "corrupt"),
  );
  check("non-object file bytes are untouched", fs.readFileSync(scalarPath, "utf8") === "[1, 2, 3]");
  check(
    "other files still run after a corrupt one",
    results.some((r) => r.name === "vscode.json" && r.action === "unchanged"),
  );
  const again = setup.autoSetupConfig();
  check(
    "corrupt file stays corrupt on the next run (no silent overwrite)",
    again.some((r) => r.name === "mcp-config.json" && r.action === "corrupt"),
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Path-escape refusal: symlinked setup dir ──
{
  const dir = tmpDir();
  const outside = tmpDir();
  const link = path.join(dir, ".missionbarisal");
  fs.symlinkSync(outside, link, "dir");
  const setup = setupIn(dir);
  const results = setup.autoSetupConfig();
  check(
    "symlinked setup dir is refused",
    results.some((r) => r.type === "dir" && r.action === "refused"),
  );
  check(
    "every file is refused with the symlink escape",
    CONFIG_FILES.every((f) => results.some((r) => r.name === f && r.action === "refused")),
  );
  check("nothing is written through the symlink", fs.readdirSync(outside).length === 0);
  check("no real setup dir replaces the link", fs.lstatSync(link).isSymbolicLink());
  const counts = setup.printSetupReport(results);
  check("report counts the refusal as failed", counts.failed === CONFIG_FILES.length + 1);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

// ── printSetupReport ──
{
  const dir = tmpDir();
  const setup = setupIn(dir);
  const results = setup.autoSetupConfig();
  const counts = setup.printSetupReport(results);
  check("report counts created files + dir", counts.created === 6);
  check("report counts no failures on a clean run", counts.failed === 0);
  const counts2 = setup.printSetupReport(setup.autoSetupConfig());
  check("report counts unchanged on a second run", counts2.unchanged === 6);
  check("report tolerates an empty list", setup.printSetupReport([]).failed === 0);
  check("report tolerates undefined", setup.printSetupReport().failed === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Caller-supplied tools override the default ──
{
  const dir = tmpDir();
  const setup = setupIn(dir, { tools: ["read_file", "web_search"] });
  setup.autoSetupConfig();
  const mcp = readJson(path.join(setup.setupDir, "mcp-config.json"));
  check("caller tools replace the default list", JSON.stringify(mcp.tools) === JSON.stringify(["read_file", "web_search"]));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_AUTO_SETUP_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_AUTO_SETUP_OK");
}
