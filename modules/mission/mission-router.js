// Mission vs single-agent router — Phase D, step 1.
// One shared persona pool (foundation/personas/*.json: domain metadata + triggers).
// Single call: router picks exactly one domain agent, no debate.
// Mission: a capped set of agents + one combiner/guard, debate inside a hard budget.
// Verification here is deterministic (regex + string checks, no model call):
// the single path re-uses the line/path/test rules; the mission path re-uses
// the per-agent code-claim rules. The model is never the verifier of itself.
"use strict";

const { stripEmoji } = require("../emoji-strip/emoji-strip");

const DEFAULT_BUDGET = {
  maxAgents: 4,
  maxDebateRounds: 1,
  maxChallengeRounds: 1,
  // Max model calls for a mission with maxAgents agents (see estimateMissionCalls).
  maxCalls: 22,
};

const GENERAL_DOMAIN = "general";
const COMBINER_ROLE = "quality";
const MIN_MISSION_AGENTS = 2;
const PASS_THRESHOLD = 0.6;

function fail(message) {
  throw new Error("mission-router: " + message);
}

function lower(text) {
  return String(text || "").toLowerCase();
}

// Score one persona against the input. Distinct trigger hits count; a longer
// matched trigger breaks ties (more specific wins); then lower priority number.
function scorePersona(persona, text) {
  if (!persona || !Array.isArray(persona.triggers)) return { score: 0, matched: [], longest: 0 };
  const hay = lower(text);
  const matched = [];
  for (const trigger of persona.triggers) {
    const t = lower(trigger).trim();
    if (t && hay.includes(t)) matched.push(trigger);
  }
  const longest = matched.reduce((m, t) => Math.max(m, String(t).length), 0);
  return { score: matched.length, matched, longest };
}

function compareScored(a, b) {
  if (b.score.score !== a.score.score) return b.score.score - a.score.score;
  if (b.score.longest !== a.score.longest) return b.score.longest - a.score.longest;
  if (a.persona.priority !== b.persona.priority) return a.persona.priority - b.persona.priority;
  return String(a.persona.id).localeCompare(String(b.persona.id));
}

function scoredPool(pool, text) {
  if (!Array.isArray(pool) || pool.length === 0) fail("empty persona pool");
  return pool.map((persona) => ({ persona, score: scorePersona(persona, text) }));
}

// Single-agent route: exactly one agent, no debate. An explicit agent id wins
// when it exists; otherwise the best trigger match wins; with no match the
// general-domain agent answers and the reason says so (fallback is explicit,
// never silent).
function routeSingle(input, pool, opts = {}) {
  const scored = scoredPool(pool, input);
  if (opts.agentId) {
    const found = pool.find((p) => p.id === opts.agentId);
    if (!found) return { ok: false, reason: "unknown-agent", agentId: opts.agentId };
    return { ok: true, agentId: found.id, domain: found.domain, reason: "explicit-agent", matched: [], score: 0 };
  }
  const ranked = [...scored].sort(compareScored);
  const best = ranked[0];
  if (best.score.score > 0) {
    return {
      ok: true,
      agentId: best.persona.id,
      domain: best.persona.domain,
      reason: "trigger-match",
      matched: best.score.matched,
      score: best.score.score,
    };
  }
  const general = pool.find((p) => p.domain === GENERAL_DOMAIN);
  if (!general) return { ok: false, reason: "no-general-agent" };
  return {
    ok: true,
    agentId: general.id,
    domain: general.domain,
    reason: "no-trigger-match:general-fallback",
    matched: [],
    score: 0,
  };
}

// Mission call budget, measured from the current phase1/phase2/phase3 shape:
// phase1 N + intent 1 + alignment N + proof N + debate N + challenge <=N +
// re-proof <=N + phase3 1 = 5N + 2 at most. Simple mode costs N + 1.
function estimateMissionCalls(agentCount) {
  const n = Math.max(0, Math.floor(agentCount) || 0);
  return { min: n + 1, max: 5 * n + 2 };
}

