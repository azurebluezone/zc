#!/usr/bin/env node
"use strict";

/*
 * Agent format check — proves the techAgent JS shape end to end.
 *
 * Every agent file under agent/ must carry the same identity contract:
 *   id, name, avatar, color, voiceType, specialization, role, persona
 * plus the per-persona `marker` hook that the loader passes through.
 *
 * The check loads the real loader (agent/index.js), the real public shape
 * (stripAgent from api.js), and a throwaway agent file written and removed
 * inside one synchronous block, so no server request can ever see it.
 *
 * Markers (each printed only when its own assertions pass):
 *   AGENT_LOADER_OK, AGENT_FIELDS_OK, AGENT_MARKER_OK, AGENT_PRIORITY_OK,
 *   AGENT_API_OK, AGENT_NO_MD_OK, then AGENT_FORMAT_OK last.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const AGENT_DIR = path.join(ROOT, "agent");
const PERSONAS_DIR = path.join(ROOT, "lib", "foundation", "personas");

const { loadAgentFiles, resolveAgentModel } = require(path.join(AGENT_DIR, "index.js"));
const { stripAgent } = require(path.join(ROOT, "api.js"));

const FIELDS = [
  "id",
  "name",
  "avatar",
  "color",
  "voiceType",
  "specialization",
  "role",
  "persona",
];
const VOICE_TYPES = ["warm", "calm", "sharp", "energetic", "precise"];
const EXPECTED_COUNT = 9;

let failures = 0;

function check(condition, label, detail) {
  if (!condition) {
    failures += 1;
    console.error("FAIL " + label + (detail ? " — " + detail : ""));
  }
  return condition;
}

function marker(name) {
  if (failures > 0) {
    console.error("STOP before " + name + ": " + failures + " failed assertion(s)");
    process.exit(1);
  }
  console.log(name);
}

function agentFiles() {
  return fs
    .readdirSync(AGENT_DIR)
    .filter((f) => f.endsWith(".js") && f !== "index.js" && !f.startsWith(".") && !f.startsWith("_"))
    .sort();
}

/* ── 1. loader behaviour ─────────────────────────────────────────── */
const agents = loadAgentFiles();
const expectedIds = agentFiles().map((f) => f.replace(/\.js$/, "")).sort();
const gotIds = agents.map((a) => a.id).slice().sort();

check(agents.length === EXPECTED_COUNT, "agent count", "expected " + EXPECTED_COUNT + ", got " + agents.length);
check(
  JSON.stringify(gotIds) === JSON.stringify(expectedIds),
  "agent ids",
  "expected " + expectedIds.join(",") + " got " + gotIds.join(","),
);
check(agents.every((a) => a.source === "agent/*.js"), "source tag", "every agent must report agent/*.js");
marker("AGENT_LOADER_OK");

