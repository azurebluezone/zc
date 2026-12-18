// Phase R: the context pack (the tray) — the 3-layer context loader.
// Layer 1: SSOT (the project's single source of truth).
// Layer 2: Syllabus (the project's diary/rules).
// Layer 3: Agent memory (what this agent said in this session).
// Plus client list persistence (clients.json in the data dir, so the
// client list survives a restart — the old /api/clients only read the
// live session registry).
//
// The pack is bounded: a total budget (default 6000 chars) keeps the
// prompt from bloating. It is only injected when a project is set (the
// client passes `project` or set a working dir) — otherwise the system
// prompt is just the persona, as before.
"use strict";

const fs = require("fs");
const path = require("path");
const { ensureWorkspacePaths } = require("../workspace");
const { readSyllabus } = require("../syllabus");

const DEFAULT_BUDGET = 6000;
const SSOT_BUDGET = 2500;
const SYLLABUS_BUDGET = 2500;
const MEMORY_BUDGET = 1000;
const MEMORY_MAX_ENTRIES = 10;
const MEMORY_ENTRY_MAX_CHARS = 500;

function trimText(text, budget) {
  const s = typeof text === "string" ? text.trim() : "";
  // Phase AP (audit D-21): a budget of 0 (or an unusable one) means the
  // layer is OFF — it used to return the whole text, so "off" silently
  // meant "unlimited" and a full file flowed into the prompt. Every
  // caller passes a finite budget (layers default upstream), so no
  // caller depends on budget 0 meaning "full text".
  if (!s || !Number.isFinite(budget) || budget <= 0) return "";
  if (s.length <= budget) return s;
  return s.slice(0, Math.max(0, budget - 18)) + "\n...[context cut]";
}

