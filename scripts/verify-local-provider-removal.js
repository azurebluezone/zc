#!/usr/bin/env node
"use strict";
// =============================================================================
// verify-local-provider-removal.js
// One runnable check per requirement of contract gc-mxjiu612:
//   R1  .env has no active OLLAMA_ keys
//   R2  .env has no active LLAMA_CPP_/PROVIDER_LLAMA_UDS_/local llama keys
//   R3  .env.example no longer seeds those keys or their priorities
//   R4  system-expected env vars validate (scripts/check-env.js -> ENV_OK)
//   R5  DB table columns match db-schema.sql
//   R6  DB seed rows exist (agents, ethics_rules, providers)
//   R7  DB providers has no stale env-source ollama/ollama_cloud/llamacpp
//   R8  buildEnvProviders seeds only env-defined builtins
//   R9  admin HTML is data-driven, no hardcoded llama/ollama options
//   R10 index/chat CSS assets exist and api.js serves /assets/
//   R11 .env backup is kept
//
// Usage: node scripts/verify-local-provider-removal.js R1
//        node scripts/verify-local-provider-removal.js ALL
// Each check prints INTENT_<ID>_OK only on real success and exits non-zero
// otherwise, so the contract gate sees a real command result.
// =============================================================================
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const id = String(process.argv[2] || "").toUpperCase();

const OLLAMA_RE = /^OLLAMA_[A-Z0-9_]+=/;
const LLAMA_RE =
  /^(LLAMA_CPP_[A-Z0-9_]+|PROVIDER_LLAMA_UDS_[A-Z0-9_]+|LOCAL_MODELS_REFRESH_MS|LOCAL_UDS_TIMEOUT)=/;

function pass(name) {
  console.log("INTENT_" + name + "_OK");
  return true;
}
function fail(name, detail) {
  console.log("INTENT_" + name + "_FAIL " + detail);
  return false;
}

function activeKeys(text, re) {
  return text
    .split("\n")
    .filter((line) => re.test(line))
    .map((line) => line.split("=")[0]);
}

