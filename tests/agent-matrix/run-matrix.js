"use strict";
/**
 * Live agent × tool-call matrix runner.
 *
 *   ZC_KEY=... node tests/agent-matrix/run-matrix.js [--out tests/agent-matrix/live-results.json]
 *
 * What it does, per agent (9 agents, explicit agentId):
 *   1. plain chat probe            -> did the agent answer at all?
 *   2. tool-call input probe       -> did the model actually CALL a tool, and
 *                                     did the gateway EXECUTE it server-side
 *                                     (the tool_calls record + the answer
 *                                     carrying the real tool result)?
 * Then the MCP suite (POST /mcp JSON-RPC): initialize / ping / tools/list /
 * tools/call(get_time) / tools/call(calculate) / a bad expression / an
 * unknown tool — does MCP actually connect, list and execute?
 *
 * The key is read from the environment and never printed or written.
 * Answer text is NOT stored (only lengths + a boolean), so the report cannot
 * leak model output — except the tool-generated strings the probes ask for
 * (a timestamp / a number), which are the proof itself.
 */
const fs = require("node:fs");
const path = require("node:path");
const { PROBES, MCP_PROBES } = require("./probes");
const { loadAgentFiles } = require("../../agent/index.js");

const BASE = process.env.ZC_BASE || "http://127.0.0.1:5050";
const KEY = process.env.ZC_KEY || "";
const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : path.join(__dirname, "live-results.json");
const TIMEOUT_MS = Number(process.env.ZC_TIMEOUT_MS || 180000);

function nowIso() {
  return new Date().toISOString();
}

