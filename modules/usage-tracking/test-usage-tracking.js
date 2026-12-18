// Phase Q: usage tracking (P1 gap #22) + tool on/off store (#93).
// Unit tests — an in-memory SQLite DB, no server, no provider.
"use strict";

const { DatabaseSync } = require("node:sqlite");
const { createUsageTracker } = require("./usage-tracking");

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

const db = new DatabaseSync(":memory:");
const usage = createUsageTracker(db);

// The 14 named functions exist (+ 3 Phase AI readers).
for (const fn of [
  "trackModelUsage", "trackAgentUsage", "trackProviderUsage", "trackToolUsage",
  "trackDomainRequest", "getUsageStats", "recordProviderStat", "recordModelStat",
  "recordAgentStat", "recordSessionTouch", "recordRequestLog", "loadUsageFromDb",
  "dbRun", "getProviderStat",
  "listSessionLog", "listRecentRequests", "countAgentCalls",
]) {
  check("exports " + fn, typeof usage[fn] === "function");
}

// Model stats: calls + tokens accumulate, errors count separately.
usage.trackModelUsage("nvidia/nemotron-3.5-bolt-e4b", { promptTokens: 10, completionTokens: 5, ok: true });
usage.trackModelUsage("nvidia/nemotron-3.5-bolt-e4b", { promptTokens: 4, completionTokens: 2, ok: true });
usage.trackModelUsage("nvidia/nemotron-3.5-bolt-e4b", { ok: false });
const modelRow = db.prepare("SELECT * FROM model_stats WHERE model = ?").get("nvidia/nemotron-3.5-bolt-e4b");
check("model calls accumulate", modelRow.calls === 3);
check("model tokens accumulate", modelRow.tokens_in === 14 && modelRow.tokens_out === 7);
check("model errors count", modelRow.errors === 1);

// Provider stats: last_ok_at survives a later failure (and vice versa).
usage.trackProviderUsage("custom_1", { ok: true });
const okAt = db.prepare("SELECT last_ok_at FROM provider_stats WHERE provider = ?").get("custom_1").last_ok_at;
check("provider last_ok_at set on success", okAt > 0);
usage.trackProviderUsage("custom_1", { ok: false });
const afterFail = db.prepare("SELECT * FROM provider_stats WHERE provider = ?").get("custom_1");
check("provider failure keeps last_ok_at", afterFail.last_ok_at === okAt);
check("provider last_fail_at set on failure", afterFail.last_fail_at > 0);
check("provider calls accumulate", afterFail.calls === 2);
check("provider errors count", afterFail.errors === 1);
check("getProviderStat returns the row", usage.getProviderStat("custom_1") && usage.getProviderStat("custom_1").provider === "custom_1");
check("getProviderStat returns null for unknown", usage.getProviderStat("no-such-provider") === null);

// Agent + tool + domain stats.
usage.trackAgentUsage("code-guru", { ok: true });
usage.trackAgentUsage("code-guru", { ok: false });
const agentRow = db.prepare("SELECT * FROM agent_stats WHERE agent = ?").get("code-guru");
check("agent calls + errors", agentRow.calls === 2 && agentRow.errors === 1);
usage.trackToolUsage("get_time", { ok: true });
usage.trackToolUsage("get_time", { ok: true });
usage.trackToolUsage("calculate", { ok: false });
check("tool calls accumulate", db.prepare("SELECT calls FROM tool_stats WHERE tool = ?").get("get_time").calls === 2);
check("tool errors count", db.prepare("SELECT errors FROM tool_stats WHERE tool = ?").get("calculate").errors === 1);
usage.trackDomainRequest("architecture", { ok: true });
check("domain calls", db.prepare("SELECT calls FROM domain_stats WHERE domain = ?").get("architecture").calls === 1);

// Request log + session touch.
const log = usage.recordRequestLog({ route: "chat", agentId: "code-guru", model: "nvidia/nemotron-3.5-bolt-e4b", provider: "custom_1", status: "ok", ms: 120, userId: "user-1" });
check("request log returns an id", log.ok === true && log.id === 1);
check("request log row stored", db.prepare("SELECT COUNT(*) AS n FROM request_log").get().n === 1);
const touch = usage.recordSessionTouch("user-1", "chat");
check("session touch ok", touch.ok === true);
check("session log row stored", db.prepare("SELECT COUNT(*) AS n FROM session_log").get().n === 1);
check("session touch rejects an empty user", usage.recordSessionTouch("", "chat").ok === false);

