// Phase AN: SSOT status (gap #124) — describe what the gateway actually
// has, never invent it. The old route (zombiebd-copy/api.js:16513)
// returned { ssot: { exists, path, size, modified, lines,
// hasProjectName, hasStructure }, autoGenerate: true, scanDir } for one
// global .zombie/SSOT.md — and leaked two absolute paths (ssotPath,
// scanDir). This module keeps the old field meanings, drops the paths
// (the project is named by its slug, never its directory — the Phase R /
// Step 3 rule), and reports auto-SSOT honestly: auto-generate is PARTIAL
// (#28 — scanProject/buildTree/generateSSOT/refreshSSOT do not exist), so
// auto_generate is false and the missing functions are named instead of
// pretending the scan works. What DOES exist is the read side: readSSOT
// (Phase R context pack, layer 1) with the context_budget_ssot budget.
// No mutation lives here — status is read-only; a refresh endpoint is a
// decision for the user, not something this module builds.
"use strict";

const fs = require("fs");
const { SSOT_BUDGET } = require("../context-pack/context-pack");
const { ensureWorkspacePaths, readTextCached, workspaceFingerprint } = require("../workspace");

// Auto-SSOT (#28) is still PARTIAL: these four functions do not exist
// anywhere in the gateway (verified by grep). Nothing may claim the
// scan/generate step works while this list is non-empty.
const AUTO_SSOT_MISSING = ["scanProject", "buildTree", "generateSSOT", "refreshSSOT"];

// The server-owned SSOT layout, as relative names only — never an
// absolute path. The file lives at <project>/.zombie/SSOT.md.
const SSOT_DIR_NAME = ".zombie";
const SSOT_FILE_NAME = "SSOT.md";

// Gateway-level status: what the SSOT system can and cannot do right
// now. opts.ssotBudget is the live context_budget_ssot runtime value
// (the caller reads it); without it the context-pack default stands.
function describeSsotGateway(opts) {
  const o = opts || {};
  const budget =
    Number.isFinite(o.ssotBudget) && o.ssotBudget >= 0 ? o.ssotBudget : SSOT_BUDGET;
  return {
    auto_ssot: {
      status: "partial",
      auto_generate: false,
      missing: AUTO_SSOT_MISSING.slice(),
      present: ["readSSOT"],
    },
    context_pack: { layer: 1, budget_chars: budget, injected: true },
    file: { dir: SSOT_DIR_NAME, name: SSOT_FILE_NAME },
  };
}

// Per-project status for one resolved project directory. slug is the
// project slug (never the path). The hash is the same short hash
// GET /api/ssot reports in its fingerprint, so the two routes agree;
// "missing" when there is no SSOT text. A missing file reports nulls,
// never invented numbers.
function describeProjectSsot(projectDir, slug) {
  const paths = ensureWorkspacePaths(projectDir);
  const read = readTextCached(paths.ssot);
  let fingerprint = { ssot: "missing", ssot_chars: 0, truncated: false };
  try {
    fingerprint = workspaceFingerprint(projectDir);
  } catch (_) {
    fingerprint = { ssot: "missing", ssot_chars: 0, truncated: false };
  }
  let size = null;
  let modified = null;
  try {
    const stat = fs.statSync(paths.ssot);
    if (stat.isFile()) {
      size = stat.size;
      modified = stat.mtime.toISOString();
    }
  } catch (_) {
    size = null;
    modified = null;
  }
  const exists = size !== null;
  const text = read.text || "";
  return {
    project: typeof slug === "string" ? slug : "",
    exists,
    size,
    modified,
    lines: exists ? text.split("\n").length : null,
    chars: fingerprint.ssot_chars,
    hash: fingerprint.ssot,
    has_project_name: exists && (text.includes("Project:") || text.includes("#")),
    has_structure: exists && (text.includes("structure") || text.includes("Structure")),
    truncated: Boolean(fingerprint.truncated),
  };
}

module.exports = {
  describeSsotGateway,
  describeProjectSsot,
  AUTO_SSOT_MISSING,
  SSOT_DIR_NAME,
  SSOT_FILE_NAME,
};
