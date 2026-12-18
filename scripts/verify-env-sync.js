#!/usr/bin/env node
"use strict";

/**
 * verify-env-sync.js - prove .env / .env.example agree with the code.
 *
 * Five checks, one line each:
 *   DEFAULTS_KEYS_BOTH    every lib/env.js DEFAULTS key exists in both files
 *   DEFAULT_VALUES_MATCH  each DEFAULTS value matches the code default
 *                         (ALLOWED_DIFF holds the deliberate exceptions)
 *   MISSING_PROJECT_KEYS  every project key read by runtime code is documented
 *                         in .env.example (OS/system keys are allowlisted)
 *   INERT_KEYS_MARKED     every documented key the runtime never reads carries
 *                         an "# INERT:" or "# PRESENCE_ONLY:" marker, and no
 *                         marked key is actually read literally
 *   NO_PLACEHOLDER_IN_ENV .env holds no "<YOUR_...>" template value
 *
 * Exit 0 + "ENV_SYNC_OK" only when all five pass. Values are never printed.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const EXAMPLE = path.join(ROOT, ".env.example");
const ENV_FILE = path.join(ROOT, ".env");
const { DEFAULTS } = require(path.join(ROOT, "lib", "env.js"));

// Defaults the operator is expected to change: empty in .env.example, filled
// in .env. Everything else must equal the code default byte for byte.
const ALLOWED_DIFF = new Set([
  "APP_URL",
  "MAIN_HOST",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
  "DEFAULT_USER_EMAIL",
  "DEFAULT_USER_PASSWORD",
]);

/**
 * Keys read by prefix/suffix construction, so their full name never appears
 * in the source. provider-admin BUILTIN_ENV_SUFFIXES and provider/custom.js
 * read() build these at runtime.
 */
const DYNAMIC_PATTERNS = [
  /^(OPENCODE|GROQ|GEMINI|OLLAMA|OLLAMA_CLOUD|LLAMA_CPP)_(API_KEY|BASE|URL|MODELS|MODEL|PRIORITY|TYPE|DIALECT|ENABLED)$/,
  /^CUSTOM_PROVIDER_\d+_(ENABLED|NAME|URL|KEY|SOCKET|MODELS|PRIORITY|TYPE|TIMEOUT_MS|STREAM_TIMEOUT_MS|MAX_PROMPT_CHARS|MAX_TOOLS|CONTEXT_WINDOW|MEDIA)$/,
  /^UDS(_PATH)?_\d+$/,
  /^(UDS|UDS_PATH|UDS_PATHS)$/,
];

// OS / process keys the runtime reads. They are supplied by the platform and
// never belong in a project env file.
const SYSTEM_ALLOW = new Set([
  "DISPLAY",
  "USER",
  "USERNAME",
  "PROGRAMFILES",
  "INVOCATION_ID",
  "SYSTEMD_EXEC_PID",
  "NODE_ENV",
  "TZ",
  "PATH",
  "HOME",
  "LANG",
  "TMPDIR",
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "all_proxy",
]);

/**
 * Keys documented in .env.example whose VALUE the runtime ignores. Presence
 * still matters for provider seeding (provider-admin BUILTIN_ENV_SUFFIXES),
 * so they are marked PRESENCE_ONLY rather than dropped.
 */
const PRESENCE_ONLY = new Set([
  "OPENCODE_PRIORITY",
  "GROQ_PRIORITY",
  "GEMINI_PRIORITY",
]);

// Runtime sources only: tests, scripts and build tooling are not runtime.
const RUNTIME_ROOTS = [
  "api.js",
  "start.js",
  "lib",
  "modules",
  "provider",
  "transport",
  "external-mcp",
  "external-tools",
  "universal-adapter",
  "normalizer",
  "agent",
];

const failures = [];
function fail(label, detail) {
  failures.push(label + ": " + detail);
}

function parseEnvFile(file) {
  const out = new Map();
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const match = line.match(/^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) return;
    const commented = /^\s*#/.test(line);
    const existing = out.get(match[1]);
    // A live line always wins over a commented one.
    if (existing && existing.commented && !commented) return;
    out.set(match[1], {
      value: match[2].trim(),
      commented,
      line: index,
      raw: line,
    });
  });
  return { keys: out, lines };
}

function collectRuntimeSources(dir, files) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      collectRuntimeSources(full, files);
    } else if (/\.(js|mjs|cjs)$/.test(entry.name)) {
      files.push(full);
    }
  }
}

function runtimeFiles() {
  const files = [];
  for (const rel of RUNTIME_ROOTS) {
    const full = path.join(ROOT, rel);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch (_) {
      continue;
    }
    if (stat.isDirectory()) collectRuntimeSources(full, files);
    else files.push(full);
  }
  return files;
}

/**
 * Strip line comments only. Block comments stay: a key mentioned in prose
 * must keep counting as "referenced", so the INERT marker is only applied to
 * keys with no live-code reference at all (conservative in one direction).
 */
function stripComments(text) {
  return text.replace(/(^|[ \t])\/\/[^\n]*/gm, "$1");
}

/** Every literal `process.env.NAME` read in runtime code, as whole words. */
function literalEnvReads(corpus) {
  const patterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g,
  ];
  const names = new Set();
  for (const text of corpus) {
    for (const re of patterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(text)) !== null) names.add(match[1]);
    }
  }
  return names;
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A key counts as read when the runtime names it in live code, when lib/env.js
 * carries it as a DEFAULTS entry (loadEnv merges file + process values and
 * validates them), or when it is built from a provider prefix/suffix.
 */
