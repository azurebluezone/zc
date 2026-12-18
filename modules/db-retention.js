// DB retention (Phase AR, audit D-09). Before this module the gateway
// kept everything forever — sessions, request_log, session_log and
// agent_memory had no pruning, and userCache.prune() had no production
// caller. One pass runs at boot and then every 24h (api.js schedules
// it; the interval is unref'd so it never keeps the process alive).
//
// Bounds come from the config SSOT (modules/config.js, admin-mutable
// DB settings, never env, never hardcoded): retention_log_days (30)
// bounds the two log tables, retention_agent_memory_days (90) bounds
// agent_memory rows, and the existing agent_memory_max_entries (10)
// bounds the entries array inside a surviving row. Admin data —
// agents, models, providers, users, settings — is never touched.
//
// A pass never throws: a missing table (old DB) or a failed statement
// is skipped and reported in `errors`, so retention can never break
// boot or a request.
"use strict";

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_INTERVAL_MS = DAY_MS;
const DEFAULT_LOG_DAYS = 30;
const DEFAULT_MEMORY_DAYS = 90;
const DEFAULT_MAX_ENTRIES = 10;

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Run one retention pass over the gateway database.
//   db: the node:sqlite Database — required.
//   logDays: delete request_log / session_log rows older than this (days).
//   memoryDays: delete agent_memory rows older than this (days).
//   maxEntries: trim the entries array of a surviving agent_memory row.
//   userCache: optional user-cache handle; its prune() runs too.
//   dryRun: report what would be deleted, delete nothing.
//   now: ms epoch for "now" (tests pin it; default Date.now()).
// Returns { sessions, requestLog, sessionLog, agentMemoryRows,
//           agentMemoryEntries, userCache, dryRun, errors }.
function runDbRetention(opts) {
  const o = opts || {};
  const db = o.db;
  const now = isFiniteNumber(o.now) ? o.now : Date.now();
  const logDays = isFiniteNumber(o.logDays) && o.logDays > 0 ? o.logDays : DEFAULT_LOG_DAYS;
  const memoryDays = isFiniteNumber(o.memoryDays) && o.memoryDays > 0 ? o.memoryDays : DEFAULT_MEMORY_DAYS;
  const maxEntries = isFiniteNumber(o.maxEntries) && o.maxEntries > 0 ? Math.floor(o.maxEntries) : DEFAULT_MAX_ENTRIES;
  const dryRun = !!o.dryRun;
  const out = {
    sessions: 0,
    requestLog: 0,
    sessionLog: 0,
    agentMemoryRows: 0,
    agentMemoryEntries: 0,
    userCache: 0,
    dryRun,
    errors: [],
  };
  if (!db || typeof db.prepare !== "function") {
    out.errors.push({ table: "(db)", error: "no database given" });
    return out;
  }
  const logCutoff = now - logDays * DAY_MS;
  const memoryCutoff = now - memoryDays * DAY_MS;

  // One table at a time; a failure in one never stops the others.
  function del(table, sql, params) {
    try {
      if (dryRun) {
        const row = db.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE " + sql).get(...params);
        return row ? row.n : 0;
      }
      return db.prepare("DELETE FROM " + table + " WHERE " + sql).run(...params).changes || 0;
    } catch (err) {
      out.errors.push({ table, error: err.message });
      return 0;
    }
  }

  // Expired sessions are dead by time; revoked ones are dead by decision.
  // Either way the token no longer authenticates, so the row is garbage.
  out.sessions = del("sessions", "expires_at <= ? OR revoked = 1", [now]);
  out.requestLog = del("request_log", "at < ?", [logCutoff]);
  out.sessionLog = del("session_log", "at < ?", [logCutoff]);
  out.agentMemoryRows = del("agent_memory", "updated_at < ?", [memoryCutoff]);

  // Trim the entries array of surviving agent_memory rows to the cap —
  // the newest turns are kept, the oldest dropped.
  try {
    const rows = db.prepare("SELECT agent_id, session_id, entries FROM agent_memory").all();
    for (const row of rows) {
      let entries;
      try {
        entries = JSON.parse(row.entries);
      } catch (_) {
        continue; // corrupt entries are not ours to rewrite
      }
      if (!Array.isArray(entries) || entries.length <= maxEntries) continue;
      const excess = entries.length - maxEntries;
      out.agentMemoryEntries += excess;
      if (!dryRun) {
        const kept = entries.slice(-maxEntries);
        try {
          db.prepare("UPDATE agent_memory SET entries = ? WHERE agent_id = ? AND session_id = ?")
            .run(JSON.stringify(kept), row.agent_id, row.session_id);
        } catch (err) {
          out.errors.push({ table: "agent_memory", error: err.message });
          out.agentMemoryEntries -= excess;
        }
      }
    }
  } catch (err) {
    out.errors.push({ table: "agent_memory", error: err.message });
  }

  // The file-backed user cache has its own prune(); it had no
  // production caller before this job.
  if (o.userCache && typeof o.userCache.prune === "function") {
    try {
      const pruned = o.userCache.prune();
      out.userCache = pruned && typeof pruned.removed === "number" ? pruned.removed : 0;
    } catch (err) {
      out.errors.push({ table: "user_cache", error: err.message });
    }
  }
  return out;
}

module.exports = {
  runDbRetention,
  RETENTION_INTERVAL_MS,
  DEFAULT_LOG_DAYS,
  DEFAULT_MEMORY_DAYS,
  DEFAULT_MAX_ENTRIES,
};
