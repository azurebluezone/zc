#!/usr/bin/env node
"use strict";
// =============================================================================
// verify-auth-providers.js
// One runnable check per requirement of contract gc-mxjj7wcb:
//   R1  .env has every section-3 key with the block's non-secret values
//   R2  credential fields are set with strong non-default values
//   R3  admin API is fail-closed without credentials (401)
//   R4  admin email+password login returns an admin session
//   R5  admin provider list contains the configured env providers
//   R6  every configured provider gets a real probe result (reported, not hidden)
//   R7  a wrong password is rejected (401)
//
// Usage: node scripts/verify-auth-providers.js R1
//        node scripts/verify-auth-providers.js ALL
// Prints INTENT_<ID>_OK only on real success, then AUTH_PROVIDERS_OK for ALL.
// Secrets are read from .env and never printed.
// =============================================================================
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const BASE = "http://127.0.0.1:" + (process.env.PORT || "5050");
const id = String(process.argv[2] || "").toUpperCase();

const EXPECTED = {
  AGENT_FS_SCOPE: "session",
  MISSION_ALLOW_PRIVILEGED: "false",
  MAX_BODY_SIZE: "10485760",
  CHAT_TEMPERATURE_MAX: "2",
  CHAT_TOP_P_MAX: "1",
  CHAT_MAX_TOKENS_MAX: "8192",
  CONNECT_REQUIRE_API_KEY: "true",
  LOGIN_RATE_LIMIT_MAX: "10",
  LOGIN_RATE_WINDOW_MS: "900000",
  CONNECT_READ_MAX_BYTES: "1048576",
  CONNECT_WRITE_MAX_BYTES: "1048576",
  MAX_RATE_LIMIT: "60",
  RATE_LIMIT_COOLDOWN: "10000",
  SESSION_TTL: "86400000",
  EXEC_TIMEOUT: "60000",
  EXEC_MAX_BUFFER: "10485760",
};
const CREDENTIAL_KEYS = [
  "ADMIN_TOKEN",
  "ADMIN_API_KEY",
  "ADMIN_USER",
  "MCP_ADMIN_TOKEN",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
  "DEFAULT_USER_EMAIL",
  "DEFAULT_USER_PASSWORD",
];
const PROVIDERS = ["opencode", "groq", "gemini", "custom_1"];

function pass(name) {
  console.log("INTENT_" + name + "_OK");
  return true;
}
function fail(name, detail) {
  console.log("INTENT_" + name + "_FAIL " + detail);
  return false;
}

