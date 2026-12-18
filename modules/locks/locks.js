// Phase AC: lock log (P2 gap #60).
//
// The old code's lock log is a JSON debug memory, not a mutex: every lock
// operation (success/failure/timeout/pending) is one JSON entry in a daily
// file under LOCK_DIR, so a later read can tell what happened and when.
// There is no lock acquisition anywhere in the old code — nothing ever
// "holds" a lock — so this module does not invent one. What it does add,
// honestly, is stale reporting: a "pending" entry older than the stale
// threshold is an operation that started and never finished, and
// getLockStats reports it instead of silently forgetting it.
//
// Same four function names as the old code (gap #60): ensureLockDir,
// writeLockLog, readLockLogs, getLockStats — plus findStaleLocks, which
// getLockStats uses. Same entry schema, same daily files
// (locks/YYYY-MM-DD.json), same caps (2000 entries per day, 30-day
// retention). Three deliberate hardenings over the old code, all
// documented here: (1) readLockLogs validates the date
// (YYYY-MM-DD only) so a crafted date can never escape the lock dir;
// (2) details keys that look like secrets (key/token/secret/password/
// auth/bearer/credential) are dropped before the entry is written, so a
// careless caller can never leak a secret into the log; (3) a second
// "pending" write with a lock_id that is already pending today is
// refused (returns null) — one lock_id, one open operation — instead
// of the old blind append.
//
// A failed log write never breaks a request: writeLockLog catches
// everything and returns null. A corrupt day file reads as empty and
// is rebuilt by the next write. The log is append-only history — stale
// entries are reported, never auto-released or reused, because there
// is nothing to release: the log records what happened, it is not
// the lock itself.
//
// Tunables come from the env SSOT (lib/env.js DEFAULTS: LOCK_STALE_MS,
// LOCK_MAX_PER_DAY, LOCK_RETAIN_DAYS); an explicit opts value wins,
// and an invalid one falls back to the default. LOCK_DIR is a path
// override like CACHE_DIR — api.js resolves it in the "paths" boot
// step and passes lockDir in.
"use strict";

const crypto = require("node:crypto");
const fs = require("fs");
const path = require("path");
const { DEFAULTS } = require("../../lib/env");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SECRET_KEY_RE = /key|token|secret|password|auth|bearer|credential/i;
const DAY_MS = 86400000;

function readPositiveInt(raw, fallback) {
  const n = Number(raw);
  if (Number.isFinite(n) && Number.isInteger(n) && n >= 0) return n;
  return fallback;
}

function readStaleMs(opts) {
  if (opts && opts.staleMs !== undefined) {
    return readPositiveInt(opts.staleMs, Number(DEFAULTS.LOCK_STALE_MS));
  }
  return readPositiveInt(process.env.LOCK_STALE_MS, Number(DEFAULTS.LOCK_STALE_MS));
}

function readMaxPerDay(opts) {
  const n = opts && opts.maxPerDay !== undefined
    ? readPositiveInt(opts.maxPerDay, Number(DEFAULTS.LOCK_MAX_PER_DAY))
    : readPositiveInt(process.env.LOCK_MAX_PER_DAY, Number(DEFAULTS.LOCK_MAX_PER_DAY));
  return n === 0 ? Number(DEFAULTS.LOCK_MAX_PER_DAY) : n;
}

function readRetainDays(opts) {
  const n = opts && opts.retainDays !== undefined
    ? readPositiveInt(opts.retainDays, Number(DEFAULTS.LOCK_RETAIN_DAYS))
    : readPositiveInt(process.env.LOCK_RETAIN_DAYS, Number(DEFAULTS.LOCK_RETAIN_DAYS));
  return n === 0 ? Number(DEFAULTS.LOCK_RETAIN_DAYS) : n;
}

function cleanDetails(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return {};
  const out = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_KEY_RE.test(k)) continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else {
      try {
        out[k] = JSON.parse(JSON.stringify(v));
      } catch (_) {
        // Unserializable value: drop it rather than breaking the write.
      }
    }
  }
  return out;
}

