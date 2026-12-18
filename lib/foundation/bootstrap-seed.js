// Single seed: replaces api.js seedAgentsFromPersonas + ensureAgentsRegistry
// + seedRegistryFromRemote. One database, one seed, no legacy.
// Phase AP (DB-first, 2026-12-09): the seed INSERTS missing agent rows
// only — it never updates an existing row. Persona==expertise repair is
// syncAgentPersonas (modules/agents.js), called by api.js at boot.
// Model: persona meta (`modelReal`) is the source; agent/*.js pins no model.
"use strict";
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { assertUniqueAliases } = require("../../provider/models/model-mask.js");

const DB_PATH = process.env.DB_PATH || path.join(__dirname, "..", "data", "models.db");
const AGENTS_DIR = process.env.AGENTS_DIR || path.join(__dirname, "..", "agent");
const PERSONAS_DIR = process.env.PERSONAS_DIR || path.join(__dirname, "..", "agent", "meta");
const ETHICS_PATH = process.env.ETHICS_PATH || path.join(__dirname, "ethics-rules.json");
const SCHEMA_PATH = process.env.SCHEMA_PATH || path.join(__dirname, "db-schema.sql");

const NEW_COLUMNS = {
  domain: "TEXT",
  triggers: "TEXT NOT NULL DEFAULT '[]'",
  tools: "TEXT NOT NULL DEFAULT '[]'",
  forbidden: "TEXT NOT NULL DEFAULT '[]'",
  requires: "TEXT NOT NULL DEFAULT '[]'",
  provider: "TEXT",
  alias: "TEXT",
};

function fail(message) {
  throw new Error("bootstrap-seed: " + message);
}

function mustExist(p, name) {
  if (!fs.existsSync(p)) fail(name + " not found: " + p);
}

function ensureColumns(db) {
  const have = new Set(
    db.prepare("PRAGMA table_info(agents)").all().map((c) => c.name)
  );
  for (const [col, type] of Object.entries(NEW_COLUMNS)) {
    if (!have.has(col)) db.prepare(`ALTER TABLE agents ADD COLUMN ${col} ${type}`).run();
  }
}

function loadPersonas(personasDir) {
  const out = new Map();
  for (const file of fs.readdirSync(personasDir).filter((f) => f.endsWith(".json"))) {
    const meta = JSON.parse(fs.readFileSync(path.join(personasDir, file), "utf8"));
    if (!meta.id) fail("persona file without id: " + file);
    out.set(meta.id, meta);
  }
  return out;
}

function seedAgents(db, personas, agentsDir) {
  // Phase AP (DB-first, 2026-12-09 — supersedes the 2026-11-30 "file
  // wins" rule): agent files are SEED ONLY. A row that already exists
  // keeps the admin's persona/model/priority — the old ON CONFLICT DO
  // UPDATE overwrote them from files on every boot, which is exactly
  // what made admin edits vanish. New agents are inserted; corruption
  // (persona == expertise) is repaired by syncAgentPersonas at boot,
  // never here. Returns the number of rows actually inserted.
  const upsert = db.prepare(`
    INSERT INTO agents (id, name, role, model, alias, expertise, persona, enabled, priority,
      domain, triggers, tools, forbidden, requires, provider, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `);
  const now = Date.now();
  let count = 0;
  const files = fs
    .readdirSync(agentsDir)
    .filter((f) => f.endsWith(".js") && f !== "index.js")
    .sort();
  for (const file of files) {
    const agent = require(path.join(agentsDir, file));
    if (!agent.id) fail("agent file without id: " + file);
    const meta = personas.get(agent.id);
    if (!meta) fail("no domain metadata for agent: " + agent.id);
    if (!meta.modelId) fail("no alias for agent: " + agent.id);
    // Model comes from persona metadata (`modelReal`), never from the agent
    // file — agent/*.js carries no model literal anymore.
    if (!meta.modelReal) fail("no real model for agent: " + agent.id);
    if (!agent.persona) fail("no persona text for agent: " + agent.id);
    count += upsert.run(
      agent.id,
      agent.name || agent.id,
      agent.role || "general",
      meta.modelReal,
      meta.modelId,
      agent.expertise || "",
      agent.persona,
      agent.priority ?? 99,
      meta.domain || null,
      JSON.stringify(meta.triggers || []),
      JSON.stringify(meta.tools || []),
      JSON.stringify(meta.forbidden || []),
      JSON.stringify(meta.requires || []),
      meta.provider ?? null,
      now
    ).changes;
  }
  return count;
}

function seedRules(db, ethicsPath) {
  const rules = JSON.parse(fs.readFileSync(ethicsPath, "utf8")).rules;
  if (!Array.isArray(rules) || rules.length === 0) fail("no ethics rules in: " + ethicsPath);
  const upsert = db.prepare(`
    INSERT INTO ethics_rules (id, text, scope, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET text = excluded.text, scope = excluded.scope,
      updated_at = excluded.updated_at
  `);
  const now = Date.now();
  for (const r of rules) {
    if (!r.id || !r.text) fail("ethics rule without id/text");
    upsert.run(r.id, r.text, r.scope || "shared", now);
  }
  return rules.length;
}

function seed({ db, schemaPath, agentsDir, personasDir, ethicsPath }) {
  if (!db) fail("no db handle");
  mustExist(agentsDir, "AGENTS_DIR");
  mustExist(personasDir, "PERSONAS_DIR");
  mustExist(ethicsPath, "ETHICS_PATH");
  mustExist(schemaPath, "SCHEMA_PATH");
  db.exec(fs.readFileSync(schemaPath, "utf8"));
  ensureColumns(db);
  const personas = loadPersonas(personasDir);
  assertUniqueAliases([...personas.values()]);
  const agents = seedAgents(db, personas, agentsDir);
  const rules = seedRules(db, ethicsPath);
  return { agents, rules };
}

function main() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  try {
    const { agents, rules } = seed({
      db,
      schemaPath: SCHEMA_PATH,
      agentsDir: AGENTS_DIR,
      personasDir: PERSONAS_DIR,
      ethicsPath: ETHICS_PATH,
    });
    console.log(JSON.stringify({ ok: true, db: DB_PATH, agents, rules }));
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { seed };
