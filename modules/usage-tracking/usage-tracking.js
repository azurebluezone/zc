// Phase Q: usage tracking (P1 gap #22) + tool on/off store (#93).
//
// SQLite-backed stats for everything the gateway does: which model was
// called, which agent, which provider, which tool, which domain, and a
// request log. The admin endpoints (#92/#93/#95) read from these tables.
// A tool with no override is enabled (the store only records an admin's
// explicit on/off choice).
"use strict";

function createUsageTracker(db) {
  const TABLES = [
    `CREATE TABLE IF NOT EXISTS provider_stats (
      provider TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_ok_at INTEGER NOT NULL DEFAULT 0,
      last_fail_at INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS model_stats (
      model TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS agent_stats (
      agent TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS tool_stats (
      tool TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS domain_stats (
      domain TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      route TEXT NOT NULL DEFAULT '',
      agent TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      ms INTEGER NOT NULL DEFAULT 0,
      user_id TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS session_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      route TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS tool_overrides (
      tool TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    )`,
  ];
  for (const sql of TABLES) db.exec(sql);

  function now() {
    return Date.now();
  }

  function dbRun(sql, params) {
    return db.prepare(sql).run(...(params || []));
  }

  function upsertStat(table, keyCol, key, patch) {
    // patch: {calls?, tokens_in?, tokens_out?, errors?, last_ok_at?, last_fail_at?}
    // last_ok_at / last_fail_at only move when the new value is non-zero
    // (a failure must not wipe the last success time, and vice versa).
    const at = now();
    const hasTokens = table === "model_stats";
    const isProvider = table === "provider_stats";
    const insertCols = [keyCol, "calls"];
    const insertVals = [key, patch.calls || 0];
    const updates = ["calls = calls + excluded.calls"];
    if (hasTokens) {
      insertCols.push("tokens_in", "tokens_out");
      insertVals.push(patch.tokens_in || 0, patch.tokens_out || 0);
      updates.push("tokens_in = tokens_in + excluded.tokens_in");
      updates.push("tokens_out = tokens_out + excluded.tokens_out");
    }
    insertCols.push("errors", "last_at");
    insertVals.push(patch.errors || 0, at);
    updates.push("errors = errors + excluded.errors");
    updates.push("last_at = excluded.last_at");
    if (isProvider) {
      insertCols.push("last_ok_at", "last_fail_at");
      insertVals.push(patch.last_ok_at || 0, patch.last_fail_at || 0);
      updates.push("last_ok_at = CASE WHEN excluded.last_ok_at > 0 THEN excluded.last_ok_at ELSE last_ok_at END");
      updates.push("last_fail_at = CASE WHEN excluded.last_fail_at > 0 THEN excluded.last_fail_at ELSE last_fail_at END");
    }
    dbRun(
      "INSERT INTO " + table + " (" + insertCols.join(", ") + ") VALUES (" + insertCols.map(() => "?").join(", ") + ")" +
      " ON CONFLICT(" + keyCol + ") DO UPDATE SET " + updates.join(", "),
      insertVals
    );
  }

  function recordProviderStat(providerId, opts) {
    if (typeof providerId !== "string" || !providerId) return { ok: false, error: "provider required" };
    const ok = !(opts && opts.ok === false);
    const at = now();
    upsertStat("provider_stats", "provider", providerId, {
      calls: 1,
      errors: ok ? 0 : 1,
      last_ok_at: ok ? at : 0,
      last_fail_at: ok ? 0 : at,
    });
    return { ok: true };
  }

  function recordModelStat(model, opts) {
    if (typeof model !== "string" || !model) return { ok: false, error: "model required" };
    const ok = !(opts && opts.ok === false);
    upsertStat("model_stats", "model", model, {
      calls: 1,
      tokens_in: (opts && opts.promptTokens) || 0,
      tokens_out: (opts && opts.completionTokens) || 0,
      errors: ok ? 0 : 1,
    });
    return { ok: true };
  }

  function recordAgentStat(agentId, opts) {
    if (typeof agentId !== "string" || !agentId) return { ok: false, error: "agent required" };
    const ok = !(opts && opts.ok === false);
    upsertStat("agent_stats", "agent", agentId, {
      calls: 1,
      errors: ok ? 0 : 1,
    });
    return { ok: true };
  }

  function trackProviderUsage(providerId, opts) {
    return recordProviderStat(providerId, opts);
  }

  function trackModelUsage(model, opts) {
    return recordModelStat(model, opts);
  }

  function trackAgentUsage(agentId, opts) {
    return recordAgentStat(agentId, opts);
  }

  function trackToolUsage(toolName, opts) {
    if (typeof toolName !== "string" || !toolName) return { ok: false, error: "tool required" };
    const ok = !(opts && opts.ok === false);
    upsertStat("tool_stats", "tool", toolName, {
      calls: 1,
      errors: ok ? 0 : 1,
    });
    return { ok: true };
  }

  function trackDomainRequest(domain, opts) {
    if (typeof domain !== "string" || !domain) return { ok: false, error: "domain required" };
    const ok = !(opts && opts.ok === false);
    upsertStat("domain_stats", "domain", domain, {
      calls: 1,
      errors: ok ? 0 : 1,
    });
    return { ok: true };
  }

  function recordRequestLog(entry) {
    const e = entry || {};
    const res = dbRun(
      "INSERT INTO request_log (at, route, agent, model, provider, status, ms, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        now(),
        typeof e.route === "string" ? e.route : "",
        typeof e.agentId === "string" ? e.agentId : "",
        typeof e.model === "string" ? e.model : "",
        typeof e.provider === "string" ? e.provider : "",
        typeof e.status === "string" ? e.status : "",
        Number.isInteger(e.ms) && e.ms >= 0 ? e.ms : 0,
        typeof e.userId === "string" ? e.userId : "",
      ]
    );
    return { ok: true, id: Number(res.lastInsertRowid) };
  }

  function recordSessionTouch(userId, route) {
    // Auth already updates users.last_used_at on every request; this is
    // the activity log (who used which route, when).
    if (typeof userId !== "string" || !userId) return { ok: false, error: "user required" };
    dbRun("INSERT INTO session_log (at, user_id, route) VALUES (?, ?, ?)", [
      now(),
      userId,
      typeof route === "string" ? route : "",
    ]);
    return { ok: true };
  }

  function getProviderStat(providerId) {
    if (typeof providerId !== "string" || !providerId) return null;
    const row = db.prepare("SELECT * FROM provider_stats WHERE provider = ?").get(providerId);
    return row || null;
  }

  function loadUsageFromDb() {
    return {
      providers: db.prepare("SELECT * FROM provider_stats ORDER BY calls DESC").all(),
      models: db.prepare("SELECT * FROM model_stats ORDER BY calls DESC").all(),
      agents: db.prepare("SELECT * FROM agent_stats ORDER BY calls DESC").all(),
      tools: db.prepare("SELECT * FROM tool_stats ORDER BY calls DESC").all(),
      domains: db.prepare("SELECT * FROM domain_stats ORDER BY calls DESC").all(),
      recentRequests: db.prepare("SELECT * FROM request_log ORDER BY id DESC LIMIT 20").all(),
      recentSessions: db.prepare("SELECT * FROM session_log ORDER BY id DESC LIMIT 20").all(),
    };
  }

  function getUsageStats() {
    const data = loadUsageFromDb();
    const totals = {
      requests: data.recentRequests.length > 0
        ? db.prepare("SELECT COUNT(*) AS n FROM request_log").get().n
        : 0,
      tokensIn: data.models.reduce((s, r) => s + (r.tokens_in || 0), 0),
      tokensOut: data.models.reduce((s, r) => s + (r.tokens_out || 0), 0),
      errors:
        data.providers.reduce((s, r) => s + (r.errors || 0), 0) +
        data.models.reduce((s, r) => s + (r.errors || 0), 0),
    };
    return { at: now(), totals, ...data };
  }

  function setToolEnabled(tool, enabled) {
    if (typeof tool !== "string" || !tool.trim()) return { ok: false, error: "tool required" };
    if (typeof enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
    dbRun(
      "INSERT INTO tool_overrides (tool, enabled, updated_at) VALUES (?, ?, ?)" +
      " ON CONFLICT(tool) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
      [tool.trim(), enabled ? 1 : 0, now()]
    );
    return { ok: true, tool: tool.trim(), enabled };
  }

  function isToolEnabled(tool) {
    if (typeof tool !== "string" || !tool) return true;
    const row = db.prepare("SELECT enabled FROM tool_overrides WHERE tool = ?").get(tool);
    if (!row) return true; // No override: enabled (the default).
    return row.enabled === 1;
  }

  function listToolOverrides() {
    return db.prepare("SELECT tool, enabled, updated_at FROM tool_overrides ORDER BY tool").all()
      .map((r) => ({ tool: r.tool, enabled: r.enabled === 1, updated_at: r.updated_at }));
  }

  function listToolStats() {
    return db.prepare("SELECT * FROM tool_stats ORDER BY calls DESC").all();
  }

  // Phase AI (#94): the session-log reader. The route reads the log
  // through these — never raw SQL in api.js, never an invented row.
  // A bad limit fails closed (throw) instead of silently clamping:
  // the route validates first and answers 400, so a throw here
  // means a caller bug, not a client value.
  function validLimit(limit) {
    return Number.isSafeInteger(limit) && limit > 0;
  }

  function listSessionLog(limit) {
    if (!validLimit(limit)) throw new Error("invalid limit");
    return db.prepare(
      "SELECT id, at, user_id, route FROM session_log ORDER BY id DESC LIMIT ?"
    ).all(limit);
  }

  function listRecentRequests(limit) {
    if (!validLimit(limit)) throw new Error("invalid limit");
    return db.prepare(
      "SELECT id, at, route, agent, model, provider, status, ms, user_id FROM request_log ORDER BY id DESC LIMIT ?"
    ).all(limit);
  }

  function countAgentCalls() {
    const row = db.prepare("SELECT COALESCE(SUM(calls), 0) AS c FROM agent_stats").get();
    return row ? row.c : 0;
  }

  return {
    dbRun,
    recordProviderStat,
    recordModelStat,
    recordAgentStat,
    trackProviderUsage,
    trackModelUsage,
    trackAgentUsage,
    trackToolUsage,
    trackDomainRequest,
    recordRequestLog,
    recordSessionTouch,
    getProviderStat,
    loadUsageFromDb,
    getUsageStats,
    setToolEnabled,
    isToolEnabled,
    listToolOverrides,
    listToolStats,
    listSessionLog,
    listRecentRequests,
    countAgentCalls,
  };
}

module.exports = { createUsageTracker };
