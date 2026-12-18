// Unit tests for modules/ssot-status/ssot-status.js (Phase AN, gap
// #124). Pure status description only: no server, no database, no
// provider. The route-level behaviour (admin gate, 401/403/404,
// runtime budget, leak checks) is proven by tests/test-phase-an.js.
//
// Run: node modules/ssot-status/test-ssot-status.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  describeSsotGateway,
  describeProjectSsot,
  AUTO_SSOT_MISSING,
  SSOT_DIR_NAME,
  SSOT_FILE_NAME,
} = require("./ssot-status");
const { ensureWorkspacePaths, workspaceFingerprint } = require("../workspace");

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-an-unit-"));

// ── A project with an SSOT file ──
const PROJ = path.join(TMP, "phase-an-shop");
const wsPaths = ensureWorkspacePaths(PROJ);
fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
const SSOT_TEXT = "# SSOT\nProject: phase-an-shop\nstructure\nThe shop sells shoes.\n";
fs.writeFileSync(wsPaths.ssot, SSOT_TEXT, "utf8");

const d = describeProjectSsot(PROJ, "phase-an-shop");
check("project slug is reported, not the path", d.project === "phase-an-shop");
check("ssot exists", d.exists === true);
check("size is the file byte size", d.size === Buffer.byteLength(SSOT_TEXT));
check("modified is an ISO string", typeof d.modified === "string" && !Number.isNaN(Date.parse(d.modified)));
check("lines counts the file lines", d.lines === SSOT_TEXT.split("\n").length);
check("chars matches the fingerprint", d.chars === workspaceFingerprint(PROJ).ssot_chars);
check("hash matches the /api/ssot fingerprint", d.hash === workspaceFingerprint(PROJ).ssot);
check("hash is a 16-hex short hash", /^[0-9a-f]{16}$/.test(d.hash));
check("has_project_name is true (Project: + #)", d.has_project_name === true);
check("has_structure is true", d.has_structure === true);
check("not truncated", d.truncated === false);

// ── A project with an SSOT that has neither marker ──
const PROJ2 = path.join(TMP, "phase-an-bare");
const wsPaths2 = ensureWorkspacePaths(PROJ2);
fs.mkdirSync(path.dirname(wsPaths2.ssot), { recursive: true });
fs.writeFileSync(wsPaths2.ssot, "plain notes, no markers\n", "utf8");
const d2 = describeProjectSsot(PROJ2, "phase-an-bare");
check("bare ssot exists", d2.exists === true);
check("bare ssot has no project name marker", d2.has_project_name === false);
check("bare ssot has no structure marker", d2.has_structure === false);
check("bare ssot hash is not missing", d2.hash !== "missing");

// ── A project with no SSOT file at all ──
const PROJ3 = path.join(TMP, "phase-an-empty");
fs.mkdirSync(PROJ3, { recursive: true });
const d3 = describeProjectSsot(PROJ3, "phase-an-empty");
check("missing ssot does not exist", d3.exists === false);
check("missing ssot size is null, not invented", d3.size === null);
check("missing ssot modified is null, not invented", d3.modified === null);
check("missing ssot lines is null, not invented", d3.lines === null);
check("missing ssot chars is 0", d3.chars === 0);
check("missing ssot hash is missing", d3.hash === "missing");
check("missing ssot has no markers", d3.has_project_name === false && d3.has_structure === false);

// ── A directory that does not exist at all ──
const d4 = describeProjectSsot(path.join(TMP, "no-such-project"), "no-such-project");
check("nonexistent dir does not crash", d4.exists === false);
check("nonexistent dir hash is missing", d4.hash === "missing");

// ── Gateway-level status: honest about auto-SSOT ──
check("missing list names the four absent functions",
  JSON.stringify(AUTO_SSOT_MISSING) === JSON.stringify(["scanProject", "buildTree", "generateSSOT", "refreshSSOT"]));
const g = describeSsotGateway({});
check("auto_ssot status is partial, never ok", g.auto_ssot.status === "partial");
check("auto_generate is false", g.auto_ssot.auto_generate === false);
check("gateway missing list is the same four", JSON.stringify(g.auto_ssot.missing) === JSON.stringify(AUTO_SSOT_MISSING));
check("gateway missing list is a copy", g.auto_ssot.missing !== AUTO_SSOT_MISSING);
check("gateway present names readSSOT only", JSON.stringify(g.auto_ssot.present) === JSON.stringify(["readSSOT"]));
check("context pack layer is 1", g.context_pack.layer === 1);
check("context pack default budget is the SSOT budget", g.context_pack.budget_chars === 2500);
check("context pack is injected", g.context_pack.injected === true);
check("file dir is the relative name only", g.file.dir === ".zombie");
check("file name is SSOT.md", g.file.name === "SSOT.md");
const g2 = describeSsotGateway({ ssotBudget: 1000 });
check("runtime budget overrides the default", g2.context_pack.budget_chars === 1000);
const g3 = describeSsotGateway({ ssotBudget: -5 });
check("negative budget falls back to the default", g3.context_pack.budget_chars === 2500);
check("dir constant is the relative name", SSOT_DIR_NAME === ".zombie");
check("file constant is SSOT.md", SSOT_FILE_NAME === "SSOT.md");

// ── Nothing leaks a server path ──
const allText = JSON.stringify({ d, d2, d3, d4, g, g2 });
check("no status body carries the temp root", allText.indexOf(TMP) === -1);
check("no status body carries an absolute path", allText.indexOf(path.sep + "tmp") === -1);

fs.rmSync(TMP, { recursive: true, force: true });
console.log("\npassed=" + passed + " failed=" + failed);
if (failed) process.exitCode = 1;
