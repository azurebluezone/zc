"use strict";
/**
 * Agent Loader — Mission Barisal v3
 * Loads agent/*.js — the SINGLE source of truth for agent definitions.
 *
 * Priority order:
 *   1. SQLite DB (MODELS_DB) — runtime admin edits
 *   2. agent/*.js — this module (curated defaults; persona lives inline)
 *   3. .zombiecoder/agents/*.md — custom YAML frontmatter overrides
 *
 * PERSONAS.md is NO LONGER read. Every agent carries its own `persona`
 * inline, so a missing or stale markdown file can never drop an agent.
 *
 * MODEL RESOLUTION (see resolveAgentModel):
 *   DB model → persona meta modelReal → agent file model → env AGENT_MODEL → null
 *   A null result is a hard stop: the caller must answer honestly instead
 *   of silently routing the request to an unrelated provider.
 *
 * Zero external dependencies. Pure Node.js fs + path + vm.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// Persona metadata is the SSOT for an agent's model mapping. The agent
// files carry no model literal; the seed writes meta.modelReal into SQLite.
const PERSONAS_DIR = path.join(__dirname, "..", "lib", "foundation", "personas");

function personaModel(agentId) {
  if (!agentId) return "";
  try {
    const file = path.join(PERSONAS_DIR, String(agentId) + ".json");
    if (!fs.existsSync(file)) return "";
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof meta.modelReal === "string" ? meta.modelReal : "";
  } catch (_) {
    return "";
  }
}

/**
 * Resolve which model an agent should run on.
 *
 * @param {object} agent   agent definition (from an agent/*.js file)
 * @param {string} [dbModel] model read from the agents/models table, if any
 * @returns {string|null} canonical model name, or null when nothing resolves.
 *                        null is INTENTIONAL — callers must refuse politely
 *                        rather than guess a provider.
 */
function resolveAgentModel(agent, dbModel) {
  // 1. Runtime DB value (admin-selected) wins when it names a real model.
  if (dbModel && dbModel !== "MODELS_DB") return dbModel;

  // 2. A model declared in the agent file. "MODELS_DB" is a legacy sentinel
  //    from old seeds and is never a model name.
  if (agent && agent.model && agent.model !== "MODELS_DB") return agent.model;

  // 3. Persona metadata (modelReal) — the curated default the bootstrap
  //    seeds into the DB. Keeps file-only agents resolvable without a model
  //    literal in agent/*.js.
  const metaModel = personaModel(agent && agent.id);
  if (metaModel) return metaModel;

  // 4. Global env escape hatch: one knob for every agent.
  if (process.env.AGENT_MODEL) return process.env.AGENT_MODEL;

  // 5. Nothing. The caller reports this honestly — no silent substitution.
  return null;
}

/**
 * Load all agent config files from this directory (agent/*.js).
 * Returns a sorted array of agent objects. If loading fails, returns an
 * empty array (safe fallback) — never throws into the caller.
 */
function loadAgentFiles() {
  const agentsDir = __dirname;
  const agents = [];

  try {
    const files = fs.readdirSync(agentsDir).filter((f) => {
      return (
        f.endsWith(".js") &&
        f !== "index.js" &&
        !f.startsWith(".") &&
        !f.startsWith("_")
      );
    });

    for (const file of files) {
      try {
        const agentPath = path.join(agentsDir, file);

        // 1. Read file content as a raw string
        let code = fs.readFileSync(agentPath, "utf8");

        // 2. Strip a BOM if one is present at the very start
        if (code.charCodeAt(0) === 0xFEFF) {
          code = code.slice(1);
        }

        // 3. Execute in a sandboxed context to extract exports. This avoids
        //    require() caching issues and parses the clean string directly.
        const sandbox = {
          module: { exports: {} },
          exports: {},
          require: require, // agent files may require other modules
          __filename: agentPath,
          __dirname: agentsDir,
        };

        vm.runInNewContext(code, sandbox, { filename: file, displayErrors: true });

        const agent = sandbox.module.exports || sandbox.exports;

        // Persona lives IN the agent file. A file without one is invalid —
        // we never fall back to an external markdown document.
        const persona = (agent && agent.persona) || "";

        if (agent && agent.id && persona) {
          agents.push({
            id: agent.id,
            name: agent.name || agent.id,
            // Empty means "resolve from the agents/models table". No model
            // literal and no sentinel are written into the agent object.
            model: agent.model || "",
            role: agent.role || "general",
            // techAgent visual identity — passed through untouched so the
            // admin UI can render an agent without a second lookup.
            avatar: agent.avatar || "",
            color: agent.color || "",
            voiceType: agent.voiceType || "",
            specialization: agent.specialization || agent.expertise || "",
            // Per-persona marker hook: an agent file may declare its own
            // `marker` string; empty means "not written yet", never a guess.
            marker: agent.marker || "",
            expertise: agent.expertise || "",
            priority: parseInt(agent.priority || "99", 10),
            enabled: agent.enabled !== undefined ? (agent.enabled ? 1 : 0) : 1,
            persona: persona,
            mission: agent.mission || "",
            decisionRule: agent.decisionRule || "",
            corePersona: agent.corePersona || "",
            tags: agent.tags || [],
            source: "agent/*.js",
          });
        } else {
          console.warn(
            `[AGENT_LOADER] Invalid agent structure in ${file} ` +
              `(missing ${!agent ? "module" : !agent.id ? "id" : "persona"})`,
          );
        }
      } catch (e) {
        // Skip individual file errors — never crash the loader
        console.error(`[AGENT_LOADER] Skip ${file}: ${e.message}`);
      }
    }
  } catch (e) {
    console.error(`[AGENT_LOADER] Directory read failed: ${e.message}`);
  }

  // Sort by priority (lower = higher priority)
  agents.sort((a, b) => (a.priority || 99) - (b.priority || 99));

  return agents;
}

/**
 * Get a single agent config by ID from the file system.
 * Returns the agent object, or null when not found.
 */
function getAgentById(agentId) {
  const filePath = path.join(__dirname, `${agentId}.js`);
  if (fs.existsSync(filePath)) {
    try {
      delete require.cache[require.resolve(filePath)];
      return require(filePath);
    } catch (e) {
      return null;
    }
  }
  return null;
}

/**
 * Get all agent IDs from the file system.
 */
function listAgentIds() {
  try {
    return fs
      .readdirSync(__dirname)
      .filter((f) => f.endsWith(".js") && f !== "index.js" && !f.startsWith(".") && !f.startsWith("_"))
      .map((f) => f.replace(".js", ""));
  } catch (e) {
    return [];
  }
}

module.exports = {
  loadAgentFiles,
  getAgentById,
  listAgentIds,
  resolveAgentModel,
};
