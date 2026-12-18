"use strict";

// Auto-setup: create or merge `.zombie/` under the project root.
//
// Every generated file follows the official MCP configuration schema of
// its client. The gateway owns only its own server entry; other servers a
// user added are preserved on every run.
//
// Sources (checked 2026-12-18):
//   VS Code   https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
//             root `servers`, remote entry `{ "type": "http", "url": ... }`
//   Cursor    https://cursor.com/docs/context/mcp
//             root `mcpServers`, remote entry `{ "url": ... }`
//   Claude    https://code.claude.com/docs/en/mcp
//             root `mcpServers`, remote entry `{ "type": "http", "url": ... }`
//   JetBrains https://www.jetbrains.com/help/ai-assistant/mcp.html
//             root `mcpServers`, remote entry `{ "url": ... }`

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DEFAULTS, assertPathInside } = require("../../lib/env");

const SETUP_DIR_NAME = ".zombie";
const CONFIG_FILES = [
  "version.json",
  "mcp.json",
  "vscode.json",
  "claude.json",
  "jetbrains.json",
];

const DEFAULT_TOOLS = Object.freeze([
  "read",
  "write",
  "shell",
  "graph",
  "global_graph",
  "investigation",
  "calculate",
  "get_time",
]);

const MCP_TIMEOUT_MS = 300000;
const SERVER_NAME = "zombiecoder";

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

// Leaves the gateway owns and refreshes on every run. Other servers in the
// same file belong to the user and survive the merge.
const OWNED_PATHS = Object.freeze({
  "version.json": [["version"], ["name"], ["description"], ["author"]],
  "mcp.json": [["mcpServers", SERVER_NAME]],
  "vscode.json": [["servers", SERVER_NAME]],
  "claude.json": [["mcpServers", SERVER_NAME]],
  "jetbrains.json": [["mcpServers", SERVER_NAME]],
});

function serialize(data) {
  return JSON.stringify(data, null, 2) + "\n";
}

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
  } catch (_) {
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
        // Best effort only.
      }
      throw err;
    }
    return true;
  } catch (_) {
    return false;
  }
}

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
  const mcpUrl = publicOrigin + "/mcp";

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
      },
      "mcp.json": {
        mcpServers: {
          [SERVER_NAME]: { url: mcpUrl },
        },
      },
      "vscode.json": {
        servers: {
          [SERVER_NAME]: { type: "http", url: mcpUrl },
        },
      },
      "claude.json": {
        mcpServers: {
          [SERVER_NAME]: { type: "http", url: mcpUrl },
        },
      },
      "jetbrains.json": {
        mcpServers: {
          [SERVER_NAME]: { url: mcpUrl },
        },
      },
    };
  }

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

  function autoSetupConfig() {
    const results = [];
    const dirExisted = fs.existsSync(setupDir);
    const refusal = checkSetupDir();
    if (refusal) {
      results.push({ type: "dir", path: setupDir, action: "refused", error: refusal });
      for (const name of CONFIG_FILES) {
        results.push({ type: "file", name, action: "refused", error: refusal });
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
      let existing;
      let corrupt = false;
      try {
        if (fs.existsSync(filePath)) {
          existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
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
        results.push({ type: "file", name: filename, action: ok ? "created" : "create-failed" });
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
      results.push({ type: "file", name: filename, action: ok ? "updated" : "update-failed" });
    }
    return results;
  }

  function printSetupReport(results) {
    const counts = { created: 0, updated: 0, unchanged: 0, failed: 0 };
    console.log("\n=== AUTO-SETUP REPORT ===");
    console.log("  Time: " + new Date().toISOString());
    console.log("  OS:", os.platform(), "| Root:", projectDir, "| Host:", os.hostname());
    console.log("  Legend: [+] created  [ ] unchanged  [~] updated  [!] failed");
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
        "  [" + glyph + "] " + r.type + ": " + (r.name || r.path || "") +
        " (" + act + ")" + (r.error ? " — " + r.error : ""),
      );
    }
    console.log(
      "  Summary: " + counts.created + " created, " + counts.updated +
      " updated, " + counts.unchanged + " unchanged, " + counts.failed + " failed",
    );
    if (counts.failed > 0) {
      console.log("  SETUP FAILURES — check permissions on the items marked [!] above");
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
