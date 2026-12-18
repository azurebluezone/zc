// Phase W: cross-session user cache (P2 gap #7).
//
// The old code only declared CACHE_DIR / CACHE_TTL / CACHE_MAX_ENTRIES and
// created the directory at boot — no get/set functions and no consumers
// ever existed. This module is the first real implementation.
//
// One JSON file per entry under CACHE_DIR:
//   <cacheDir>/<sha256(userId)>/<sha256(userId + "\0" + key)>.json
// Each file holds { v, userId, key, value, expiresAt, updatedAt }.
// Files survive a gateway restart; a fresh instance reads the same dir.
// A corrupt file is skipped (and removed best-effort) — never a crash.
// Eviction is oldest-first by updatedAt once maxEntries is exceeded.
//
// TTL and max entries come from the env SSOT (lib/env.js DEFAULTS:
// CACHE_TTL, CACHE_MAX_ENTRIES); an explicit opts value wins, and an
// invalid one falls back to the default. A ttlMs of 0 means the entry
// is already expired — a deliberate per-call "do not cache" value.
// Values must be JSON-serializable; anything else is refused (set
// returns false) so a bad value can never poison the cache.
//
// The cache never decides what is true: it only remembers what a
// producer already computed. A miss, an expiry, or a corrupt entry
// always means "compute it again", never an error to the caller.
"use strict";

const crypto = require("node:crypto");
const fs = require("fs");
const path = require("path");
const { DEFAULTS } = require("../../lib/env");

const ENTRY_VERSION = 1;

function readPositiveInt(raw, fallback) {
  const n = Number(raw);
  if (Number.isFinite(n) && Number.isInteger(n) && n >= 0) return n;
  return fallback;
}

function readTtlMs(opts) {
  if (opts && opts.ttlMs !== undefined) {
    return readPositiveInt(opts.ttlMs, Number(DEFAULTS.CACHE_TTL));
  }
  return readPositiveInt(
    process.env.CACHE_TTL,
    Number(DEFAULTS.CACHE_TTL),
  );
}