function buildReadSet(corpus, literalReads) {
  const read = new Set(literalReads);
  for (const key of Object.keys(DEFAULTS)) read.add(key);

  for (const [key] of exampleKeyList()) {
    if (read.has(key)) continue;
    if (DYNAMIC_PATTERNS.some((re) => re.test(key))) {
      read.add(key);
      continue;
    }
    const re = new RegExp("(^|[^A-Za-z0-9_])" + escapeRe(key) + "([^A-Za-z0-9_]|$)");
    if (corpus.some((text) => re.test(text))) read.add(key);
  }
  return read;
}

function exampleKeyList() {
  const text = fs.readFileSync(EXAMPLE, "utf8");
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) out.push([match[1]]);
  }
  return out;
}

function markerAbove(entry, lines) {
  for (let i = entry.line - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (!line.startsWith("#")) return "";
    if (line.startsWith("# INERT:")) return "INERT";
    if (line.startsWith("# PRESENCE_ONLY:")) return "PRESENCE_ONLY";
    return "";
  }
  return "";
}

function main() {
  if (!fs.existsSync(EXAMPLE)) {
    console.error("FAIL .env.example missing");
    process.exit(1);
  }
  if (!fs.existsSync(ENV_FILE)) {
    console.error("FAIL .env missing");
    process.exit(1);
  }

  const example = parseEnvFile(EXAMPLE);
  const actual = parseEnvFile(ENV_FILE);
  const files = runtimeFiles();
  const corpus = files.map((file) => stripComments(fs.readFileSync(file, "utf8")));
  const literalReads = literalEnvReads(corpus);
  const readSet = buildReadSet(corpus, literalReads);

  // ── R1: DEFAULTS_KEYS_BOTH ────────────────────────────────────────────
  const defaultsKeys = Object.keys(DEFAULTS);
  const missingExample = defaultsKeys.filter((k) => !example.keys.has(k));
  const missingActual = defaultsKeys.filter((k) => !actual.keys.has(k));
  if (missingExample.length || missingActual.length) {
    fail(
      "DEFAULTS_KEYS_BOTH",
      "example missing [" +
        missingExample.join(", ") +
        "] env missing [" +
        missingActual.join(", ") +
        "]",
    );
  } else {
    console.log("DEFAULTS_KEYS_BOTH ok (" + defaultsKeys.length + " keys)");
  }

  // ── R2: DEFAULT_VALUES_MATCH ──────────────────────────────────────────
  const mismatched = [];
  for (const key of defaultsKeys) {
    if (ALLOWED_DIFF.has(key)) continue;
    const want = String(DEFAULTS[key]);
    for (const [label, file] of [
      ["env.example", example],
      ["env", actual],
    ]) {
      const entry = file.keys.get(key);
      if (!entry || entry.commented) continue;
      if (entry.value !== want) {
        mismatched.push(key + " in " + label + " != code default");
      }
    }
  }
  if (mismatched.length) fail("DEFAULT_VALUES_MATCH", mismatched.join("; "));
  else console.log("DEFAULT_VALUES_MATCH ok");

  // ── R3: MISSING_PROJECT_KEYS ──────────────────────────────────────────
  const documented = new Set(example.keys.keys());
  const missing = [...literalReads]
    .filter((k) => !SYSTEM_ALLOW.has(k))
    .filter((k) => !documented.has(k))
    .sort();
  if (missing.length) {
    fail("MISSING_PROJECT_KEYS", "MISSING_PROJECT_KEYS=" + missing.length + " " + missing.join(", "));
  } else {
    console.log("MISSING_PROJECT_KEYS=0");
  }

  // ── R4: INERT_KEYS_MARKED ─────────────────────────────────────────────
  const definitelyRead = (key) =>
    literalReads.has(key) ||
    Object.prototype.hasOwnProperty.call(DEFAULTS, key) ||
    DYNAMIC_PATTERNS.some((re) => re.test(key));

  const problems = [];
  for (const [key, entry] of example.keys) {
    const marker = markerAbove(entry, example.lines);
    const marked = marker === "INERT" || marker === "PRESENCE_ONLY";
    if (PRESENCE_ONLY.has(key)) {
      if (marker !== "PRESENCE_ONLY") problems.push(key + " lacks # PRESENCE_ONLY: marker");
      continue;
    }
    if (marked) {
      if (definitelyRead(key)) problems.push(key + " marked " + marker + " but the runtime reads it");
      continue;
    }
    if (!readSet.has(key) && !SYSTEM_ALLOW.has(key)) {
      problems.push(key + " unread by runtime but no marker");
    }
  }
  if (problems.length) fail("INERT_KEYS_MARKED", problems.join("; "));
  else console.log("INERT_KEYS_MARKED ok");

  // ── R5: NO_PLACEHOLDER_IN_ENV ────────────────────────────────────────
  const placeholders = [...actual.keys]
    .filter(([, entry]) => /^<YOUR_[A-Z0-9_]+>$/.test(entry.value))
    .map(([key]) => key);
  if (placeholders.length) {
    fail("NO_PLACEHOLDER_IN_ENV", placeholders.join(", "));
  } else {
    console.log("NO_PLACEHOLDER_IN_ENV ok");
  }

  if (failures.length) {
    for (const line of failures) console.error("FAIL " + line);
    process.exit(1);
  }
  // Documented contract marker: printed only when all five checks passed.
  console.log("ENV_SYNC_OK");
}

main();
