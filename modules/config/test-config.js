// Phase T: runtime config store (gap #8) — unit tests, in-memory DB,
// no server, no provider. The store is one JSON object under the
// settings key "runtime_config"; only the allowlist can change.
//
// Run: node modules/config/test-config.js
"use strict";

const { DatabaseSync } = require("node:sqlite");
const {
  ConfigError,
  resolveSetting,
  getRuntimeConfig,
  getRuntimeValue,
  setRuntimeConfigValue,
  MUTABLE_RUNTIME_KEYS,
} = require("../config");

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

function throwsInvalid(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof ConfigError && e.code === "ZC_CONFIG_INVALID";
  }
}

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)");

// ── Defaults ──
// Phase AR (D-09) added the two retention bounds, so the allowlist is
// 8 keys now (6 context/search keys + 2 retention keys).
const defaults = getRuntimeConfig(db);
check("allowlist has 8 keys", Object.keys(MUTABLE_RUNTIME_KEYS).length === 8);
check("defaults has all 8 keys", Object.keys(defaults).length === 8);
check("default total budget is 6000", defaults.context_budget_total === 6000);
check("default SSOT budget is 2500", defaults.context_budget_ssot === 2500);
check("default syllabus budget is 2500", defaults.context_budget_syllabus === 2500);
check("default memory budget is 1000", defaults.context_budget_memory === 1000);
check("default memory entries is 10", defaults.agent_memory_max_entries === 10);
check("default search cap is 5", defaults.web_search_max_results === 5);
check("default log retention is 30 days", defaults.retention_log_days === 30);
check("default agent memory retention is 90 days", defaults.retention_agent_memory_days === 90);
check("getRuntimeValue returns a default", getRuntimeValue(db, "context_budget_ssot") === 2500);

// ── Set + read back ──
const set = setRuntimeConfigValue(db, "context_budget_total", 8000);
check("set returns the key and value", set.key === "context_budget_total" && set.value === 8000);
check("set returns the merged config", set.config.context_budget_total === 8000 && set.config.web_search_max_results === 5);
check("getRuntimeConfig reflects the set", getRuntimeConfig(db).context_budget_total === 8000);
check("getRuntimeValue reflects the set", getRuntimeValue(db, "context_budget_total") === 8000);
const row = db.prepare("SELECT value FROM settings WHERE key = 'runtime_config'").get();
check("runtime_config row is one JSON object", JSON.parse(row.value).context_budget_total === 8000);
check("no top-level row per key", db.prepare("SELECT value FROM settings WHERE key = 'context_budget_total'").get() === undefined);

// ── Validation (fail-closed) ──
check("unknown key rejected", throwsInvalid(() => setRuntimeConfigValue(db, "nope_key", 1)));
check("secret key rejected", throwsInvalid(() => setRuntimeConfigValue(db, "CUSTOM_PROVIDER_1_KEY", "x")));
check("PORT rejected", throwsInvalid(() => setRuntimeConfigValue(db, "PORT", 9999)));
check("runtime_config blob key rejected", throwsInvalid(() => setRuntimeConfigValue(db, "runtime_config", {})));
check("string value rejected", throwsInvalid(() => setRuntimeConfigValue(db, "context_budget_total", "8000")));
check("float value rejected", throwsInvalid(() => setRuntimeConfigValue(db, "context_budget_total", 8000.5)));
check("out-of-range low rejected", throwsInvalid(() => setRuntimeConfigValue(db, "context_budget_total", 10)));
check("out-of-range high rejected", throwsInvalid(() => setRuntimeConfigValue(db, "context_budget_total", 999999)));
check("getRuntimeValue unknown key throws", throwsInvalid(() => getRuntimeValue(db, "nope_key")));
check("a rejected set changes nothing", getRuntimeConfig(db).context_budget_total === 8000);

// ── Corrupt / wrong stored values fall back to defaults ──
db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('runtime_config', 'not-json{')").run();
check("corrupt blob falls back to defaults", getRuntimeConfig(db).context_budget_total === 6000);
db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('runtime_config', '{\"context_budget_total\": \"8000\"}')").run();
check("wrong-type stored value ignored", getRuntimeConfig(db).context_budget_total === 6000);
const bare = new DatabaseSync(":memory:");
check("missing table falls back to defaults", getRuntimeConfig(bare).context_budget_total === 6000);
check("set creates the table", setRuntimeConfigValue(bare, "web_search_max_results", 3).value === 3);

// ── resolveSetting still works (regression) ──
db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('TEST_PLAIN', 'hello')").run();
check("resolveSetting reads a settings row", resolveSetting("TEST_PLAIN", { db }).value === "hello");

console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_CONFIG_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_CONFIG_OK");
}