function missionBudget(overrides = {}) {
  const budget = { ...DEFAULT_BUDGET, ...overrides };
  if (!Number.isInteger(budget.maxAgents) || budget.maxAgents < MIN_MISSION_AGENTS) {
    fail("maxAgents must be an integer >= " + MIN_MISSION_AGENTS);
  }
  if (!Number.isInteger(budget.maxDebateRounds) || budget.maxDebateRounds < 1) {
    fail("maxDebateRounds must be an integer >= 1");
  }
  if (!Number.isInteger(budget.maxChallengeRounds) || budget.maxChallengeRounds < 0) {
    fail("maxChallengeRounds must be an integer >= 0");
  }
  return budget;
}

function checkMissionBudget(agentCount, budget) {
  const b = missionBudget(budget);
  const calls = estimateMissionCalls(agentCount);
  if (agentCount > b.maxAgents) {
    return { ok: false, reason: "too-many-agents", agents: agentCount, maxAgents: b.maxAgents, calls };
  }
  if (calls.max > b.maxCalls) {
    return { ok: false, reason: "over-call-budget", agents: agentCount, calls, maxCalls: b.maxCalls };
  }
  return { ok: true, agents: agentCount, calls, budget: b };
}

// Mission selection: matched agents by trigger score, capped by the budget.
// The quality-role agent is always in the set as combiner/guard (it writes
// the final answer and enforces the evidence rules); if it is not among the
// matches it takes the slot of the lowest-scored match, recorded in dropped.
// At least two agents are kept, filled by priority when too few match.
function selectMissionAgents(input, pool, opts = {}) {
  const budget = missionBudget(opts.budget);
  const scored = scoredPool(pool, input);
  const ranked = [...scored].sort(compareScored);
  const matched = ranked.filter((s) => s.score.score > 0);
  let picked = matched.slice(0, budget.maxAgents);
  if (picked.length < MIN_MISSION_AGENTS) {
    const rest = ranked.filter((s) => !picked.includes(s));
    while (picked.length < MIN_MISSION_AGENTS && rest.length > 0) picked.push(rest.shift());
    picked.sort(compareScored);
  }
  const dropped = [];
  const combiner = pool.find((p) => p.role === COMBINER_ROLE);
  if (combiner && !picked.some((s) => s.persona.id === combiner.id)) {
    if (picked.length >= budget.maxAgents) {
      const removed = picked.pop();
      dropped.push(removed.persona.id);
    }
    picked.push({ persona: combiner, score: { score: 0, matched: [], longest: 0 } });
    picked.sort(compareScored);
  }
  const agents = picked.map((s) => s.persona.id);
  const check = checkMissionBudget(agents.length, budget);
  return {
    ok: check.ok,
    agents,
    combiner: combiner ? combiner.id : null,
    reason: matched.length > 0 ? "trigger-match" : "no-trigger-match:priority-fill",
    dropped,
    matched: matched.map((s) => s.persona.id),
    budget,
    calls: check.calls,
    budgetCheck: check,
  };
}

// ── Deterministic verification (no model call) ────────────────────────────
// Ports the checks the current code spreads across three places:
// crossVerifySingleAgent (self-consistency, evidence, references, goal,
// code safety), phase3_combinedOutput (code claims need path/line/test),
// verifyGoalOutput (empty / identity-leak). One verifier, both paths use it.

const CONTRADICTION_PAIRS = [
  [/\byes\b/i, /\bno\b/i],
  [/\btrue\b/i, /\bfalse\b/i],
  [/\bwill\b/i, /\b(wont|will not)\b/i],
];

const EVIDENCE_RE =
  /(evidence|according to|as per|reference|source|based on|proof|test result|line \d+|\u09aa\u09b0\u09ae\u09be\u09a3|\u0989\u09b2\u09cd\u09b2\u09c7\u0996|\u09a6\u09c7\u0996\u09be \u09af\u09be\u09af\u09bc|\u09ae\u09a4\u09c7)/i;