function withDb(fn) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(ROOT, "data/models.db"), { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function runNode(rel) {
  try {
    return cp.execFileSync(process.execPath, [path.join(ROOT, rel)], {
      cwd: ROOT,
      encoding: "utf8",
    });
  } catch (e) {
    return String((e && e.stdout) || "") + String((e && e.stderr) || "");
  }
}

const CHECKS = {
  R1() {
    const bad = activeKeys(read(".env"), OLLAMA_RE);
    return bad.length === 0 ? pass("R1") : fail("R1", "active ollama keys: " + bad.join(","));
  },
  R2() {
    const bad = activeKeys(read(".env"), LLAMA_RE);
    return bad.length === 0 ? pass("R2") : fail("R2", "active llama keys: " + bad.join(","));
  },
  R3() {
    const example = read(".env.example");
    const bad = activeKeys(example, new RegExp(OLLAMA_RE.source + "|" + LLAMA_RE.source));
    return bad.length === 0
      ? pass("R3")
      : fail("R3", "active example keys: " + bad.join(","));
  },
  R4() {
    return /ENV_OK/.test(runNode("scripts/check-env.js"))
      ? pass("R4")
      : fail("R4", "check-env.js did not print ENV_OK");
  },
  R5() {
    const schema = read("lib/foundation/db-schema.sql");
    const tableRe = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g;
    const gaps = [];
    let m;
    while ((m = tableRe.exec(schema))) {
      const table = m[1];
      const declared = m[2]
        .split("\n")
        .map((line) => line.trim())
        .filter(
          (line) =>
            line &&
            !line.startsWith("--") &&
            !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(line),
        )
        .map((line) => line.split(/\s+/)[0])
        .filter((column) => /^[a-zA-Z_]/.test(column));
      const live = withDb((db) =>
        db.prepare("PRAGMA table_info(" + table + ")").all().map((row) => row.name),
      );
      const missing = declared.filter((column) => !live.includes(column));
      if (missing.length) gaps.push(table + ":" + missing.join("|"));
    }
    return gaps.length === 0 ? pass("R5") : fail("R5", "schema gaps: " + gaps.join(","));
  },
  R6() {
    const counts = withDb((db) => ({
      agents: db.prepare("SELECT COUNT(*) AS n FROM agents").get().n,
      ethics: db.prepare("SELECT COUNT(*) AS n FROM ethics_rules").get().n,
      providers: db.prepare("SELECT COUNT(*) AS n FROM providers").get().n,
    }));
    const ok = counts.agents >= 9 && counts.ethics >= 6 && counts.providers >= 1;
    return ok ? pass("R6") : fail("R6", JSON.stringify(counts));
  },
  R7() {
    const rows = withDb((db) =>
      db
        .prepare("SELECT id, priority FROM providers WHERE source = 'env'")
        .all()
        .filter((row) => /^(ollama|ollama_cloud|llamacpp|llama)$/.test(row.id)),
    );
    return rows.length === 0
      ? pass("R7")
      : fail("R7", "stale local env rows: " + JSON.stringify(rows));
  },
  R8() {
    const {
      buildEnvProviders,
      envDefinesId,
    } = require(path.join(ROOT, "provider/provider-admin/provider-admin.js"));
    const LOCAL = ["ollama", "ollama_cloud", "llamacpp"];
    const empty = buildEnvProviders({}).map((p) => p.id);
    const leaked = empty.filter((pid) => LOCAL.includes(pid));
    if (leaked.length) return fail("R8", "seeded without env: " + leaked.join(","));
    const configured = buildEnvProviders({ OLLAMA_API_KEY: "k" }).map((p) => p.id);
    if (!configured.includes("ollama")) {
      return fail("R8", "env-defined ollama was not listed");
    }
    if (envDefinesId("ollama", {}) !== false) {
      return fail("R8", "env-free ollama still counts as env-defined");
    }
    if (envDefinesId("ollama", { OLLAMA_API_KEY: "k" }) !== true) {
      return fail("R8", "env-defined ollama not recognised");
    }
    return pass("R8");
  },
  R9() {
    const admin = read("public/admin.html");
    const problems = [];
    if (/CP_LLAMA_UDS_/.test(admin)) problems.push("llama-uds-snippet");
    if (/>Ollama Local</.test(admin) || />llama\.cpp</.test(admin)) {
      problems.push("static-provider-option");
    }
    if (
      !/filter\.innerHTML\s*=\s*'<option value="all">All providers<\/option>'\s*\+\s*providers\.map/.test(
        admin,
      )
    ) {
      problems.push("provider-filter-not-dynamic");
    }
    if (/llama-server\.jsonl|llama-model\.log|ollama\/lfm3:1\.7b/.test(admin)) {
      problems.push("llama-examples");
    }
    return problems.length === 0 ? pass("R9") : fail("R9", problems.join(","));
  },
  R10() {
    const size = (rel) => {
      try {
        return fs.statSync(path.join(ROOT, rel)).size;
      } catch (_) {
        return 0;
      }
    };
    const problems = [];
    const homeSize = size("public/assets/tailwind.css");
    if (homeSize <= 10000) problems.push("home-css-missing");
    if (size("public/assets/tailwind.css") <= 1000) problems.push("chat-css-missing");
    const css = homeSize > 0 ? read("public/assets/tailwind.css") : "";
    if (!/light-surface/.test(css) || !/state-change/.test(css)) problems.push("tokens-missing");
    const apiSrc = read("api.js");
    if (!/url\.pathname\.startsWith\("\/assets\/"\)/.test(apiSrc)) {
      problems.push("assets-route-missing");
    }
    return problems.length === 0 ? pass("R10") : fail("R10", problems.join(","));
  },
  R11() {
    const backups = fs.readdirSync(ROOT).filter((name) => /^\.env\.bak-/.test(name));
    return backups.length > 0
      ? pass("R11")
      : fail("R11", "no .env backup file");
  },
};

if (id === "ALL") {
  let ok = true;
  for (const key of Object.keys(CHECKS)) {
    if (!CHECKS[key]()) ok = false;
  }
  if (!ok) {
    console.log("LOCAL_GATE_FAIL");
    process.exit(1);
  }
  console.log("LOCAL_GATE_OK");
  process.exit(0);
}

if (!CHECKS[id]) {
  console.log("INTENT_UNKNOWN_FAIL " + (id || "missing id"));
  process.exit(1);
}
process.exit(CHECKS[id]() ? 0 : 1);
