// Phase X: auto-setup (P2 gap #10).
//
// The old gateway created `.missionbarisal/` at load time with five JSON
// files (version / MCP config / vscode / jetbrains / editor config). This
// module is the fresh implementation for the thin gateway, in the repo's
// `createX` factory style (modules/user-cache, modules/context-pack).
//
// Shape: `createAutoSetup({ projectDir, identity, appUrl, port, udsPath,
// tools })` returns the five named functions from the gap row —
// `autoSetupConfig()` / `ensureDir()` / `readJSONSafe()` /
// `writeJSONSafe()` / `printSetupReport()` — plus `setupDir`. The three
// path/JSON helpers are also exported at module level with the old
// signatures; the other two only make sense with a bound project dir, so
// they exist on the factory result only.
//
// What the old code did, and what changed (reasons in document/phase/
// PHASE-X-AUTO-SETUP.md):
//   - WHEN: boot-time, right after the "paths" boot step. The old code ran
//     at module load; the thin gateway runs it as a boot step so a failure
//     is reported and boot continues, never crashes.
//   - WHERE: under the env-aware project root (resolveRuntimePaths
//     APP_ROOT), never the checkout unconditionally — a test gateway with
//     APP_ROOT pointed at a temp dir must write its config there, not
//     into the live repo.
//   - IDEMPOTENCE: the old code rewrote every file on every boot with a
//     fresh `lastUpdated`, so the bytes changed each run. Generated content
//     here is a pure function of (identity, origin, socket, tools) — no
//     timestamps anywhere — and a file whose content is already identical
//     is never rewritten. A second boot leaves every byte and mtime alone.
//   - SAFETY: an existing file is read-merged, never clobbered — the
//     user's own keys win, missing defaults are added. One exception:
//     deployment facts the gateway owns (origin, socket path, product
//     identity, tool list) refresh on every run, or the file would lie
//     about the deployment after a port change. A corrupt existing
//     file is reported and left untouched (the old code overwrote it with
//     merged defaults, destroying the user's data). A setup dir that
//     resolves outside the project dir (symlink escape) refuses everything.
//   - CONTENTS: version comes from identity.json (never hardcoded);
//     ports/URLs come from env only; no secrets and no real model names
//     ever land in a generated file (alias only — the auth block names the
//     scheme and the env-var name, never a value).
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DEFAULTS, assertPathInside } = require("../../lib/env");

const SETUP_DIR_NAME = ".missionbarisal";
const CONFIG_FILES = [
  "version.json",
  "mcp-config.json",
  "vscode.json",
  "jetbrains.json",
  "editor-config.json",
];

// Tool names the thin gateway's MCP path can actually execute today:
// get_working_dir (executeWsMcpTool) plus the two builtin tools. The old
// list of 15 named tools the old gateway's full MCP server offered; most
// of them have no MCP surface in the thin gateway yet (read_ssot /
// get_memory / agent_mission / agent_single / grep / glob do not exist as
// tools here, and read_file / write_file / list_directory / terminal /
// delete_file / rename_file / set_working_dir are /api/connect actions or
// dispatcher names, not MCP tools served by this gateway). Listing them
// would claim a surface that does not exist. When a real MCP catalog
// lands, the caller passes it in `opts.tools` — this list is never edited
// by hand to add a name the gateway cannot run.
const DEFAULT_TOOLS = Object.freeze([
  "get_working_dir",
  "get_time",
  "calculate",
]);

const MIN_ENGINE_VERSION = "18.0.0";
const MCP_TIMEOUT_MS = 300000;

function clean(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function readPort(raw) {
  const n = Number(raw);
  if (Number.isFinite(n) && Number.isInteger(n) && n > 0 && n <= 65535) {
    return n;
  }
  return Number(DEFAULTS.PORT);
}

function readPublicOrigin(appUrl, port) {
  const raw = clean(appUrl);
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return raw.replace(/\/+$/, "");
      }
    } catch (_) {
      // Invalid APP_URL: fall through to the localhost fallback below.
    }
  }
  return "http://localhost:" + port;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