function envMap() {
  const map = new Map();
  for (const line of fs.readFileSync(path.join(ROOT, ".env"), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

async function request(pathname, opts) {
  const o = opts || {};
  return fetch(BASE + pathname, {
    method: o.method || "GET",
    headers: Object.assign(
      { "content-type": "application/json" },
      o.token ? { authorization: "Bearer " + o.token } : {},
    ),
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    signal: AbortSignal.timeout(o.timeoutMs || 30000),
  });
}

async function login(email, password) {
  const res = await request("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  const json = await res.json().catch(() => ({}));
  return {
    status: res.status,
    token: json.token || "",
    role: json.user && json.user.role,
    enabled: json.user && json.user.enabled,
  };
}

async function adminSession() {
  const env = envMap();
  const email = env.get("ADMIN_EMAIL");
  const password = env.get("ADMIN_PASSWORD");
  if (!email || !password) return null;
  const out = await login(email, password);
  return out.status === 200 && out.token ? out : null;
}

const CHECKS = {
  R1() {
    const env = envMap();
    const problems = [];
    for (const [key, expected] of Object.entries(EXPECTED)) {
      if (!env.has(key)) problems.push(key + " missing");
      else if (env.get(key) !== expected) problems.push(key + " != " + expected);
    }
    if (!env.has("ALLOWED_DIRS")) problems.push("ALLOWED_DIRS missing");
    for (const key of CREDENTIAL_KEYS) {
      if (!env.has(key)) problems.push(key + " missing");
    }
    return problems.length === 0 ? pass("R1") : fail("R1", problems.join("; "));
  },
  R2() {
    const env = envMap();
    const problems = [];
    for (const key of CREDENTIAL_KEYS) {
      if (!String(env.get(key) || "").trim()) problems.push(key + " empty");
    }
    const adminPass = String(env.get("ADMIN_PASSWORD") || "");
    const userPass = String(env.get("DEFAULT_USER_PASSWORD") || "");
    if (adminPass === "105585") problems.push("ADMIN_PASSWORD is the known default");
    if (userPass === "change-me-user") problems.push("DEFAULT_USER_PASSWORD is the known default");
    if (adminPass.length < 12) problems.push("ADMIN_PASSWORD too short");
    if (userPass.length < 12) problems.push("DEFAULT_USER_PASSWORD too short");
    return problems.length === 0 ? pass("R2") : fail("R2", problems.join("; "));
  },
  async R3() {
    const res = await request("/api/admin/providers");
    return res.status === 401
      ? pass("R3")
      : fail("R3", "expected 401, got " + res.status);
  },
  async R4() {
    const env = envMap();
    const out = await login(env.get("ADMIN_EMAIL"), env.get("ADMIN_PASSWORD"));
    if (out.status !== 200 || !out.token) {
      return fail("R4", "login status " + out.status);
    }
    if (out.role !== "admin") return fail("R4", "role=" + out.role);
    return pass("R4");
  },
  async R5() {
    const session = await adminSession();
    if (!session) return fail("R5", "no admin session");
    const res = await request("/api/admin/providers", { token: session.token });
    if (res.status !== 200) return fail("R5", "providers status " + res.status);
    const json = await res.json().catch(() => ({}));
    const rows = json.providers || json || [];
    const ids = rows.map((row) => row.id);
    const missing = PROVIDERS.filter((pid) => !ids.includes(pid));
    return missing.length === 0 ? pass("R5") : fail("R5", "missing: " + missing.join(","));
  },
  async R6() {
    const session = await adminSession();
    if (!session) return fail("R6", "no admin session");
    const results = [];
    let unprobed = 0;
    for (const pid of PROVIDERS) {
      let line = "";
      try {
        const res = await request("/api/admin/providers", {
          method: "POST",
          token: session.token,
          body: { action: "test", id: pid },
          timeoutMs: 45000,
        });
        const json = await res.json().catch(() => ({}));
        if (typeof json.ok !== "boolean") unprobed++;
        line =
          "PROVIDER " + pid +
          " http=" + res.status +
          " ok=" + json.ok +
          " count=" + (json.count === undefined ? "-" : json.count) +
          " error=" + String(json.error || "-").slice(0, 140);
      } catch (e) {
        unprobed++;
        line = "PROVIDER " + pid + " probe-error=" + String(e && e.message).slice(0, 140);
      }
      results.push(line);
    }
    // The report is printed for ALL and for R6 itself, so a failing upstream
    // is visible instead of being hidden behind a green gate.
    for (const line of results) console.log(line);
    return unprobed === 0 ? pass("R6") : fail("R6", unprobed + " probe(s) produced no result");
  },
  async R7() {
    const env = envMap();
    const out = await login(env.get("ADMIN_EMAIL"), "definitely-wrong-" + Date.now());
    return out.status === 401
      ? pass("R7")
      : fail("R7", "expected 401, got " + out.status);
  },
};

async function main() {
  if (id === "ALL") {
    let ok = true;
    for (const key of Object.keys(CHECKS)) {
      if (!(await CHECKS[key]())) ok = false;
    }
    if (!ok) {
      console.log("AUTH_PROVIDERS_FAIL");
      process.exit(1);
    }
    console.log("AUTH_PROVIDERS_OK");
    process.exit(0);
  }
  if (!CHECKS[id]) {
    console.log("INTENT_UNKNOWN_FAIL " + (id || "missing id"));
    process.exit(1);
  }
  process.exit((await CHECKS[id]()) ? 0 : 1);
}

main().catch((e) => {
  console.log("INTENT_ERROR_FAIL " + String(e && e.message));
  process.exit(1);
});
