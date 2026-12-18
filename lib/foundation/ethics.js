"use strict";
const fs = require("fs");
const path = require("path");

const RULES_PATH = path.join(__dirname, "ethics-rules.json");
let shared = null;

function load() {
  if (shared) return shared;
  shared = JSON.parse(fs.readFileSync(RULES_PATH, "utf8")).rules;
  return shared;
}

function rulesFor(agent) {
  const own = agent && Array.isArray(agent.forbidden) ? agent.forbidden : [];
  return load().concat(own.map((f) => ({ id: "persona:" + f, text: f, scope: "persona" })));
}

function checkClaim(claim, evidence) {
  if (!claim) return { ok: true };
  if (evidence && (evidence.path || evidence.test || evidence.quote)) return { ok: true };
  return { ok: false, reason: "no-evidence" };
}

function checkTool(toolId, allowed) {
  if (!Array.isArray(allowed)) return { ok: false, reason: "no-allowlist" };
  return allowed.includes(toolId)
    ? { ok: true }
    : { ok: false, reason: "tool-not-allowed" };
}

const SECRET = /(sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,})/;
function checkSecrets(text) {
  if (typeof text !== "string") return { ok: true };
  return SECRET.test(text) ? { ok: false, reason: "secret-exposed" } : { ok: true };
}

module.exports = { load, rulesFor, checkClaim, checkTool, checkSecrets };
