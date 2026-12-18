"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { boot, loadModels } = require("./boot-wiring.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "models4-"));
const agentsDir = path.join(tmp, "agent");
const personasDir = path.join(tmp, "meta");
fs.mkdirSync(agentsDir);
fs.mkdirSync(personasDir);

const agents = [
  { id: "agent-a", name: "Agent A", role: "debugging", model: "model-a", expertise: "bugs", persona: "Finds bugs.", priority: 1 },
  { id: "agent-b", name: "Agent B", role: "security", model: "model-b", expertise: "sec", persona: "Guards security.", priority: 2 },
];
for (const a of agents) {
  fs.writeFileSync(
    path.join(agentsDir, a.id + ".js"),
    "\"use strict\";\nmodule.exports = " + JSON.stringify(a) + ";\n"
  );
  fs.writeFileSync(
    path.join(personasDir, a.id + ".json"),
    JSON.stringify({
      id: a.id, name: a.name, role: a.role, domain: a.role,
      triggers: [], tools: [], forbidden: [], requires: [],
      modelId: a.id + "-model", modelReal: a.model, provider: null, priority: a.priority,
    })
  );
}

const schemaPath = path.join(__dirname, "..", "..", "lib", "foundation", "db-schema.sql");
const ethicsPath = path.join(__dirname, "..", "..", "lib", "foundation", "ethics-rules.json");

const db = new DatabaseSync(":memory:");
db.exec(fs.readFileSync(schemaPath, "utf8"));
db.exec(
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)"
);
db.prepare("INSERT INTO settings (key, value) VALUES ('provider_disabled', ?)").run(
  JSON.stringify(["opencode"])
);
const now = Date.now();
db.prepare(
  "INSERT INTO providers (id, name, type, base_url, api_key, models, socket_path, priority, enabled, requires_key, source, created_at, updated_at) VALUES ('custom1', 'Custom One', 'openai', 'https://custom.example/v1', 'ENC-XXX', 'old', '', 5, 1, 1, 'db', ?, ?)"
).run(now, now);

const providers = [
  { id: "opencode", name: "OpenCode", type: "openai", baseUrl: "https://opencode.ai/zen/v1", priority: 6, enabled: true, models: ["a", "b"] },
  { id: "groq", name: "Groq", type: "openai", baseUrl: "https://api.groq.com/openai/v1", priority: 2, enabled: true, models: ["c"] },
  // Phase AR (audit D-24): custom1's stored priority is 5 but the list says
  // 2 — the stored (admin-arranged) order must win, not the list order.
  { id: "custom1", name: "CHANGED", type: "openai", baseUrl: "https://changed.example/v1", priority: 2, enabled: true, models: ["x"] },
];

const r = boot({
  db,
  providers,
  agents: { schemaPath, agentsDir, personasDir, ethicsPath },
});

assert.equal(r.ok, true);
assert.equal(r.modelsLoaded, 0);
assert.equal(r.modelsSeeded, 2);
assert.equal(r.staleModelsDeleted, 0);
assert.equal(r.providersInserted, 2);
assert.equal(r.providersUpdatedEnv, 0);
assert.equal(r.providersUpdatedDb, 1);
assert.equal(r.staleProvidersDeleted, 0);
assert.equal(r.dbProvidersLoaded, 1);
assert.equal(r.prioritiesNormalized, 1);
assert.deepEqual(r.servedModels, ["c", "x"]);
assert.equal(r.agentsSeeded, 2);
assert.equal(r.rulesSeeded, 6);

assert.equal(db.prepare("SELECT COUNT(*) c FROM models").get().c, 2);
assert.equal(db.prepare("SELECT COUNT(*) c FROM models WHERE name='a'").get().c, 0);
assert.equal(db.prepare("SELECT COUNT(*) c FROM models WHERE name='c'").get().c, 1);
assert.equal(db.prepare("SELECT COUNT(*) c FROM models WHERE name='x'").get().c, 1);
assert.equal(loadModels(db).rows, 2);

const oc = db.prepare("SELECT * FROM providers WHERE id='opencode'").get();
assert.equal(oc.enabled, 0);
const c1 = db.prepare("SELECT * FROM providers WHERE id='custom1'").get();
assert.equal(c1.api_key, "ENC-XXX");
assert.equal(c1.base_url, "https://custom.example/v1");
assert.equal(c1.name, "Custom One");
assert.equal(c1.models, "x");
// Phase AR (audit D-24): the stored priority 5 survives the boot — the
// list said 2, no renumbering happened, and the model row keeps 5 too.
assert.equal(c1.priority, 5);
assert.equal(db.prepare("SELECT priority p FROM models WHERE provider='custom1' AND name='x'").get().p, 5);
assert.equal(db.prepare("SELECT priority p FROM providers WHERE id='groq'").get().p, 2);
assert.equal(db.prepare("SELECT priority p FROM providers WHERE id='opencode'").get().p, 6);
assert.equal(db.prepare("SELECT COUNT(*) c FROM agents").get().c, 2);
assert.equal(db.prepare("SELECT alias FROM agents WHERE id='agent-a'").get().alias, "agent-a-model");
assert.equal(db.prepare("SELECT COUNT(*) c FROM ethics_rules").get().c, 6);
db.close();

// CLI regression: bootstrap-seed.js still works standalone.
const cliDb = path.join(tmp, "models.db");
const cli = spawnSync(
  process.execPath,
  [path.join(__dirname, "..", "..", "lib", "foundation", "bootstrap-seed.js")],
  {
    env: {
      ...process.env,
      DB_PATH: cliDb,
      AGENTS_DIR: agentsDir,
      PERSONAS_DIR: personasDir,
      ETHICS_PATH: ethicsPath,
      SCHEMA_PATH: schemaPath,
    },
    encoding: "utf8",
  }
);
assert.equal(cli.status, 0, cli.stderr);
assert.deepEqual(JSON.parse(cli.stdout), { ok: true, db: cliDb, agents: 2, rules: 6 });

fs.rmSync(tmp, { recursive: true, force: true });
console.log("boot-wiring tests: all pass");