// Deep merge: `existing` wins on every conflict (a user's edit is never
// overwritten); keys missing from `existing` are filled from `defaults`.
// Plain objects recurse; arrays and scalars are taken whole from
// `existing`. The result is deterministic for the same inputs, so a
// second run merges to the same bytes.
//
// One exception: OWNED_PATHS below. Those leaves are deployment facts the
// gateway owns (origin, socket path, product identity, tool list) — a
// stale value there would lie about the deployment, so the default
// refreshes them on every run. Everything else (agentMode, autoConnect,
// timeout, and any key the user added) stays with the user.
function mergeExisting(existing, defaults) {
  if (!isPlainObject(existing) || !isPlainObject(defaults)) return existing;
  const out = {};
  for (const key of Object.keys(existing)) out[key] = existing[key];
  for (const key of Object.keys(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = defaults[key];
    } else if (isPlainObject(out[key]) && isPlainObject(defaults[key])) {
      out[key] = mergeExisting(out[key], defaults[key]);
    }
  }
  return out;
}

function readPath(obj, keys) {
  let cur = obj;
  for (const key of keys) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

function writePath(obj, keys, value) {
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!isPlainObject(cur[keys[i]])) return false;
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
  return true;
}

// Leaves the gateway owns and refreshes on every run (see mergeExisting).
// Each entry is a key path; a key may itself contain dots
// ("mission-barisal.serverUrl" is one key, not two levels).
const OWNED_PATHS = Object.freeze({
  "version.json": [
    ["version"],
    ["name"],
    ["description"],
    ["author"],
  ],
  "mcp-config.json": [
    ["name"],
    ["transport", "socket"],
    ["endpoints", "http"],
    ["endpoints", "uds"],
    ["endpoints", "ws"],
    ["tools"],
  ],
  "vscode.json": [
    ["settings", "mission-barisal.serverUrl"],
    ["settings", "mission-barisal.udsPath"],
  ],
  "jetbrains.json": [
    ["settings", "mission-barisal.serverUrl"],
    ["settings", "mission-barisal.udsPath"],
  ],
  "editor-config.json": [
    ["global", "serverUrl"],
    ["global", "udsPath"],
  ],
});

function serialize(data) {
  return JSON.stringify(data, null, 2) + "\n";
}

// ─── Module-level helpers (old signatures) ─────────────────────────

function ensureDir(dirPath) {
  try {
    if (fs.existsSync(dirPath)) {
      if (!fs.statSync(dirPath).isDirectory()) {
        return {
          created: false,
          path: dirPath,
          error: "path exists and is not a directory",
        };
      }
      return { created: false, path: dirPath };
    }
    fs.mkdirSync(dirPath, { recursive: true });
    return { created: true, path: dirPath };
  } catch (err) {
    return {
      created: false,
      path: dirPath,
      error: err && err.message ? err.message : String(err),
    };
  }
}

function readJSONSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (_) {
    // Corrupt or unreadable: the caller gets the fallback, never a throw.
  }
  return fallback;
}

function writeJSONSafe(filePath, data) {
  let serialized;
  try {
    serialized = serialize(data);
  } catch (err) {
    return false;
  }
  try {
    ensureDir(path.dirname(filePath));
    try {
      if (fs.readFileSync(filePath, "utf8") === serialized) return true;
    } catch (_) {
      // Missing or unreadable: fall through and write.
    }
    const tmp = filePath + ".tmp-" + process.pid + "-" + Date.now();
    try {
      fs.writeFileSync(tmp, serialized, "utf8");
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (_) {
        // Best effort only; the rename either happened or it did not.
      }
      throw err;
    }
    return true;
  } catch (_) {
    return false;
  }
}

// ─── Factory ───────────────────────────────────────────────────────

