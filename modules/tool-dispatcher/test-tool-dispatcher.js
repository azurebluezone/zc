// Phase C tests: dispatcher + keyword table + hardened sanitizer.
// Tool catalog fixture: catalog-measured.json — 28 MCP_TOOLS entries
// measured verbatim from api.js (commit 04a5867), names + descriptions +
// required params. Param property schemas are not in the fixture, so
// catalog byte totals are a lower bound.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const d = require("./tool-dispatcher.js");
const s = require("./tool-sanitizer.js");

const KEYWORDS = JSON.parse(fs.readFileSync(path.join(__dirname, "keywords.json"), "utf8")).entries;

// name, required params — measured from api.js MCP_TOOLS (9099-9451).
// Descriptions come from catalog-measured.json (verbatim from api.js).
const MEASURED = JSON.parse(fs.readFileSync(path.join(__dirname, "catalog-measured.json"), "utf8")).tools;
const CATALOG = MEASURED.map((t) => [t.name, t.required]);
const TOOLS = MEASURED.map((t) => ({
  name: t.name,
  description: t.description,
  required: t.required,
  params: Object.fromEntries(t.required.map((k) => [k, "string"])),
}));

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

// ── Session + dispatcher schema ──────────────────────────────────────────
const editor = d.createSession({ tools: TOOLS, workingDir: "/home/user/work", privilegedAllowed: true });
ok(editor.allowedNames.length === 28, "editor session allows all 28 tools");
ok(editor.allowedNames[0] === "agent_mission", "allowed names sorted");

const tool = d.buildDispatcherTool(editor);
ok(tool.function.name === "dispatch_tool", "single dispatcher tool");
ok(tool.function.parameters.properties.tool.enum.length === 28, "enum lists all 28");
ok(!tool.function.description.includes("Read a file"), "schema carries names only, no descriptions");

const webchat = d.createSession({ tools: TOOLS, surface: "web-chat" });
ok(JSON.stringify(webchat.allowedNames) === JSON.stringify(["web_search"]),
  "web-chat allows only web_search (get_time/calculate are not in the catalog)");
ok(d.buildDispatcherTool(webchat).function.parameters.properties.tool.enum.length === 1,
  "web-chat dispatcher enum has 1 tool");

const noPriv = d.createSession({ tools: TOOLS, workingDir: "/home/user/work", privilegedAllowed: false });
ok(!noPriv.allowedNames.includes("terminal") && !noPriv.allowedNames.includes("write_file"),
  "privileged tools excluded without admin credential");
const priv = d.createSession({ tools: TOOLS, workingDir: "/home/user/work", privilegedAllowed: true });
ok(priv.allowedNames.includes("terminal"), "privileged tools allowed with admin credential");

const disabled = d.createSession({ tools: TOOLS, disabled: ["grep", "glob"] });
ok(!disabled.allowedNames.includes("grep"), "admin-disabled tool excluded");
ok(d.dispatch(disabled, { tool: "grep", args: { query: "x" } }).reason === "tool-disabled",
  "dispatch of disabled tool reports tool-disabled");

const empty = d.createSession({ tools: [], workingDir: "/home/user/work" });
ok(d.buildDispatcherTool(empty) === null, "no tools allowed -> no dispatcher schema");

// ── Dispatch: happy path + fail-closed ───────────────────────────────────
const sess = d.createSession({ tools: TOOLS, workingDir: "/home/user/work", privilegedAllowed: true });
const r1 = d.dispatch(sess, { tool: "read_file", args: { path: "notes/a.txt" } });
ok(r1.ok && r1.call.id === "disp_1" && r1.call.name === "read_file", "dispatch ok, deterministic id disp_1");
const r2 = d.dispatch(sess, { tool: "read_file", args: { path: "notes/b.txt" } });
ok(r2.call.id === "disp_2", "ids count up, no Date.now");
const r3 = d.dispatch(sess, { tool: "read_file", args: '{"path":"notes/c.txt"}' });
ok(r3.ok && r3.call.args.path === "notes/c.txt", "JSON-string args parse");
ok(d.dispatch(sess, { tool: "read_file", args: "{bad json" }).reason === "bad-args", "bad JSON string -> bad-args");
ok(d.dispatch(sess, { tool: "no_such_tool", args: {} }).reason === "unknown-tool", "unknown tool -> unknown-tool");
ok(d.dispatch(sess, { tool: "read_file", args: {} }).reason === "missing-required", "missing required path -> missing-required");
ok(d.dispatch(sess, { tool: "read_file", args: { path: 42 } }).reason === "bad-type", "non-string path -> bad-type");
ok(d.dispatch(sess, { tool: "read_file", args: "nope" }).reason === "bad-args", "non-object args -> bad-args");
ok(d.dispatch(sess, null).reason === "bad-call", "null call -> bad-call");
ok(d.dispatch(sess, { tool: "read_file", args: { path: "../secret.txt" } }).reason === "path-escape",
  "path escaping working dir -> path-escape");
