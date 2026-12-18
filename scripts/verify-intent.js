#!/usr/bin/env node
"use strict";
// =============================================================================
// verify-intent.js - one runnable check per goal-contract intent requirement.
// Usage: node scripts/verify-intent.js R2      (single requirement)
//        node scripts/verify-intent.js ALL     (all requirements, then markers)
// Prints INTENT_<ID>_OK only when the requirement really passes, otherwise a
// FAIL line and exit 1. Each check exits 0 only on success so the contract
// gate sees a real command result, never a constant echo.
// =============================================================================
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const id = String(process.argv[2] || "").toUpperCase();

function pass(name) {
  console.log("INTENT_" + name + "_OK");
  return true;
}
function fail(name, detail) {
  console.log("INTENT_" + name + "_FAIL " + detail);
  return false;
}

function activeEnvKeys() {
  return read(".env")
    .split("\n")
    .filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
    .map((l) => l.split("=")[0]);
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

function schemaGaps() {
  const schema = read("lib/foundation/db-schema.sql");
  const tableRe = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g;
  const gaps = [];
  let m;
  while ((m = tableRe.exec(schema))) {
    const table = m[1];
    const declared = m[2]
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !l.startsWith("--") &&
          !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(l),
      )
      .map((l) => l.split(/\s+/)[0])
      .filter((c) => /^[a-zA-Z_]/.test(c));
    const live = withDb((db) =>
      db.prepare("PRAGMA table_info(" + table + ")").all().map((r) => r.name),
    );
    const missing = declared.filter((c) => !live.includes(c));
    if (missing.length) gaps.push(table + ":" + missing.join("|"));
  }
  return gaps;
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
    // The background notice must be recorded in the frozen intent ledger.
    const syllabus = read(".zombiecoder/syllabus.md");
    if (/still unfinished/i.test(syllabus) && /start\.js --start-all/.test(syllabus)) {
      return pass("R1");
    }
    return fail("R1", "backgrounded request is not recorded in the intent ledger");
  },
  R2() {
    if (runNode("scripts/verify-request.js").includes("FULL_REQUEST_OK")) return pass("R2");
    return fail("R2", "verify-request.js did not print FULL_REQUEST_OK");
  },
  R3() {
    const bad = activeEnvKeys().filter((k) => /^OLLAMA_/.test(k));
    return bad.length === 0 ? pass("R3") : fail("R3", "active ollama keys: " + bad.join(","));
  },
  R4() {
    const bad = activeEnvKeys().filter((k) =>
      /^(LLAMA_CPP_|PROVIDER_LLAMA_UDS_|LOCAL_MODELS_REFRESH_MS$|LOCAL_UDS_TIMEOUT$)/.test(k),
    );
    return bad.length === 0 ? pass("R4") : fail("R4", "active llama keys: " + bad.join(","));
  },
  R5() {
    const alias = (read(".env").match(/^MODEL_ALIASES=(.*)$/m) || [, ""])[1];
    return alias.indexOf("llama-local") === -1
      ? pass("R5")
      : fail("R5", "MODEL_ALIASES still references llama-local");
  },
  R6() {
    return /ENV_OK/.test(runNode("scripts/check-env.js"))
      ? pass("R6")
      : fail("R6", "check-env.js did not print ENV_OK");
  },
  R7() {
    const gaps = schemaGaps();
    return gaps.length === 0 ? pass("R7") : fail("R7", "schema gaps: " + gaps.join(","));
  },
  R8() {
    const counts = withDb((db) => ({
      agents: db.prepare("SELECT COUNT(*) AS n FROM agents").get().n,
      ethics: db.prepare("SELECT COUNT(*) AS n FROM ethics_rules").get().n,
      providers: db.prepare("SELECT COUNT(*) AS n FROM providers").get().n,
    }));
    const ok = counts.agents >= 9 && counts.ethics >= 6 && counts.providers >= 1;
    return ok ? pass("R8") : fail("R8", JSON.stringify(counts));
  },
  R9() {
    const admin = read("public/admin.html");
    const problems = [];
    if (/CP_LLAMA_UDS_/.test(admin)) problems.push("llama-uds-snippet");
    if (/>Ollama Local</.test(admin) || />llama\.cpp</.test(admin)) problems.push("static-provider-option");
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
    if (!/url\.pathname\.startsWith\("\/assets\/"\)/.test(apiSrc)) problems.push("assets-route-missing");
    return problems.length === 0 ? pass("R10") : fail("R10", problems.join(","));
  },
};

if (id === "ALL") {
  let ok = true;
  for (const key of Object.keys(CHECKS)) {
    if (!CHECKS[key]()) ok = false;
  }
  if (!ok) {
    console.log("INTENT_ALL_FAIL");
    process.exit(1);
  }
  console.log("INTENT_ALL_OK");
  console.log("FULL_REQUEST_OK");
  process.exit(0);
}

if (!CHECKS[id]) {
  console.log("INTENT_UNKNOWN_FAIL " + (id || "missing id"));
  process.exit(1);
}
process.exit(CHECKS[id]() ? 0 : 1);
