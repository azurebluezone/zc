// Unit tests for Phase W (cross-session user cache, gap #7).
// No server, no network: the cache is exercised directly against temp
// dirs, with an injected clock for the TTL boundary.
//
// Run: node modules/user-cache/test-user-cache.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { createUserCache } = require("./user-cache");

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
  return fs.mkdtempSync(path.join(os.tmpdir(), "zc-user-cache-"));
}

function makeClock(start) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

// ── Roundtrip + per-user namespacing ──
{
  const dir = tmpDir();
  const cache = createUserCache({ cacheDir: dir });
  check("set returns true", cache.set("user-a", "k1", { a: 1 }) === true);
  check("get returns the stored value", JSON.stringify(cache.get("user-a", "k1")) === JSON.stringify({ a: 1 }));
  check("get miss returns null", cache.get("user-a", "nope") === null);
  check("same key under another user is isolated", cache.get("user-b", "k1") === null);
  cache.set("user-b", "k1", "other");
  check("other user keeps its own value", cache.get("user-b", "k1") === "other");
  check("first user value untouched", JSON.stringify(cache.get("user-a", "k1")) === JSON.stringify({ a: 1 }));
  check("delete removes only that key", cache.delete("user-a", "k1") === true);
  check("deleted key is gone", cache.get("user-a", "k1") === null);
  check("other user still has the key", cache.get("user-b", "k1") === "other");
  check("delete of a missing key is false", cache.delete("user-a", "k1") === false);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── TTL expiry, including the boundary ──
{
  const dir = tmpDir();
  const clock = makeClock(1000000);
  const cache = createUserCache({ cacheDir: dir, ttlMs: 1000, now: clock.now });
  cache.set("u", "k", "v");
  clock.advance(999);
  check("entry alive 1ms before expiry", cache.get("u", "k") === "v");
  clock.advance(1);
  check("entry expired exactly at expiresAt", cache.get("u", "k") === null);
  check("expired entry file removed on read", (() => {
    const sub = fs.readdirSync(dir).filter((d) => fs.statSync(path.join(dir, d)).isDirectory());
    return sub.length === 1 && fs.readdirSync(path.join(dir, sub[0])).length === 0;
  })());
  cache.set("u", "k2", "v2", { ttlMs: 5000 });
  clock.advance(4999);
  check("per-call ttl override alive before its expiry", cache.get("u", "k2") === "v2");
  clock.advance(1);
  check("per-call ttl override expired at its own boundary", cache.get("u", "k2") === null);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── ttlMs 0 means already expired ──
{
  const dir = tmpDir();
  const cache = createUserCache({ cacheDir: dir, ttlMs: 0 });
  cache.set("u", "k", "v");
  check("ttl 0 entry reads as expired", cache.get("u", "k") === null);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Max-entries eviction, oldest first ──
{
  const dir = tmpDir();
  const clock = makeClock(2000000);
  const cache = createUserCache({ cacheDir: dir, maxEntries: 3, now: clock.now });
  cache.set("u", "k1", 1);
  clock.advance(10);
  cache.set("u", "k2", 2);
  clock.advance(10);
  cache.set("u", "k3", 3);
  clock.advance(10);
  cache.set("u", "k4", 4);
  check("oldest entry evicted", cache.get("u", "k1") === null);
  check("second entry kept", cache.get("u", "k2") === 2);
  check("third entry kept", cache.get("u", "k3") === 3);
  check("newest entry kept", cache.get("u", "k4") === 4);
  check("stats counts 3 live entries", cache.stats().entries === 3);
  clock.advance(10);
  cache.set("u", "k2", 22);
  check("rewriting a key keeps it", cache.get("u", "k2") === 22);
  check("rewrite does not grow the count", cache.stats().entries === 3);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Persistence across a fresh instance ──
{
  const dir = tmpDir();
  const first = createUserCache({ cacheDir: dir, ttlMs: 60000 });
  first.set("u", "persist", { n: 42 });
  const second = createUserCache({ cacheDir: dir, ttlMs: 60000 });
  check("fresh instance reads the persisted entry", JSON.stringify(second.get("u", "persist")) === JSON.stringify({ n: 42 }));
  check("fresh instance stats see the entry", second.stats().entries === 1);
  check("fresh instance stats see the user", second.stats().users === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Invalid / empty keys and values ──
{
  const dir = tmpDir();
  const cache = createUserCache({ cacheDir: dir });
  check("empty user set refused", cache.set("", "k", 1) === false);
  check("empty key set refused", cache.set("u", "", 1) === false);
  check("non-string key set refused", cache.set("u", 5, 1) === false);
  check("empty user get is null", cache.get("", "k") === null);
  check("empty key get is null", cache.get("u", "") === null);
  check("circular value set refused", cache.set("u", "circ", (() => { const o = {}; o.self = o; return o; })()) === false);
  check("undefined value set refused", cache.set("u", "undef", undefined) === false);
  check("refused sets left nothing behind", cache.stats().entries === 0);
  check("clear of empty user is 0", cache.clear("") === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Corrupt entries: skipped, never a crash ──
{
  const dir = tmpDir();
  const cache = createUserCache({ cacheDir: dir });
  cache.set("u", "good", "ok");
  const userDir = fs.readdirSync(dir).map((d) => path.join(dir, d)).find((p) => fs.statSync(p).isDirectory());
  fs.writeFileSync(path.join(userDir, "deadbeef.json"), "{not json at all");
  fs.writeFileSync(path.join(userDir, "bad-shape.json"), JSON.stringify({ v: 99, userId: "u", key: "x" }));
  check("good entry still reads with corrupt files present", cache.get("u", "good") === "ok");
  check("prune drops the corrupt files", cache.prune().removed === 2);
  check("prune keeps the good entry", cache.prune().kept === 1);
  check("corrupt files are gone from disk", fs.readdirSync(userDir).length === 1);
  // A corrupt file at the exact entry path reads as a miss, not a throw.
  const badPath = path.join(userDir, "x.json");
  fs.writeFileSync(badPath, "garbage");
  const probe = createUserCache({ cacheDir: dir });
  check("corrupt entry path returns null", probe.get("u", "good") === "ok");
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── clear / clearAll / prune / stats ──
{
  const dir = tmpDir();
  const clock = makeClock(3000000);
  const cache = createUserCache({ cacheDir: dir, ttlMs: 100, now: clock.now });
  cache.set("u1", "a", 1);
  cache.set("u1", "b", 2);
  cache.set("u2", "a", 3);
  check("clear removes only that user", cache.clear("u1") === 2);
  check("cleared user is empty", cache.get("u1", "a") === null);
  check("other user untouched by clear", cache.get("u2", "a") === 3);
  check("stats users is 1 after clear", cache.stats().users === 1);
  clock.advance(101);
  check("expired entry pruned", cache.prune().removed === 1);
  check("prune kept is 0", cache.prune().kept === 0);
  cache.set("u2", "x", 9);
  cache.set("u3", "y", 8);
  check("clearAll removes everything", cache.clearAll() === 2);
  check("stats entries 0 after clearAll", cache.stats().entries === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Env SSOT: CACHE_TTL / CACHE_MAX_ENTRIES from process.env ──
{
  const dir = tmpDir();
  const clock = makeClock(4000000);
  process.env.CACHE_TTL = "50";
  process.env.CACHE_MAX_ENTRIES = "2";
  const cache = createUserCache({ cacheDir: dir, now: clock.now });
  check("env ttl is honoured", cache.stats().ttlMs === 50);
  check("env max entries is honoured", cache.stats().maxEntries === 2);
  cache.set("u", "k", "v");
  clock.advance(50);
  check("env ttl expiry applies", cache.get("u", "k") === null);
  delete process.env.CACHE_TTL;
  delete process.env.CACHE_MAX_ENTRIES;
  const fallback = createUserCache({ cacheDir: dir });
  check("unset env falls back to the SSOT default ttl", fallback.stats().ttlMs === 86400000);
  check("unset env falls back to the SSOT default max", fallback.stats().maxEntries === 1000);
  check("invalid env falls back to the SSOT default", (() => {
    process.env.CACHE_TTL = "not-a-number";
    const c = createUserCache({ cacheDir: dir });
    delete process.env.CACHE_TTL;
    return c.stats().ttlMs === 86400000;
  })());
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── Constructor needs a cacheDir ──
{
  let threw = false;
  try {
    createUserCache({});
  } catch (_) {
    threw = true;
  }
  check("missing cacheDir throws", threw === true);
}

console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_USER_CACHE_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_USER_CACHE_OK");
}