function createLockLog(opts) {
  const o = opts || {};
  const lockDir = o.lockDir || "";
  const now = typeof o.now === "function" ? o.now : () => Date.now();
  const maxPerDay = readMaxPerDay(o);
  const retainDays = readRetainDays(o);
  const staleMs = readStaleMs(o);

  function lockFile(dateStr) {
    return path.join(lockDir, dateStr + ".json");
  }

  function ensureLockDir() {
    if (!lockDir) return;
    if (!fs.existsSync(lockDir)) fs.mkdirSync(lockDir, { recursive: true });
  }

  function readDay(dateStr) {
    if (!DATE_RE.test(dateStr)) return [];
    const file = lockFile(dateStr);
    if (!fs.existsSync(file)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(data) ? data : [];
    } catch (_) {
      return [];
    }
  }

  function rotate() {
    try {
      const cutoff = now() - retainDays * DAY_MS;
      for (const f of fs.readdirSync(lockDir)) {
        if (!f.endsWith(".json")) continue;
        const datePart = f.slice(0, -5);
        if (!DATE_RE.test(datePart)) continue;
        const t = new Date(datePart + "T00:00:00.000Z").getTime();
        if (!Number.isNaN(t) && t < cutoff) {
          try {
            fs.unlinkSync(path.join(lockDir, f));
          } catch (_) {
            // One stale file failing to delete must not break the write.
          }
        }
      }
    } catch (_) {
      // A missing or unreadable lock dir is not a write failure.
    }
  }

  function lastEntryFor(entries, lockId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i] && entries[i].lock_id === lockId) return entries[i];
    }
    return null;
  }

  function writeLockLog(entry) {
    if (!lockDir) return null;
    try {
      const e = entry && typeof entry === "object" ? entry : {};
      const at = new Date(now());
      const dateStr = at.toISOString().slice(0, 10);
      const lockEntry = {
        lock_id: typeof e.lock_id === "string" && e.lock_id ? e.lock_id : crypto.randomUUID(),
        timestamp: at.toISOString(),
        date: dateStr,
        time: at.toISOString().slice(11, 19),
        agent: typeof e.agent === "string" && e.agent ? e.agent : "system",
        operation: typeof e.operation === "string" && e.operation ? e.operation : "unknown",
        status: typeof e.status === "string" && e.status ? e.status : "pending",
        duration_ms: typeof e.duration_ms === "number" && e.duration_ms >= 0 ? Math.floor(e.duration_ms) : 0,
        details: cleanDetails(e.details),
        session_id: typeof e.session_id === "string" ? e.session_id : "",
        provider: typeof e.provider === "string" ? e.provider : "",
        model: typeof e.model === "string" ? e.model : "",
        error: typeof e.error === "string" ? e.error : "",
        request_id: typeof e.request_id === "string" ? e.request_id : "",
        input_preview: typeof e.input_preview === "string" ? e.input_preview : "",
      };
      ensureLockDir();
      const entries = readDay(dateStr);
      // Fail-closed: a lock_id whose latest entry is still "pending" is
      // a lock currently held — a second pending write for it is a
      // second holder, refused instead of logging the same lock twice.
      // A later success/failure/timeout entry closes the lock, so a
      // new pending write after completion is allowed.
      const last = lastEntryFor(entries, lockEntry.lock_id);
      if (lockEntry.status === "pending" && last && last.status === "pending") {
        console.warn("[LOCK_LOG_DUP] lock_id already pending: " + lockEntry.lock_id);
        return null;
      }
      entries.push(lockEntry);
      const kept = entries.length > maxPerDay ? entries.slice(-maxPerDay) : entries;
      fs.writeFileSync(lockFile(dateStr), JSON.stringify(kept, null, 2));
      rotate();
      return lockEntry;
    } catch (err) {
      console.error("[LOCK_LOG_FAIL]", err && err.message ? err.message : err);
      return null;
    }
  }

  function readLockLogs(dateStr) {
    try {
      ensureLockDir();
      if (dateStr) return readDay(String(dateStr));
      const files = fs
        .readdirSync(lockDir)
        .filter((f) => f.endsWith(".json"))
        .sort();
      const all = [];
      for (const f of files) {
        const datePart = f.slice(0, -5);
        if (!DATE_RE.test(datePart)) continue;
        all.push(...readDay(datePart));
      }
      return all;
    } catch (_) {
      return [];
    }
  }

  // Stale means: the lock's latest entry is still "pending" and older
  // than the threshold. A later success/failure/timeout entry closes
  // the lock, so its pending entry is history, not a stale lock.
  function findStaleLocks() {
    const cutoff = now() - staleMs;
    const lastById = new Map();
    for (const e of readLockLogs()) {
      if (!e || typeof e.lock_id !== "string") continue;
      lastById.set(e.lock_id, e);
    }
    const stale = [];
    for (const e of lastById.values()) {
      if (e.status !== "pending") continue;
      const t = new Date(e.timestamp).getTime();
      if (!Number.isNaN(t) && t <= cutoff) stale.push(e);
    }
    stale.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    return stale;
  }

  function getLockStats() {
    const all = readLockLogs();
    const stats = {
      total: all.length,
      by_status: {},
      by_agent: {},
      by_operation: {},
      latest: all.slice(-10).reverse(),
      summary: {},
      agent_health: {},
      trends: {
        today: { total: 0, success: 0, failure: 0, timeout: 0 },
        yesterday: { total: 0, success: 0, failure: 0, timeout: 0 },
      },
      stale: { count: 0, lock_ids: [] },
    };

    const today = new Date(now()).toISOString().slice(0, 10);
    const yesterday = new Date(now() - DAY_MS).toISOString().slice(0, 10);

    for (const l of all) {
      if (!l || typeof l !== "object") continue;
      stats.by_status[l.status] = (stats.by_status[l.status] || 0) + 1;

      if (!stats.by_agent[l.agent]) {
        stats.by_agent[l.agent] = {
          total: 0,
          success: 0,
          failure: 0,
          timeout: 0,
          errors: [],
          lastError: null,
          avgDuration: 0,
        };
      }
      const a = stats.by_agent[l.agent];
      a.total++;
      if (l.status === "success") a.success++;
      if (l.status === "failure") {
        a.failure++;
        if (l.error) a.errors.push(String(l.error).slice(0, 100));
        a.lastError = l.timestamp;
      }
      if (l.status === "timeout") a.timeout++;
      if (typeof l.duration_ms === "number" && l.duration_ms > 0) {
        a.avgDuration =
          a.avgDuration > 0
            ? Math.round((a.avgDuration * (a.total - 1) + l.duration_ms) / a.total)
            : l.duration_ms;
      }

      stats.by_operation[l.operation] = (stats.by_operation[l.operation] || 0) + 1;

      const date = l.date || (typeof l.timestamp === "string" ? l.timestamp.slice(0, 10) : "");
      if (date === today) {
        stats.trends.today.total++;
        if (l.status === "success") stats.trends.today.success++;
        if (l.status === "failure") stats.trends.today.failure++;
        if (l.status === "timeout") stats.trends.today.timeout++;
      }
      if (date === yesterday) {
        stats.trends.yesterday.total++;
        if (l.status === "success") stats.trends.yesterday.success++;
        if (l.status === "failure") stats.trends.yesterday.failure++;
        if (l.status === "timeout") stats.trends.yesterday.timeout++;
      }
    }

    for (const [agentId, agentData] of Object.entries(stats.by_agent)) {
      const successRate =
        agentData.total > 0 ? Math.round((agentData.success / agentData.total) * 100) : 0;
      const errorRate =
        agentData.total > 0
          ? Math.round(((agentData.failure + agentData.timeout) / agentData.total) * 100)
          : 0;
      stats.agent_health[agentId] = {
        success_rate: successRate + "%",
        error_rate: errorRate + "%",
        avg_duration_ms: agentData.avgDuration,
        recent_errors: agentData.errors.slice(-5),
        status: successRate >= 95 ? "healthy" : successRate >= 80 ? "degraded" : "unhealthy",
      };
    }

    const tot = all.length;
    const successCount = stats.by_status.success || 0;
    const failCount = stats.by_status.failure || 0;
    const timeoutCount = stats.by_status.timeout || 0;
    stats.summary = {
      total_entries: tot,
      overall_success_rate: tot > 0 ? Math.round((successCount / tot) * 100) + "%" : "0%",
      total_failures: failCount,
      total_timeouts: timeoutCount,
      agents_tracked: Object.keys(stats.by_agent).length,
      today_vs_yesterday: {
        today_total: stats.trends.today.total,
        yesterday_total: stats.trends.yesterday.total,
        change:
          stats.trends.yesterday.total > 0
            ? Math.round(
                ((stats.trends.today.total - stats.trends.yesterday.total) /
                  stats.trends.yesterday.total) *
                  100,
              ) + "%"
            : "N/A",
      },
    };

    const stale = findStaleLocks();
    stats.stale = {
      count: stale.length,
      lock_ids: stale.slice(0, 10).map((e) => e.lock_id),
    };

    return stats;
  }

  // Phase AJ (#96): read-time re-filter. writeLockLog already drops
  // secret keys from details, but a day file written before that
  // filter existed (or by hand) can still hold one — a reader must
  // never trust the file. sanitizeEntry returns a copy with the same
  // filter applied, so the GET /api/locks route can run it over every
  // entry it returns, including stats.latest.
  function sanitizeEntry(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
    return { ...entry, details: cleanDetails(entry.details) };
  }

  return { ensureLockDir, writeLockLog, readLockLogs, getLockStats, findStaleLocks, sanitizeEntry };
}

module.exports = { createLockLog };