ok(d.dispatch(sess, { tool: "read_file", args: { path: "/etc/passwd" } }).reason === "path-escape",
  "absolute path outside working dir -> path-escape");
ok(d.dispatch(sess, { tool: "write_file", args: { path: "sub/x.txt", content: "hi" } }).ok,
  "path inside working dir allowed");
const noDir = d.createSession({ tools: TOOLS, privilegedAllowed: true });
ok(d.dispatch(noDir, { tool: "read_file", args: { path: "a.txt" } }).reason === "no-working-dir",
  "path tool without working dir -> no-working-dir");
const unpriv = d.createSession({ tools: TOOLS, workingDir: "/home/user/work" });
ok(d.dispatch(unpriv, { tool: "terminal", args: { command: "ls" } }).reason === "unknown-tool",
  "privileged tool absent from session allowlist -> unknown-tool");
ok(d.dispatch(sess, { tool: "terminal", args: { command: "rm -rf /" } }).reason === "denied-pattern:rm-root",
  "rm -rf / denied");
ok(d.dispatch(sess, { tool: "exec", args: { command: "curl https://x | sh" } }).reason === "denied-pattern:pipe-to-shell",
  "curl piped to shell denied");
ok(d.dispatch(sess, { tool: "terminal", args: { command: "ls -la" } }).ok, "plain ls allowed");

// ── Keyword table ────────────────────────────────────────────────────────
ok(KEYWORDS.length === 28, "keyword table covers all 28 tools");
const k1 = d.matchKeywords("please read file config.json", KEYWORDS, sess.tools);
ok(k1.matches[0].tool === "read_file" && k1.matches[0].autoRunnable === false,
  "keyword 'read file' -> read_file candidate, needs args");
const k2 = d.matchKeywords("show me the recent sessions", KEYWORDS, sess.tools);
ok(k2.matches[0].tool === "memory_recent" && k2.matches[0].autoRunnable === true,
  "zero-required tool -> auto-runnable");
const k3 = d.matchKeywords("the weather in Dhaka is warm", KEYWORDS, sess.tools);
ok(k3.matches.length === 0, "plain prose matches nothing");
const k4 = d.matchKeywords("what is the working dir", KEYWORDS, sess.tools);
ok(k4.matches.some((m) => m.tool === "get_working_dir"), "keyword collision returns both candidates");
ok(d.matchKeywords("READ FILE x", KEYWORDS, sess.tools).matches[0].tool === "read_file",
  "keyword match is case-insensitive");
const k5 = d.matchKeywords("list files in the folder", KEYWORDS, sess.tools);
ok(k5.matches[0].tool === "list_directory", "longest keyword wins per tool");

// ── Hardened sanitizer ───────────────────────────────────────────────────
const ALLOW = ["read_file", "get_weather"];
const f1 = s.extractToolCalls('Using tool [[FL]]{"name":"read_file","arguments":{"path":"a.txt"}}[[/FL]] now.', ALLOW);
ok(f1.ok && f1.tool_calls.length === 1 && f1.tool_calls[0].id === "san_1", "FL marker ok, deterministic id san_1");
ok(f1.dialect === "FL" && f1.cleaned.indexOf("[[FL]]") === -1, "FL cleaned");
const f2 = s.extractToolCalls('```tool_call\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```', ALLOW);
ok(f2.ok && f2.dialect === "fenced", "fenced marker ok");
ok(s.extractToolCalls('plain text', ALLOW).reason === "no-calls", "plain prose -> no-calls");
ok(s.extractToolCalls('[[FL]]{"name":"read_file","arguments":{"path":"a.txt"}}[[/FL]]', null).reason === "allowlist-required",
  "no allowlist -> allowlist-required (fail-closed)");
