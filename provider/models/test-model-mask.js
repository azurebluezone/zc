"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const m = require("./model-mask.js");

const db = new DatabaseSync(":memory:");
db.exec(fs.readFileSync(path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql"), "utf8"));

const now = Date.now();
const addAgent = db.prepare(
  "INSERT INTO agents (id, name, role, model, alias, expertise, persona, enabled, priority, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)"
);
const addModel = db.prepare(
  "INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at) VALUES (?, ?, ?, ?, 'chat', ?, ?)"
);
addAgent.run("bug-hunter", "Bug Hunter", "debugging", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "debug-reasoning", "bugs", "Finds bugs.", 2, now);
addAgent.run("code-guru", "Code Guru", "architecture", "nvidia/nemotron-3.5-bolt-e4b", "code-arch", "arch", "Designs.", 1, now);
addAgent.run("sec", "Sec", "security", "nvidia/nemotron-3.5-lightning-30b-a3b", "sec-guard", "sec", "Guards.", 3, now);
addAgent.run("shared", "Shared", "general", "shared-model", "shared-alias", "", "Shares.", 7, now);
addModel.run("opencode", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "OpenCode", 6, now);
addModel.run("groq", "nvidia/nemotron-3.5-bolt-e4b", "nvidia/nemotron-3.5-bolt-e4b", "Groq", 2, now);
addModel.run("opencode", "shared-model", "shared-model", "OpenCode", 6, now);
addModel.run("groq", "shared-model", "shared-model", "Groq", 2, now);

const r1 = m.resolveAlias({ db, alias: "debug-reasoning" });
assert.deepEqual(r1, { ok: true, provider: "opencode", name: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", apiModel: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning" });
const r2 = m.resolveAlias({ db, alias: "code-arch" });
assert.equal(r2.provider, "groq");
assert.equal(m.resolveAlias({ db, alias: "no-such" }).reason, "unknown-alias");
assert.equal(m.resolveAlias({ db, alias: "" }).reason, "no-alias");
assert.equal(m.resolveAlias({ db, alias: "sec-guard" }).reason, "model-not-seeded");
assert.equal(m.resolveAlias({ db, alias: "shared-alias" }).reason, "ambiguous-model");
assert.throws(() => m.resolveAlias({ alias: "debug-reasoning" }), /no db handle/);

assert.deepEqual(m.checkLeak("Use debug-reasoning for this.", ["nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"]), { ok: true });
const leak = m.checkLeak("The model NVIDIA/Nemotron-3.5-Bolt-E4B answered.", ["nvidia/nemotron-3.5-bolt-e4b"]);
assert.equal(leak.ok, false);
assert.deepEqual(leak.leaked, ["nvidia/nemotron-3.5-bolt-e4b"]);
assert.deepEqual(m.checkLeak("", ["nvidia/nemotron-3.5-bolt-e4b"]), { ok: true });

// stripRealNames (Step 3, M5): a real name is replaced by its alias, or
// by "[model]" when no alias is known. Case-insensitive; clean text is
// left alone.
assert.equal(
  m.stripRealNames("I am nvidia/nemotron-3.5-bolt-e4b, the model.", { "nvidia/nemotron-3.5-bolt-e4b": "code-arch" }),
  "I am code-arch, the model.");
assert.equal(
  m.stripRealNames("The model NVIDIA/Nemotron-3.5-Bolt-E4B answered.", { "nvidia/nemotron-3.5-bolt-e4b": "code-arch" }),
  "The model code-arch answered.");
assert.equal(
  m.stripRealNames("I am gemma4-coding-Q4_K_M.", { "gemma4-coding-Q4_K_M": null }),
  "I am [model].");
assert.equal(
  m.stripRealNames("No model named here.", { "nvidia/nemotron-3.5-bolt-e4b": "code-arch" }),
  "No model named here.");

assert.equal(m.assertUniqueAliases([{ id: "a", modelId: "x" }, { id: "b", modelId: "y" }]), true);
assert.throws(() => m.assertUniqueAliases([{ id: "a", modelId: "x" }, { id: "b", modelId: "x" }]), /duplicate alias: x \(a, b\)/);
assert.throws(() => m.assertUniqueAliases([{ id: "a" }]), /without alias/);
db.close();

// Seed integration: alias lands in the agents table, duplicate alias fails.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "models5-"));
const agentsDir = path.join(tmp, "agent");
const personasDir = path.join(tmp, "meta");
fs.mkdirSync(agentsDir);
fs.mkdirSync(personasDir);
const agents = [
  { id: "agent-a", name: "Agent A", role: "debugging", model: "model-a", expertise: "bugs", persona: "Finds bugs.", priority: 1 },
  { id: "agent-b", name: "Agent B", role: "security", model: "model-b", expertise: "sec", persona: "Guards security.", priority: 2 },
];
for (const a of agents) {
  fs.writeFileSync(path.join(agentsDir, a.id + ".js"), "\"use strict\";\nmodule.exports = " + JSON.stringify(a) + ";\n");
  fs.writeFileSync(path.join(personasDir, a.id + ".json"), JSON.stringify({
    id: a.id, name: a.name, role: a.role, domain: a.role,
    triggers: [], tools: [], forbidden: [], requires: [],
    modelId: a.id + "-model", modelReal: a.model, provider: null, priority: a.priority,
  }));
}
const schemaPath = path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql");
const ethicsPath = path.join(__dirname, "..", "..", "lib", "foundation", "ethics-rules.json");
const env = {
  ...process.env,
  DB_PATH: path.join(tmp, "models.db"),
  AGENTS_DIR: agentsDir,
  PERSONAS_DIR: personasDir,
  ETHICS_PATH: ethicsPath,
  SCHEMA_PATH: schemaPath,
};
const cli = spawnSync(process.execPath, [path.join(__dirname, "..", "..", "lib", "foundation", "bootstrap-seed.js")], { env, encoding: "utf8" });
assert.equal(cli.status, 0, cli.stderr);
assert.deepEqual(JSON.parse(cli.stdout), { ok: true, db: path.join(tmp, "models.db"), agents: 2, rules: 6 });
const checkDb = new DatabaseSync(path.join(tmp, "models.db"));
assert.equal(checkDb.prepare("SELECT alias FROM agents WHERE id='agent-a'").get().alias, "agent-a-model");
assert.equal(checkDb.prepare("SELECT model FROM agents WHERE id='agent-a'").get().model, "model-a");
checkDb.close();

// Duplicate alias must fail the seed.
fs.writeFileSync(path.join(personasDir, "agent-b.json"), JSON.stringify({
  id: "agent-b", name: "Agent B", role: "security", domain: "security",
  triggers: [], tools: [], forbidden: [], requires: [],
  modelId: "agent-a-model", modelReal: "model-b", provider: null, priority: 2,
}));
const cli2 = spawnSync(process.execPath, [path.join(__dirname, "..", "..", "lib", "foundation", "bootstrap-seed.js")], { env, encoding: "utf8" });
assert.notEqual(cli2.status, 0);
assert.match(cli2.stderr, /duplicate alias: agent-a-model/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("model-mask tests: all pass");
