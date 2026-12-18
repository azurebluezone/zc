#!/usr/bin/env node
"use strict";
// =============================================================================
// verify-request.js - one deterministic check for the current request:
//   1. llama/llama.cpp/ollama env keys removed, backup kept
//   2. env contract validates (scripts/check-env.js -> ENV_OK)
//   3. DB schema columns present and seed rows sane
//   4. admin UI no longer hardcodes llama/ollama provider examples
//   5. public/assets CSS exists and api.js serves /assets/
// Prints FULL_REQUEST_OK only when every check passes.
// Run: node scripts/verify-request.js
// =============================================================================
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
let ok = true;
function mark(pass, name) {
  console.log((pass ? "OK " : "FAIL ") + name);
  if (!pass) ok = false;
}

// ── 1. env removal ──────────────────────────────────────────────────────
const envText = read(".env");
const lines = envText.split("\n");
const active = (re) =>
  lines.filter((l) => re.test(l)).map((l) => l.split("=")[0]);
const ollama = active(/^OLLAMA_[A-Z0-9_]+=/);
const llama = active(
  /^(LLAMA_CPP_[A-Z0-9_]+|PROVIDER_LLAMA_UDS_[A-Z0-9_]+|LOCAL_MODELS_REFRESH_MS|LOCAL_UDS_TIMEOUT)=/,
);
const alias = (envText.match(/^MODEL_ALIASES=(.*)$/m) || [, ""])[1].trim();
const backups = fs.readdirSync(ROOT).filter((f) => /^\.env\.bak-/.test(f));

mark(
  ollama.length === 0,
  "ollama-env-removed" + (ollama.length ? "(" + ollama.join(",") + ")" : ""),
);
mark(
  llama.length === 0,
  "llamacpp-env-removed" + (llama.length ? "(" + llama.join(",") + ")" : ""),
);
mark(alias.indexOf("llama-local") === -1, "llama-alias-removed");
mark(backups.length > 0, "env-backup-present(" + backups.length + ")");

// ── 2. expected env contract ────────────────────────────────────────────
let envOut = "";
try {
  envOut = cp.execFileSync(
    process.execPath,
    [path.join(ROOT, "scripts/check-env.js")],
    { cwd: ROOT, encoding: "utf8" },
  );
} catch (e) {
  envOut = String((e && e.stdout) || "") + String((e && e.stderr) || "");
}
mark(/ENV_OK/.test(envOut), "env-contract-validated");

// ── 3. DB schema columns + seed rows ────────────────────────────────────
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(path.join(ROOT, "data/models.db"), {
  readOnly: true,
});
const schema = read("lib/foundation/db-schema.sql");
const tableRe = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g;
let match;
const gaps = [];
while ((match = tableRe.exec(schema))) {
  const table = match[1];
  const declared = match[2]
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
  const live = db
    .prepare("PRAGMA table_info(" + table + ")")
    .all()
    .map((r) => r.name);
  const missing = declared.filter((c) => !live.includes(c));
  if (missing.length) gaps.push(table + ":" + missing.join("|"));
}
mark(gaps.length === 0, "db-columns-ok" + (gaps.length ? "(" + gaps.join(",") + ")" : ""));
const count = (t) => db.prepare("SELECT COUNT(*) AS n FROM " + t).get().n;
const agents = count("agents");
const ethics = count("ethics_rules");
const providers = count("providers");
mark(
  agents >= 9 && ethics >= 6 && providers >= 1,
  "db-seed-ok(agents=" + agents + ",ethics=" + ethics + ",providers=" + providers + ")",
);

// ── 4. admin UI data-driven ─────────────────────────────────────────────
const admin = read("public/admin.html");
mark(!/CP_LLAMA_UDS_/.test(admin), "admin-llama-snippet-removed");
mark(
  !/>Ollama Local</.test(admin) && !/>llama\.cpp</.test(admin),
  "admin-static-provider-options-removed",
);
mark(
  /filter\.innerHTML\s*=\s*'<option value="all">All providers<\/option>'\s*\+\s*providers\.map/.test(
    admin,
  ),
  "admin-provider-filter-dynamic",
);
mark(
  !/llama-server\.jsonl|llama-model\.log|ollama\/lfm3:1\.7b/.test(admin),
  "admin-examples-generic",
);

// ── 5. CSS assets built and served ──────────────────────────────────────
const size = (rel) => {
  try {
    return fs.statSync(path.join(ROOT, rel)).size;
  } catch (_) {
    return 0;
  }
};
const homeCss = size("public/assets/tailwind.css");
const chatCss = size("public/assets/tailwind.css");
mark(homeCss > 10000, "home-css-built(" + homeCss + ")");
mark(chatCss > 1000, "chat-css-built(" + chatCss + ")");
const apiSrc = read("api.js");
mark(
  /url\.pathname\.startsWith\("\/assets\/"\)/.test(apiSrc) &&
    /path\.join\(APP_ROOT, "public", "assets", name\)/.test(apiSrc),
  "assets-route-present",
);
const css = fs.readFileSync(path.join(ROOT, "public/assets/tailwind.css"), "utf8");
mark(/light-surface/.test(css) && /state-change/.test(css), "css-tokens-present");

console.log(ok ? "FULL_REQUEST_OK" : "FULL_REQUEST_FAILED");
process.exit(ok ? 0 : 1);