const CODE_WORD_RE = /\b(code|file|function|fix|bug|implement|create|script|api|class|method)\b/i;
const FILE_REF_RE = /`[^`]+\.(js|py|ts|jsx|tsx|css|html|json|md)`|(server\/|src\/|app\/|lib\/|components\/)/;
const LINE_REF_RE = /\bline\s+\d+/i;
const TEST_EVIDENCE_RE = /\b(test|tested|verified|confirmed|ran|executed|output|result|UNTESTED|not tested)\b/i;

const UNSUPPORTED_CLAIM_RES = [
  /it will work/i,
  /this should fix/i,
  /it should work/i,
  /trust me/i,
  /definitely works/i,
  /\u09a8\u09bf\u09b6\u09cd\u099a\u09bf\u09a4\u09ad\u09be\u09ac\u09c7 \u0995\u09be\u099c \u0995\u09b0\u09ac\u09c7/i,
  /\u098f\u099f\u09be \u0995\u09be\u099c \u0995\u09b0\u09ac\u09c7\u0987/i,
  /\u09ac\u09bf\u09b6\u09cd\u09ac\u09be\u09b8 \u0995\u09b0/i,
];

const COMPLETION_RE = /\b(fixed|solved|completed|done|works|implemented)\b/i;
const MODEL_LEAK_RE = /\b(running on|powered by|using|via)\s+(gpt|claude|gemini|deepseek|llama|mistral)\b/gi;

// Shell/disk-destructive patterns in claimed code. Same denylist idea as the
// tool-dispatcher dispatcher; kept as a separate literal list here because this scans
// model output text, not tool arguments (see puzzle piece 29).
const DANGEROUS_CODE_RES = [
  /rm\s+-rf\s+\//,
  /mkfs\b/,
  /\bdd\b.*\bof=\/dev\//,
  /\|\s*(sh|bash)\b/,
  /:\(\)\s*\{/,
  /chmod\s+-R\s+777\s+\//,
];

function detectContradictions(text) {
  const words = lower(text).split(/\s+/);
  const found = [];
  for (const [a, b] of CONTRADICTION_PAIRS) {
    if (words.some((w) => a.test(w)) && words.some((w) => b.test(w))) {
      found.push("possible contradiction: " + a + " vs " + b);
    }
  }
  return found;
}

function hasEvidence(text) {
  return EVIDENCE_RE.test(String(text || ""));
}

function referencesUserInput(content, input) {
  const keywords = lower(input)
    .split(/\s+/)
    .filter((w) => w.length > 4);
  if (keywords.length === 0) return true;
  const hay = lower(content);
  const hits = keywords.filter((kw) => hay.includes(kw)).length;
  return hits >= Math.min(2, keywords.length);
}

function involvesCode(text) {
  return CODE_WORD_RE.test(String(text || ""));
}

// Code-claim issues, ported from phase3_combinedOutput steps 1-4. Returns
// issue strings; empty means no claim failed its evidence rule.
function verifyCodeClaims(content, realNames) {
  const text = String(content || "");
  const issues = [];
  const lowerText = lower(text);
  for (const re of UNSUPPORTED_CLAIM_RES) {
    const m = lowerText.match(re);
    if (m) issues.push(stripEmoji('unsupported claim: "' + m[0] + '" — no test evidence provided'));
  }
  if (involvesCode(text)) {
    if (!FILE_REF_RE.test(text)) issues.push("code claim without file reference — cannot verify");
    if (!LINE_REF_RE.test(text)) issues.push("code claim without line number — cannot verify");
  }
  if (COMPLETION_RE.test(lowerText) && !TEST_EVIDENCE_RE.test(lowerText)) {
    issues.push("claims completion but no test evidence — add UNTESTED disclaimer or test proof");
  }
  const leaks = text.match(MODEL_LEAK_RE);
  if (leaks) issues.push(stripEmoji('model identity leak: "' + leaks[0] + '" — identities should be masked'));
  // Real model names (from the served models table, passed by the caller).
  // The regex above only knows the well-known families (gpt/claude/gemini/
  // deepseek/llama/mistral), so a served name like gemma/qwen/nemotron
  // would slip through it. Check the actual names too (gap: L5).
  for (const name of realNames || []) {
    if (name && lowerText.includes(String(name).toLowerCase())) {
      issues.push('model identity leak: "' + name + '" — identities should be masked');
      break;
    }
  }
  return issues;
}

// Single-agent verification: the 5 crossVerifySingleAgent checks plus the
// code-claim checks when the answer involves code. Passes at >= 0.6, same
// threshold as the current code. No debate, no second agent.
function verifySingle(content, input, realNames) {
  const text = String(content || "");
  const checks = [];
  const contradictions = detectContradictions(text);
  checks.push({
    check: "self_consistency",
    passed: contradictions.length === 0,
    detail: contradictions.length === 0 ? "no contradiction found" : contradictions.join("; "),
  });
  checks.push({
    check: "evidence_verified",
    passed: hasEvidence(text),
    detail: hasEvidence(text) ? "response contains evidence/references" : "no evidence markers found",
  });
  const refs = referencesUserInput(text, input);
  checks.push({
    check: "has_references",
    passed: refs,
    detail: refs ? "response references user input" : "response does not reference user input",
  });
  const goalOk = text.length > 10 && text.length < 100000;
  checks.push({
    check: "goal_achieved",
    passed: goalOk,
    detail: "output length " + text.length + " chars",
  });
  if (text.includes("```") || involvesCode(text)) {
    const dangerous = DANGEROUS_CODE_RES.filter((re) => re.test(text));
    checks.push({
      check: "code_safe",
      passed: dangerous.length === 0,
      detail: dangerous.length === 0 ? "no dangerous pattern in code" : "dangerous pattern: " + dangerous[0],
    });
  }
  if (involvesCode(text)) {
    checks.push({
      check: "code_has_path_ref",
      passed: FILE_REF_RE.test(text),
      detail: FILE_REF_RE.test(text) ? "file/path reference present" : "no file/path reference",
    });
    checks.push({
      check: "code_has_line_ref",
      passed: LINE_REF_RE.test(text),
      detail: LINE_REF_RE.test(text) ? "line number present" : "no line number",
    });
    checks.push({
      check: "code_has_test_evidence",
      passed: TEST_EVIDENCE_RE.test(text) || !COMPLETION_RE.test(lower(text)),
      detail: "test evidence or UNTESTED marker required for completion claims",
    });
  }
  const claimIssues = verifyCodeClaims(text, realNames);
  const unsupported = claimIssues.filter((i) => i.startsWith("unsupported claim"));
  checks.push({
    check: "no_unsupported_claim",
    passed: unsupported.length === 0,
    detail: unsupported.length === 0 ? "no unsupported claim" : unsupported.join("; "),
  });
  const leaks = claimIssues.filter((i) => i.startsWith("model identity leak"));
  checks.push({
    check: "no_model_leak",
    passed: leaks.length === 0,
    detail: leaks.length === 0 ? "no model identity in answer" : leaks.join("; "),
  });
  const passedCount = checks.filter((c) => c.passed).length;
  const score = checks.length === 0 ? 0 : passedCount / checks.length;
  return { passed: score >= PASS_THRESHOLD, score, checks };
}

module.exports = {
  DEFAULT_BUDGET,
  GENERAL_DOMAIN,
  COMBINER_ROLE,
  MIN_MISSION_AGENTS,
  PASS_THRESHOLD,
  scorePersona,
  routeSingle,
  estimateMissionCalls,
  missionBudget,
  checkMissionBudget,
  selectMissionAgents,
  detectContradictions,
  hasEvidence,
  referencesUserInput,
  verifyCodeClaims,
  verifySingle,
};