function readMaxEntries(opts) {
  if (opts && opts.maxEntries !== undefined) {
    const n = readPositiveInt(opts.maxEntries, Number(DEFAULTS.CACHE_MAX_ENTRIES));
    return n === 0 ? Number(DEFAULTS.CACHE_MAX_ENTRIES) : n;
  }
  const n = readPositiveInt(
    process.env.CACHE_MAX_ENTRIES,
    Number(DEFAULTS.CACHE_MAX_ENTRIES),
  );
  return n === 0 ? Number(DEFAULTS.CACHE_MAX_ENTRIES) : n;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function validId(value) {
  return typeof value === "string" && value.length > 0;
}

function createUserCache(opts) {
  const o = opts || {};
  if (!validId(o.cacheDir)) {
    throw new Error("createUserCache needs a cacheDir");
  }
  const cacheDir = o.cacheDir;
  const ttlMs = readTtlMs(o);
  const maxEntries = readMaxEntries(o);
  const now = typeof o.now === "function" ? o.now : () => Date.now();

  function userDir(userId) {
    return path.join(cacheDir, sha256(userId));
  }

  function entryPath(userId, key) {
    return path.join(userDir(userId), sha256(userId + "\0" + key) + ".json");
  }

  function listEntryFiles() {
    const out = [];
    let users;
    try {
      users = fs.readdirSync(cacheDir, { withFileTypes: true });
    } catch (_) {
      return out;
    }
    for (const u of users) {
      if (!u.isDirectory()) continue;
      let files;
      try {
        files = fs.readdirSync(path.join(cacheDir, u.name), {
          withFileTypes: true,
        });
      } catch (_) {
        continue;
      }
      for (const f of files) {
        if (f.isFile() && f.name.endsWith(".json")) {
          out.push(path.join(cacheDir, u.name, f.name));
        }
      }
    }
    return out;
  }

  function readEntry(file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      if (parsed.v !== ENTRY_VERSION) return null;
      if (!validId(parsed.userId) || !validId(parsed.key)) return null;
      if (!Number.isFinite(parsed.expiresAt)) return null;
      if (!Number.isFinite(parsed.updatedAt)) return null;
      if (!("value" in parsed)) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function removeFile(file) {
    try {
      if (!fs.existsSync(file)) return false;
      fs.rmSync(file, { force: true });
      return true;
    } catch (_) {
      return false;
    }
  }

  function evictOldest() {
    const files = listEntryFiles();
    if (files.length <= maxEntries) return;
    const entries = [];
    for (const file of files) {
      const entry = readEntry(file);
      if (!entry) {
        removeFile(file);
        continue;
      }
      entries.push({ file, updatedAt: entry.updatedAt });
    }
    entries.sort(
      (a, b) =>
        a.updatedAt - b.updatedAt || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    );
    while (entries.length > maxEntries) {
      const victim = entries.shift();
      removeFile(victim.file);
    }
  }

  function get(userId, key) {
    if (!validId(userId) || !validId(key)) return null;
    const file = entryPath(userId, key);
    const entry = readEntry(file);
    if (!entry) {
      removeFile(file);
      return null;
    }
    if (entry.userId !== userId || entry.key !== key) {
      removeFile(file);
      return null;
    }
    if (now() >= entry.expiresAt) {
      removeFile(file);
      return null;
    }
    return entry.value;
  }

  function set(userId, key, value, setOpts) {
    if (!validId(userId) || !validId(key)) return false;
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch (_) {
      return false;
    }
    if (serialized === undefined) return false;
    const ttl =
      setOpts && setOpts.ttlMs !== undefined
        ? readPositiveInt(setOpts.ttlMs, ttlMs)
        : ttlMs;
    const stamp = now();
    const entry = {
      v: ENTRY_VERSION,
      userId,
      key,
      value: JSON.parse(serialized),
      expiresAt: stamp + ttl,
      updatedAt: stamp,
    };
    const dir = userDir(userId);
    const file = entryPath(userId, key);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + ".tmp-" + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(entry));
      fs.renameSync(tmp, file);
    } catch (_) {
      return false;
    }
    evictOldest();
    return true;
  }

  function del(userId, key) {
    if (!validId(userId) || !validId(key)) return false;
    return removeFile(entryPath(userId, key));
  }

  function clear(userId) {
    if (!validId(userId)) return 0;
    const dir = userDir(userId);
    let removed = 0;
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch (_) {
      return 0;
    }
    for (const name of files) {
      if (!name.endsWith(".json")) continue;
      if (removeFile(path.join(dir, name))) removed += 1;
    }
    return removed;
  }

  function clearAll() {
    let removed = 0;
    for (const file of listEntryFiles()) {
      if (removeFile(file)) removed += 1;
    }
    return removed;
  }

  // Remove expired and corrupt entries. Returns what was dropped.
  function prune() {
    let removed = 0;
    let kept = 0;
    for (const file of listEntryFiles()) {
      const entry = readEntry(file);
      if (!entry || now() >= entry.expiresAt) {
        if (removeFile(file)) removed += 1;
        continue;
      }
      kept += 1;
    }
    return { removed, kept };
  }

  function stats() {
    let entries = 0;
    let bytes = 0;
    const users = new Set();
    for (const file of listEntryFiles()) {
      const entry = readEntry(file);
      if (!entry) continue;
      if (now() >= entry.expiresAt) continue;
      entries += 1;
      users.add(entry.userId);
      try {
        bytes += fs.statSync(file).size;
      } catch (_) {
        // File vanished mid-scan; the count above already stands.
      }
    }
    return { entries, users: users.size, bytes, dir: cacheDir, ttlMs, maxEntries };
  }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch (_) {
    // Every operation below fails closed on its own; boot never dies here.
  }

  return { get, set, delete: del, clear, clearAll, prune, stats };
}

module.exports = { createUserCache };
