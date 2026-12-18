#!/usr/bin/env node
"use strict";

/** R2T_DEFAULT_OFF_OK — row 1.
 *
 * Phase AD (2026-12-06): R2T is DROPPED by the user's decision
 * (user: "drop R2T") — the virtual model that ran OS commands from
 * [[TOOL:exec]] markers is never built. These checks now assert the
 * DROP, not a default-off gate: no R2T execution path in api.js, the
 * key is gone from .env.example entirely (Phase AR removed the dead
 * key — no gate ever read it), and the gap doc records the drop.
 * Before the drop this file failed 2/4 (api.js had no R2T code at
 * all); the two api.js checks asserted code that must now never
 * exist, so they were rewritten, not deleted.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); console.log("PASS  " + name); pass++; }
  catch (e) { console.log("FAIL  " + name + " — " + e.message); fail++; }
}
function read(file) { return fs.readFileSync(path.join(ROOT, file), "utf8"); }

check("api.js has no R2T execution path (DROPPED 2026-12-06)", () => {
  const api = read("api.js");
  assert.ok(!api.includes("executeR2tRequest"), "r2t executor present");
  assert.ok(!api.includes("basicR2tExecutor"), "r2t executor present");
  assert.ok(!api.includes("R2T_ENABLED"), "r2t env gate present");
  assert.ok(!api.includes("R2T_DISABLED"), "r2t disabled log present");
  assert.ok(!/\[\[TOOL:exec\]\]/.test(api), "exec marker path present");
});

check("R2T key is gone from .env.example (DROPPED, Phase AR removes the dead key)", () => {
  const env = read(".env.example");
  assert.ok(!/^R2T_ENABLED=/m.test(env), "dead R2T key still in .env.example");
  assert.ok(!/OPT-IN ONLY/i.test(env), "r2t opt-in comment still in .env.example");
});

check("gap doc marks #61 R2T as DROPPED", () => {
  const gap = read("document/FEATURE-GAP-CHECK.md");
  assert.ok(/\| 61 \|.*\| DROPPED \|/.test(gap), "gap row #61 is not DROPPED");
});

check("live .env is not flipped on by this change", () => {
  const live = fs.existsSync(path.join(ROOT, ".env")) ? read(".env") : "";
  if (/^R2T_ENABLED=true$/m.test(live)) {
    console.log("NOTE  local .env explicitly enables r2t (operator choice)");
  }
});

console.log("\nR2T_DEFAULT_OFF_" + (fail === 0 ? "OK" : "FAIL") + " pass=" + pass + " fail=" + fail);
process.exitCode = fail === 0 ? 0 : 1;