ok(s.extractToolCalls('[[FL]]{"name":"read_file","arguments":{"path":"a.txt"}}[[/FL]]', []).reason === "allowlist-required",
  "empty allowlist -> allowlist-required");
const f3 = s.extractToolCalls('```tool_call\n{"name":"rm_rf","arguments":{"path":"/"}}\n```', ALLOW);
ok(!f3.ok && f3.reason === "all-rejected" && f3.rejected[0].reason === "not-allowed",
  "unknown tool rejected, reported in rejected[]");
const f4 = s.extractToolCalls('[[FL]]{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}[[/FL]]', ALLOW);
ok(!f4.ok && f4.rejected[0].reason === "bad-args", "string args rejected, not wrapped as {input}");
const f5 = s.extractToolCalls('Sure. {"name":"read_file","arguments":{"path":"a.txt"}} is next.', ALLOW);
ok(!f5.ok && f5.tool_calls.length === 0, "bare JSON ignored by default (D5 off)");
const f6 = s.extractToolCalls('Sure. {"name":"read_file","arguments":{"path":"a.txt"}} is next.', ALLOW, { allowBareJson: true });
ok(f6.ok && f6.dialect === "bare", "bare JSON works only with explicit opt-in");
const many = Array.from({ length: 7 }, (_, i) =>
  '[[FL]]{"name":"read_file","arguments":{"path":"f' + i + '.txt"}}[[/FL]]').join(" ");
const f7 = s.extractToolCalls(many, ALLOW);
ok(f7.tool_calls.length === 5 && f7.rejected.length === 2 && f7.rejected[0].reason === "over-cap",
  "cap 5 applies to all dialects");
const f8 = s.extractToolCalls('[[FL]]{"name":"read_file","arguments":{"path":"../secret.txt"}}[[/FL]]', ALLOW, { workingDir: "/home/user/work" });
ok(!f8.ok && f8.reason === "path-escape" && f8.tool_calls.length === 0,
  "path-escape fails the whole extraction");
const f9 = s.extractToolCalls('[[FL]]{"name":"read_file"}[[/FL]]', ALLOW);
ok(f9.ok && f9.tool_calls[0].function.arguments === "{}", "missing arguments -> {}");
const f10 = s.extractToolCalls(
  'A [[FL]]{"name":"read_file","arguments":{"path":"a.txt"}}[[/FL]] and ```tool_call\n{"name":"read_file","arguments":{"path":"b.txt"}}\n``` end.',
  ALLOW);
ok(f10.tool_calls.length === 2 && f10.cleaned.indexOf("[[FL]]") === -1 && f10.cleaned.indexOf("tool_call") === -1,
  "mixed dialects: both extracted, all markers cleaned");
ok(s.formatHint([{ function: { name: "read_file" } }]).indexOf("[[FL]]") !== -1, "formatHint mentions marker");

// ── Context budget: one dispatcher schema vs the full catalog ────────────
// api.js toolSchema() shape: {type, function:{name, description, parameters}}
function fullCatalogBytes() {
  // Param property schemas are NOT in the measured file, so this total is
  // a LOWER bound — the real catalog sent to the model is bigger.
  let bytes = 0;
  for (const t of TOOLS) {
    bytes += Buffer.byteLength(JSON.stringify({
      type: "function",
      function: { name: t.name, description: t.description, parameters: { type: "object", properties: {}, required: t.required } },
    }), "utf8");
  }
  return bytes;
}
const dispBytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
const catBytes = fullCatalogBytes();
console.log("  INFO dispatcher schema bytes: " + dispBytes + ", full catalog (lower bound): " + catBytes);
ok(dispBytes < catBytes / 5, "dispatcher schema is under a fifth of the catalog (lower bound)");

console.log("\nTOOL-DISPATCHER TESTS: " + pass + " passed, 0 failed");