// Aggregated stats.
const stats = usage.getUsageStats();
check("usage stats totals", stats.totals.requests === 1 && stats.totals.tokensIn === 14 && stats.totals.tokensOut === 7);
check("usage stats has all tables", Array.isArray(stats.providers) && Array.isArray(stats.models) && Array.isArray(stats.agents) && Array.isArray(stats.tools) && Array.isArray(stats.domains));
check("usage stats recent requests", stats.recentRequests.length === 1 && stats.recentRequests[0].route === "chat");
check("loadUsageFromDb returns the rows", usage.loadUsageFromDb().models.length === 1);

// Tool on/off store (#93): no override = enabled; set + read + list.
check("tool enabled by default", usage.isToolEnabled("get_time") === true);
check("tool enabled by default (unknown tool)", usage.isToolEnabled("no-such-tool") === true);
const setOff = usage.setToolEnabled("get_time", false);
check("setToolEnabled off", setOff.ok === true && setOff.enabled === false);
check("isToolEnabled reads the override", usage.isToolEnabled("get_time") === false);
check("other tools unaffected", usage.isToolEnabled("calculate") === true);
usage.setToolEnabled("get_time", true);
check("setToolEnabled on", usage.isToolEnabled("get_time") === true);
check("setToolEnabled rejects an empty tool", usage.setToolEnabled("  ", true).ok === false);
check("setToolEnabled rejects a non-boolean", usage.setToolEnabled("get_time", "yes").ok === false);
const overrides = usage.listToolOverrides();
check("listToolOverrides returns the override", overrides.length === 1 && overrides[0].tool === "get_time" && overrides[0].enabled === true);
check("listToolStats returns the rows", usage.listToolStats().length === 2);

// Phase AI (#94): the session-log readers — newest first, limit
// honoured, bad limit throws (fail-closed), rows carry only the
// table's own columns (no IP, no user agent, no secret).
const freshUsage = createUsageTracker(new DatabaseSync(":memory:"));
check("countAgentCalls is 0 on a fresh tracker", freshUsage.countAgentCalls() === 0);
check("listSessionLog is empty on a fresh tracker", freshUsage.listSessionLog(5).length === 0);
check("listRecentRequests is empty on a fresh tracker", freshUsage.listRecentRequests(5).length === 0);
usage.recordSessionTouch("user-1", "chat");
usage.recordSessionTouch("user-2", "mission");
usage.recordSessionTouch("user-1", "chat");
usage.recordRequestLog({ route: "chat", agentId: "code-guru", model: "some-model", provider: "custom_1", status: "ok", ms: 10, userId: "user-1" });
usage.recordRequestLog({ route: "mission", agentId: "code-guru", model: "some-model", provider: "custom_1", status: "ok", ms: 20, userId: "user-2" });
const sessions = usage.listSessionLog(10);
check("listSessionLog returns the rows", sessions.length === 4);
check("listSessionLog is newest first", sessions[0].route === "chat" && sessions[0].user_id === "user-1" && sessions[1].route === "mission");
check("listSessionLog honours the limit", usage.listSessionLog(2).length === 2 && usage.listSessionLog(1)[0].route === "chat");
check(
  "session log row has only its own columns",
  sessions.every((r) => Object.keys(r).sort().join(",") === "at,id,route,user_id")
);
const recent = usage.listRecentRequests(10);
check("listRecentRequests returns the rows", recent.length === 3);
check("listRecentRequests is newest first", recent[0].route === "mission" && recent[1].route === "chat");
check("listRecentRequests honours the limit", usage.listRecentRequests(1).length === 1);
function throwsInvalidLimit(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e && e.message === "invalid limit";
  }
}
check("listSessionLog rejects 0", throwsInvalidLimit(() => usage.listSessionLog(0)));
check("listSessionLog rejects a negative limit", throwsInvalidLimit(() => usage.listSessionLog(-1)));
check("listSessionLog rejects a fraction", throwsInvalidLimit(() => usage.listSessionLog(1.5)));
check("listSessionLog rejects a string limit", throwsInvalidLimit(() => usage.listSessionLog("3")));
check("listRecentRequests rejects 0", throwsInvalidLimit(() => usage.listRecentRequests(0)));
check("countAgentCalls sums agent_stats", usage.countAgentCalls() === 2);

console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_USAGE_TRACKING_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_USAGE_TRACKING_OK");
}