/* ── 2. required identity fields ─────────────────────────────────── */
for (const a of agents) {
  for (const field of FIELDS) {
    const value = a[field];
    check(
      typeof value === "string" && value.trim().length > 0,
      a.id + "." + field,
      "non-empty string required",
    );
  }
  check(/^[A-Z]{2,3}$/.test(a.avatar), a.id + ".avatar", "expected 2-3 capital letters, got " + JSON.stringify(a.avatar));
  check(/^#[0-9a-fA-F]{6}$/.test(a.color), a.id + ".color", "expected #rrggbb, got " + JSON.stringify(a.color));
  check(VOICE_TYPES.indexOf(a.voiceType) !== -1, a.id + ".voiceType", "allowed: " + VOICE_TYPES.join("|"));
  check(a.specialization.trim().length >= 8, a.id + ".specialization", "too short to be meaningful");
  check(a.name !== a.id, a.id + ".name", "name must be a display name, not the id");
}
marker("AGENT_FIELDS_OK");

/* ── 3. per-persona marker hook + loader pass-through ────────────── */
check(
  agents.every((a) => Object.prototype.hasOwnProperty.call(a, "marker") && typeof a.marker === "string"),
  "marker hook",
  "loader must expose a marker string for every agent",
);

const probePath = path.join(AGENT_DIR, "zz-marker-probe.js");
const probeSource = [
  '"use strict";',
  "module.exports = {",
  '  id: "zz-marker-probe",',
  '  name: "Marker Probe",',
  '  avatar: "MP",',
  '  color: "#000000",',
  '  voiceType: "calm",',
  '  specialization: "Loader pass-through probe",',
  '  role: "general",',
  '  marker: "PROBE_PERSONA_MARKER",',
  '  persona: "Probe persona used only by tests/agent-format-check.js.",',
  "};",
  "",
].join("\n");

let probeSeen = null;
try {
  fs.writeFileSync(probePath, probeSource, "utf8");
  const withProbe = loadAgentFiles();
  probeSeen = withProbe.find((a) => a.id === "zz-marker-probe") || null;
  check(withProbe.length === EXPECTED_COUNT + 1, "probe count", "expected " + (EXPECTED_COUNT + 1));
} finally {
  if (fs.existsSync(probePath)) fs.unlinkSync(probePath);
}

check(probeSeen !== null, "probe loaded", "loader returned no zz-marker-probe entry");
if (probeSeen) {
  check(probeSeen.marker === "PROBE_PERSONA_MARKER", "probe marker", "got " + JSON.stringify(probeSeen.marker));
  check(probeSeen.avatar === "MP", "probe avatar pass-through", "got " + JSON.stringify(probeSeen.avatar));
  check(probeSeen.voiceType === "calm", "probe voiceType pass-through", "got " + JSON.stringify(probeSeen.voiceType));
}
check(loadAgentFiles().length === EXPECTED_COUNT, "probe cleanup", "loader must return " + EXPECTED_COUNT + " agents after cleanup");
marker("AGENT_MARKER_OK");

/* ── 4. priority order + model resolution unchanged ──────────────── */
const priorities = agents.map((a) => a.priority);
check(
  priorities.every((p, i) => i === 0 || priorities[i - 1] <= p),
  "priority order",
  "expected ascending, got " + priorities.join(","),
);
check(new Set(priorities).size === priorities.length, "priority uniqueness", "duplicate priorities: " + priorities.join(","));
check(agents[0] && agents[0].id === "code-guru", "top priority", "expected code-guru first, got " + (agents[0] && agents[0].id));
check(agents[1] && agents[1].id === "bug-hunter", "second priority", "expected bug-hunter second, got " + (agents[1] && agents[1].id));

for (const a of agents) {
  const metaPath = path.join(PERSONAS_DIR, a.id + ".json");
  check(fs.existsSync(metaPath), a.id + " persona meta", "missing " + metaPath);
  if (!fs.existsSync(metaPath)) continue;
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  check(meta.priority === a.priority, a.id + " priority sync", "agent file " + a.priority + " vs persona " + meta.priority);
  const resolved = resolveAgentModel(a, null);
  check(resolved === meta.modelReal, a.id + " model resolution", "expected " + meta.modelReal + ", got " + resolved);
}
marker("AGENT_PRIORITY_OK");

/* ── 5. public agent list carries the new fields ─────────────────── */
for (const a of agents) {
  const out = stripAgent(a);
  check(out.avatar === a.avatar, a.id + " public avatar", "stripAgent dropped avatar");
  check(out.color === a.color, a.id + " public color", "stripAgent dropped color");
  check(out.voiceType === a.voiceType, a.id + " public voiceType", "stripAgent dropped voiceType");
  check(out.specialization === a.specialization, a.id + " public specialization", "stripAgent dropped specialization");
  check(!Object.prototype.hasOwnProperty.call(out, "persona"), a.id + " public persona", "persona text must stay server-side");
}
marker("AGENT_API_OK");

/* ── 6. no markdown artifacts in agent files ─────────────────────── */
for (const file of agentFiles()) {
  const src = fs.readFileSync(path.join(AGENT_DIR, file), "utf8");
  check(!/^#{1,6}\s/m.test(src), file + " markdown heading", "agent files are JS objects, not markdown");
  check(src.indexOf("```") === -1, file + " code fence", "no markdown fences allowed");
  check(!/^\|.*\|.*\|$/m.test(src), file + " markdown table", "no markdown tables allowed");
  check(!/^>\s/m.test(src), file + " markdown blockquote", "no markdown blockquotes allowed");
}
marker("AGENT_NO_MD_OK");

console.log("AGENT_FORMAT_OK");