function createAutoSetup(opts) {
  const o = opts || {};
  if (typeof o.projectDir !== "string" || !o.projectDir.trim()) {
    throw new Error("createAutoSetup needs a projectDir");
  }
  const projectDir = path.resolve(o.projectDir);
  const setupDir = path.join(projectDir, SETUP_DIR_NAME);
  const identity = isPlainObject(o.identity) ? o.identity : null;
  const port = readPort(
    o.port !== undefined ? o.port : process.env.PORT || DEFAULTS.PORT,
  );
  const publicOrigin = readPublicOrigin(o.appUrl, port);
  const wsOrigin = publicOrigin
    .replace(/^http:/, "ws:")
    .replace(/^https:/, "wss:");
  const udsPath =
    clean(o.udsPath) || path.join(projectDir, DEFAULTS.UDS);
  const tools = Array.isArray(o.tools) && o.tools.length > 0
    ? o.tools.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim())
    : DEFAULT_TOOLS.slice();

  const product = (identity && clean(identity.product)) || "ZombieCoder";
  const version = (identity && clean(identity.version)) || "";
  const tagline = (identity && clean(identity.tagline)) || "";
  const organization =
    (identity && identity.branding && clean(identity.branding.organization)) ||
    "ZombieCoder";

  function defaults() {
    return {
      "version.json": {
        version,
        name: product,
        description: tagline,
        author: organization,
        compatibleEditors: ["vscode", "jetbrains", "cursor"],
        minEngineVersion: MIN_ENGINE_VERSION,
      },
      "mcp-config.json": {
        name: product,
        transport: { type: "uds", socket: udsPath },
        endpoints: {
          http: publicOrigin,
          uds: udsPath,
          ws: wsOrigin,
        },
        auth: {
          type: "bearer",
          header: "Authorization",
          keyEnv: "ADMIN_API_KEY",
        },
        tools: tools.slice(),
        timeout: MCP_TIMEOUT_MS,
      },
      "vscode.json": {
        editor: "vscode",
        settings: {
          "mission-barisal.serverUrl": publicOrigin,
          "mission-barisal.udsPath": udsPath,
          "mission-barisal.agentMode": "mission",
        },
      },
      "jetbrains.json": {
        editor: "jetbrains",
        settings: {
          "mission-barisal.serverUrl": publicOrigin,
          "mission-barisal.udsPath": udsPath,
          "mission-barisal.agentMode": "mission",
        },
      },
      "editor-config.json": {
        version: "1.0",
        global: {
          serverUrl: publicOrigin,
          udsPath,
          agentMode: "mission",
          autoConnect: true,
        },
        editors: {
          vscode: { transport: ["http", "uds", "ws"] },
          jetbrains: { transport: ["http", "uds"] },
          cursor: { transport: ["http", "ws"] },
        },
      },
    };
  }

  // Refuse to write when the setup dir resolves outside the project dir
  // (a symlinked .missionbarisal pointing elsewhere). Returns an error
  // string, or "" when the dir is safe. The dir is created first so its
  // realpath can be checked; a refusal leaves the (empty) dir behind.
  function checkSetupDir() {
    const made = ensureDir(setupDir);
    if (made.error) return "cannot create setup dir: " + made.error;
    let realProject;
    let realSetup;
    try {
      realProject = fs.realpathSync(projectDir);
      realSetup = fs.realpathSync(setupDir);
    } catch (err) {
      return "cannot resolve setup dir: " +
        (err && err.message ? err.message : String(err));
    }
    try {
      assertPathInside(realProject, realSetup);
    } catch (_) {
      return "setup dir escapes project dir: " + realSetup;
    }
    return "";
  }

  // Create or update all five config files. Never throws: every outcome
  // is a result entry, and a failure in one file never stops the others.
  function autoSetupConfig() {
    const results = [];
    const dirExisted = fs.existsSync(setupDir);
    const refusal = checkSetupDir();
    if (refusal) {
      results.push({
        type: "dir",
        path: setupDir,
        action: "refused",
        error: refusal,
      });
      for (const name of CONFIG_FILES) {
        results.push({
          type: "file",
          name,
          action: "refused",
          error: refusal,
        });
      }
      return results;
    }
    results.push({
      type: "dir",
      path: setupDir,
      action: dirExisted ? "already-exists" : "created",
    });
    const wanted = defaults();
    for (const filename of CONFIG_FILES) {
      const filePath = path.join(setupDir, filename);
      const defaultData = wanted[filename];
      let existingRaw = null;
      let existing = undefined;
      let corrupt = false;
      try {
        if (fs.existsSync(filePath)) {
          existingRaw = fs.readFileSync(filePath, "utf8");
          existing = JSON.parse(existingRaw);
        }
      } catch (_) {
        corrupt = true;
      }
      if (corrupt) {
        results.push({
          type: "file",
          name: filename,
          action: "corrupt",
          error: "existing file is not valid JSON; left untouched",
        });
        continue;
      }
      if (existing === undefined) {
        const ok = writeJSONSafe(filePath, defaultData);
        results.push({
          type: "file",
          name: filename,
          action: ok ? "created" : "create-failed",
        });
        continue;
      }
      if (!isPlainObject(existing)) {
        results.push({
          type: "file",
          name: filename,
          action: "corrupt",
          error: "existing file is not a JSON object; left untouched",
        });
        continue;
      }
      const merged = mergeExisting(existing, defaultData);
      for (const owned of OWNED_PATHS[filename] || []) {
        const value = readPath(defaultData, owned);
        if (value !== undefined) writePath(merged, owned, value);
      }
      if (deepEqual(merged, existing)) {
        results.push({ type: "file", name: filename, action: "unchanged" });
        continue;
      }
      const ok = writeJSONSafe(filePath, merged);
      results.push({
        type: "file",
        name: filename,
        action: ok ? "updated" : "update-failed",
      });
    }
    return results;
  }

  // Report format (same shape as the old one: banner + OS/Root/Host +
  // legend + one line per item + summary). Returns the counts so tests
  // can assert on them without parsing stdout.
  function printSetupReport(results) {
    const counts = { created: 0, updated: 0, unchanged: 0, failed: 0 };
    console.log("\n=== AUTO-SETUP REPORT ===");
    console.log("  Time: " + new Date().toISOString());
    console.log(
      "  OS:",
      os.platform(),
      "| Root:",
      projectDir,
      "| Host:",
      os.hostname(),
    );
    console.log(
      "  Legend: [+] created  [ ] unchanged  [~] updated  [!] failed",
    );
    for (const r of results || []) {
      const act = String(r.action || "");
      const failed =
        act.endsWith("-failed") || act === "corrupt" || act === "refused";
      const glyph = failed
        ? "!"
        : act.startsWith("create")
          ? "+"
          : act.startsWith("update")
            ? "~"
            : " ";
      if (failed) counts.failed += 1;
      else if (act.startsWith("create")) counts.created += 1;
      else if (act.startsWith("update")) counts.updated += 1;
      else counts.unchanged += 1;
      console.log(
        "  [" +
          glyph +
          "] " +
          r.type +
          ": " +
          (r.name || r.path || "") +
          " (" +
          act +
          ")" +
          (r.error ? " — " + r.error : ""),
      );
    }
    console.log(
      "  Summary: " +
        counts.created +
        " created, " +
        counts.updated +
        " updated, " +
        counts.unchanged +
        " unchanged, " +
        counts.failed +
        " failed",
    );
    if (counts.failed > 0) {
      console.log(
        "  SETUP FAILURES — check permissions on the items marked [!] above",
      );
    }
    console.log("=========================\n");
    return counts;
  }

  return {
    autoSetupConfig,
    ensureDir,
    readJSONSafe,
    writeJSONSafe,
    printSetupReport,
    setupDir,
  };
}

module.exports = {
  createAutoSetup,
  ensureDir,
  readJSONSafe,
  writeJSONSafe,
  SETUP_DIR_NAME,
  CONFIG_FILES,
  DEFAULT_TOOLS,
  MCP_TIMEOUT_MS,
};