async function httpJson(method, urlPath, body, extraHeaders) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(BASE + urlPath, {
      method,
      headers: {
        "content-type": "application/json",
        ...(KEY ? { "x-api-key": KEY } : {}),
        ...(extraHeaders || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = null; }
    return { status: res.status, headers: Object.fromEntries(res.headers), json, text: json ? null : text.slice(0, 400), ms: Date.now() - started };
  } catch (e) {
    return { status: 0, error: e && e.name === "AbortError" ? "timeout" : (e && e.message) || String(e), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function matchesExpectation(value, expect) {
  if (value === null || value === undefined) return false;
  if (expect instanceof RegExp) return expect.test(String(value));
  return String(value).includes(String(expect));
}

function toolRanFromOpenAI(json) {
  const tc = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.tool_calls;
  return Array.isArray(tc) && tc.length > 0;
}

function toolRecordsFromGateway(json) {
  return json && Array.isArray(json.toolCalls) ? json.toolCalls : [];
}

async function agentProbe(agent) {
  const probe = PROBES[agent.id];
  const row = {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    priority: agent.priority,
    personaChars: (agent.persona || "").length,
    expertise: agent.expertise,
    tags: agent.tags || [],
    // The real model name is server-side truth; recorded only as an
    // anonymised fingerprint so the report shows "different model per agent"
    // without publishing a name the masking rule keeps server-side.
    modelFingerprint: fingerprint(agent.model),
    plain: null,
    tool: null,
  };
  if (!probe) {
    row.skipped = "no probe defined";
    return row;
  }
  // 1) plain chat
  {
    const r = await httpJson("POST", "/v1/chat/completions", {
      agentId: agent.id,
      messages: [{ role: "user", content: probe.question }],
      max_tokens: 256,
    });
    const answered = r.json && Array.isArray(r.json.choices) && typeof r.json.choices[0].message.content === "string" && r.json.choices[0].message.content.trim().length > 0;
    row.plain = {
      http: r.status,
      ms: r.ms,
      ok: !!(r.status === 200 && answered),
      answerChars: answered ? r.json.choices[0].message.content.length : 0,
      agentIdServed: r.json && r.json.agentId ? r.json.agentId : null,
      routedToSameAgent: !!(r.json && r.json.agentId === agent.id),
      modelAlias: r.json && r.json.model ? r.json.model : null,
      domain: r.json && r.json.domain ? r.json.domain : null,
      verification: r.json && r.json.verification ? r.json.verification : null,
      usage: r.json && r.json.usage ? r.json.usage : null,
      callsUsed: r.json && r.json.callsUsed ? r.json.callsUsed : null,
      error: r.status !== 200 ? (r.json && (r.json.error && r.json.error.message || r.json.reason)) || r.error || r.text : null,
    };
  }
  // 2) tool-call input
  {
    const r = await httpJson("POST", "/v1/chat/completions", {
      agentId: agent.id,
      messages: [{ role: "user", content: probe.toolInput }],
      max_tokens: 512,
    });
    const content = r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message
      ? r.json.choices[0].message.content || ""
      : "";
    const oaCalls = toolRanFromOpenAI(r.json);
    const records = toolRecordsFromGateway(r.json);
    const executed = records.filter((t) => t && t.ok);
    const answerShowsResult = matchesExpectation(content, probe.expectTool);
    row.tool = {
      http: r.status,
      ms: r.ms,
      ok: !!(r.status === 200 && oaCalls && executed.length > 0 && answerShowsResult),
      agentIdServed: r.json && r.json.agentId ? r.json.agentId : null,
      modelAlias: r.json && r.json.model ? r.json.model : null,
      toolCallReportedToClient: oaCalls,
      toolCallsReported: Array.isArray(r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message.tool_calls)
        ? r.json.choices[0].message.tool_calls.map((t) => t.function && t.function.name).filter(Boolean)
        : [],
      toolRecords: records.map((t) => ({ name: t.name, ok: !!t.ok, reason: t.reason || null })),
      answerChars: content.length,
      answerShowsToolResult: answerShowsResult,
      callsUsed: r.json && r.json.callsUsed ? r.json.callsUsed : null,
      usage: r.json && r.json.usage ? r.json.usage : null,
      error: r.status !== 200 ? (r.json && (r.json.error && r.json.error.message || r.json.reason)) || r.error || r.text : null,
    };
  }
  return row;
}

// Anonymised, stable fingerprint of the real model name — enough to prove
// "each agent resolves to its own model", without printing the name.
function fingerprint(name) {
  if (!name) return null;
  const crypto = require("node:crypto");
  return crypto.createHash("sha256").update(String(name)).digest("hex").slice(0, 6);
}

async function mcpSuite() {
  const out = { probeStatus: null, checks: [] };
  const add = (name, ok, detail) => out.checks.push({ name, ok: !!ok, detail: detail || null });
  // auth boundary: no key -> 401
  const noAuth = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }).catch((e) => ({ status: 0, statusText: e.message }));
  add("auth boundary (POST /mcp without key → 401)", noAuth.status === 401, { http: noAuth.status });

  const init = await httpJson("POST", "/mcp", {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zc-agent-matrix-report", version: "1.0.0" } },
  }, { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" });
  const sid = init.headers && (init.headers["mcp-session-id"] || init.headers["Mcp-Session-Id"]);
  out.probeStatus = init.status;
  const initResult = init.json && init.json.result;
  add("initialize (JSON-RPC 2.0)", init.status === 200 && !!initResult, {
    http: init.status,
    protocolVersion: initResult && initResult.protocolVersion,
    serverInfo: initResult && initResult.serverInfo ? initResult.serverInfo.name : null,
    capabilities: initResult && initResult.capabilities ? Object.keys(initResult.capabilities) : null,
    sessionHeaderIssued: !!sid,
  });
  const sessHeaders = sid ? { "mcp-session-id": sid, accept: "application/json" } : { accept: "application/json" };

  const call = async (id, method, params) => httpJson("POST", "/mcp", { jsonrpc: "2.0", id, method, params }, sessHeaders);

  const ping = await call(2, "ping", {});
  add("ping", ping.status === 200 && ping.json && ping.json.result && typeof ping.json.result === "object", { http: ping.status });

  const list = await call(3, "tools/list", {});
  const tools = list.json && list.json.result && Array.isArray(list.json.result.tools) ? list.json.result.tools : [];
  out.tools = tools.map((t) => ({ name: t.name, description: t.description, required: t.inputSchema && t.inputSchema.required ? t.inputSchema.required : [] }));
  add("tools/list", list.status === 200 && tools.length > 0, { http: list.status, count: tools.length, names: tools.map((t) => t.name) });

  const t1 = await call(4, "tools/call", { name: "get_time", arguments: {} });
  const t1text = firstText(t1);
  add("tools/call get_time → real ISO time", t1.status === 200 && !isErr(t1) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(t1text || ""), { valueClass: t1text && /^\d{4}-/.test(t1text) ? "iso-timestamp" : "other", isError: isErr(t1) });

  const t2 = await call(5, "tools/call", { name: "calculate", arguments: { expression: "6 * 7" } });
  const t2text = firstText(t2);
  add("tools/call calculate 6*7 → 42", t2.status === 200 && !isErr(t2) && String(t2text).trim() === "42", { value: t2text, isError: isErr(t2) });

  const t3 = await call(6, "tools/call", { name: "calculate", arguments: { expression: "1 +" } });
  add("tools/call calculate '1 +' → honest isError, no crash", t3.status === 200 && isErr(t3), { isError: isErr(t3) });

  const t4 = await call(7, "tools/call", { name: "no_such_tool", arguments: {} });
  add("tools/call unknown tool → honest isError", t4.status === 200 && isErr(t4), { isError: isErr(t4) });

  const unknown = await call(8, "does/not/exist", {});
  add("unknown method → JSON-RPC -32601", unknown.json && unknown.json.error && unknown.json.error.code === -32601, { code: unknown.json && unknown.json.error ? unknown.json.error.code : null });

  const noInit = await call(9, "tools/list", {});
  add("tools/list without session → initialized check is not a silent pass", noInit.status === 400 || (noInit.json && noInit.json.error), { http: noInit.status, code: noInit.json && noInit.json.error ? noInit.json.error.code : null });
  return out;
}

function firstText(r) {
  const c = r && r.json && r.json.result && r.json.result.content;
  if (!Array.isArray(c) || !c.length) return null;
  return c[0].text;
}
function isErr(r) {
  return !!(r && r.json && r.json.result && r.json.result.isError);
}

async function main() {
  if (!KEY) {
    console.error("ZC_KEY is not set — refusing to run (every route except /health needs a key).");
    process.exit(2);
  }
  const agents = loadAgentFiles();
  const health = await httpJson("GET", "/health", undefined);
  const report = {
    generatedAt: nowIso(),
    base: BASE,
    health: { http: health.status, body: health.json },
    agents: [],
    mcp: null,
  };
  for (const agent of agents) {
    process.stdout.write("[matrix] " + agent.id + " … ");
    const row = await agentProbe(agent);
    report.agents.push(row);
    console.log(row.plain && row.plain.http + " / tool:" + (row.tool ? row.tool.http + " calls=" + (row.tool.toolCallsReported || []).join(",") : "-"));
  }
  process.stdout.write("[matrix] mcp … ");
  report.mcp = await mcpSuite();
  console.log(report.mcp.checks.filter((c) => c.ok).length + "/" + report.mcp.checks.length + " mcp checks ok");
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
  console.log("[matrix] wrote " + OUT);
}

main().catch((e) => {
  console.error("[matrix] failed: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