function createContextPack(opts) {
  const o = opts || {};
  const db = o.db;
  if (!db || typeof db.prepare !== "function") {
    throw new Error("createContextPack needs an open SQLite database handle");
  }
  const dataDir = typeof o.dataDir === "string" ? o.dataDir : "";
  const clientsPath = dataDir ? path.join(dataDir, "clients.json") : "";

  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_memory (
      agent_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      project_dir TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      entries TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (agent_id, session_id)
    );
  `);

  // ── Layer 1: SSOT auto-inject (#29) ──
  function readSSOT(projectDir, budget) {
    if (typeof projectDir !== "string" || !projectDir) return "";
    try {
      const ssotPath = ensureWorkspacePaths(projectDir).ssot;
      const text = fs.readFileSync(ssotPath, "utf8");
      return trimText(text, budget === undefined ? SSOT_BUDGET : budget);
    } catch (_) {
      return "";
    }
  }

  // ── Layer 2: Syllabus ──
  function readSyllabusText(projectDir, budget) {
    if (typeof projectDir !== "string" || !projectDir) return "";
    try {
      const text = readSyllabus(projectDir);
      return trimText(text, budget === undefined ? SYLLABUS_BUDGET : budget);
    } catch (_) {
      return "";
    }
  }

  // ── Layer 3: Per-agent memory (#32) ──
  function parseEntries(text) {
    try {
      const v = JSON.parse(text || "[]");
      return Array.isArray(v) ? v : [];
    } catch (_) {
      return [];
    }
  }

  function saveAgentMemory(agentId, sessionId, entry, opts) {
    if (typeof agentId !== "string" || !agentId) return { ok: false, error: "agent required" };
    if (typeof sessionId !== "string" || !sessionId) return { ok: false, error: "session required" };
    // Phase T: the cap is a runtime knob (agent_memory_max_entries).
    const maxEntries =
      opts && Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
        ? Math.min(opts.maxEntries, 50)
        : MEMORY_MAX_ENTRIES;
    const e = entry || {};
    const clean = {
      at: Date.now(),
      input: trimText(typeof e.input === "string" ? e.input : "", MEMORY_ENTRY_MAX_CHARS),
      answer: trimText(typeof e.answer === "string" ? e.answer : "", MEMORY_ENTRY_MAX_CHARS),
    };
    const row = db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId);
    const entries = parseEntries(row ? row.entries : "[]");
    entries.push(clean);
    const kept = entries.slice(-maxEntries);
    const now = Date.now();
    db.prepare(
      "INSERT INTO agent_memory (agent_id, session_id, project_dir, created_at, updated_at, entries) VALUES (?, ?, ?, ?, ?, ?)" +
      " ON CONFLICT(agent_id, session_id) DO UPDATE SET updated_at = excluded.updated_at, entries = excluded.entries, project_dir = excluded.project_dir"
    ).run(agentId, sessionId, typeof e.projectDir === "string" ? e.projectDir : "", row ? now : now, now, JSON.stringify(kept));
    return { ok: true, entries: kept.length };
  }

  function getAgentMemory(agentId, sessionId) {
    if (typeof agentId !== "string" || !agentId) return [];
    if (typeof sessionId !== "string" || !sessionId) return [];
    const row = db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId);
    return parseEntries(row ? row.entries : "[]");
  }

  // ── The 3-layer loader (#34) ──
  // Phase T: the budgets are runtime knobs (context_budget_*). Each
  // layer budget is an optional override; without it the default stands.
  function injectContext(spec) {
    const s = spec || {};
    const budget = Number.isFinite(s.budget) && s.budget > 0 ? s.budget : DEFAULT_BUDGET;
    const ssotBudget = Number.isFinite(s.ssotBudget) && s.ssotBudget >= 0 ? s.ssotBudget : SSOT_BUDGET;
    const syllabusBudget = Number.isFinite(s.syllabusBudget) && s.syllabusBudget >= 0 ? s.syllabusBudget : SYLLABUS_BUDGET;
    const memoryBudget = Number.isFinite(s.memoryBudget) && s.memoryBudget >= 0 ? s.memoryBudget : MEMORY_BUDGET;
    const ssot = readSSOT(s.projectDir, ssotBudget);
    const syllabus = readSyllabusText(s.projectDir, syllabusBudget);
    const memory = getAgentMemory(s.agentId, s.sessionId);
    const parts = [];
    const layers = {
      ssot: { included: ssot.length > 0, chars: ssot.length },
      syllabus: { included: syllabus.length > 0, chars: syllabus.length },
      agentMemory: { included: memory.length > 0, entries: memory.length, chars: 0 },
    };
    if (ssot) parts.push("SSOT (single source of truth):\n" + ssot + "\n--- END SSOT ---");
    if (syllabus) parts.push("SYLLABUS:\n" + syllabus + "\n--- END SYLLABUS ---");
    if (memory.length) {
      const lines = memory.map((m) => {
        const input = String((m && m.input) || "").replace(/\s+/g, " ").trim();
        const answer = String((m && m.answer) || "").replace(/\s+/g, " ").trim();
        return "user: " + input + "\nassistant: " + answer;
      });
      const memoryText = lines.join("\n");
      const trimmed = trimText(memoryText, memoryBudget);
      layers.agentMemory.chars = trimmed.length;
      parts.push("AGENT MEMORY (last " + memory.length + " turns, this session):\n" + trimmed + "\n--- END AGENT MEMORY ---");
    }
    let text = parts.join("\n\n");
    let truncated = false;
    if (text.length > budget) {
      text = text.slice(0, Math.max(0, budget - 18)) + "\n...[context cut]";
      truncated = true;
    }
    return { text, layers, chars: text.length, truncated };
  }

  // ── Client list persistence (#33) ──
  let clientCache = null; // null = not loaded yet

  function loadClientsCache() {
    if (clientCache !== null) return clientCache;
    clientCache = [];
    if (clientsPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(clientsPath, "utf8"));
        if (Array.isArray(parsed)) clientCache = parsed.filter((c) => c && typeof c.id === "string" && c.id);
      } catch (_) {
        clientCache = [];
      }
    }
    return clientCache;
  }

  function readClients() {
    return loadClientsCache().map((c) => ({ ...c }));
  }

  function flushClientsSync() {
    if (!clientsPath) return { ok: false, error: "no data dir" };
    loadClientsCache();
    try {
      fs.writeFileSync(clientsPath, JSON.stringify(clientCache, null, 2) + "\n", "utf8");
      return { ok: true, clients: clientCache.length };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  function saveClient(client) {
    const c = client || {};
    if (typeof c.id !== "string" || !c.id) return { ok: false, error: "client id required" };
    loadClientsCache();
    const now = Date.now();
    const existing = clientCache.find((x) => x.id === c.id);
    if (existing) {
      if (typeof c.name === "string" && c.name) existing.name = c.name;
      if (Number.isFinite(c.last_seen_at)) existing.last_seen_at = c.last_seen_at;
      if (Number.isInteger(c.sessions)) existing.sessions = c.sessions;
    } else {
      clientCache.push({
        id: c.id,
        name: typeof c.name === "string" ? c.name : c.id,
        last_seen_at: Number.isFinite(c.last_seen_at) ? c.last_seen_at : now,
        sessions: Number.isInteger(c.sessions) ? c.sessions : 0,
      });
    }
    flushClientsSync();
    return { ok: true, client: { ...clientCache.find((x) => x.id === c.id) } };
  }

  function updateClientHeartbeat(clientId, name) {
    if (typeof clientId !== "string" || !clientId) return { ok: false, error: "client id required" };
    loadClientsCache();
    const now = Date.now();
    const existing = clientCache.find((x) => x.id === clientId);
    if (existing) {
      existing.last_seen_at = now;
      if (typeof name === "string" && name) existing.name = name;
    } else {
      clientCache.push({
        id: clientId,
        name: typeof name === "string" && name ? name : clientId,
        last_seen_at: now,
        sessions: 0,
      });
    }
    flushClientsSync();
    return { ok: true, client: { ...clientCache.find((x) => x.id === clientId) } };
  }

  return {
    readSSOT,
    readSyllabusText,
    saveAgentMemory,
    getAgentMemory,
    injectContext,
    readClients,
    saveClient,
    flushClientsSync,
    updateClientHeartbeat,
  };
}

module.exports = { createContextPack, DEFAULT_BUDGET, SSOT_BUDGET, SYLLABUS_BUDGET, MEMORY_BUDGET };
