#!/usr/bin/env node
// =============================================================================
// TEST: "should a custom_ test provider exist?" + local-model tool cap
//       + Universal Tool-Call Adapter ("external tools/tool.js") integration
// =============================================================================
// Method (evidence-based, no assumptions):
//   1) STATIC  — assert against the real source lines read from api.js
//   2) DYNAMIC — extract the real block from api.js and eval exactly that code
//                (not a copy)
//   3) PART C  — verify adapter conversion with six official-doc fixtures
//   4) PART D  — adapter wiring into normalizeResponse (static + dynamic)
//
// Run: node tests/local-tool-cap.test.js
// Exit code 0 = every assertion passed.
// =============================================================================
const fs = require("fs");
const path = require("path");
const { makeAliasResolver } = require("../lib/model-alias.js");

const SRC = path.resolve(__dirname, "..", "api.js");
const src = fs.readFileSync(SRC, "utf8");
const lines = src.split("\n");

let pass = 0, fail = 0;
const rows = [];
function assert(name, cond, detail) {
  if (cond) { pass++; rows.push(["PASS", name, detail || ""]); }
  else { fail++; rows.push(["FAIL", name, detail || ""]); }
}
function fact(name, detail) { rows.push(["INFO", name, detail || ""]); }

// ─────────────────────────────────────────────────────────────
// PART A — STATIC: prove which line in api.js does what
// ─────────────────────────────────────────────────────────────

// A1. The inline custom_ tool-gating regex was intentionally replaced by
//   lib/tool-budget.js (git log -S: 36ac2e1). Prove the current single
//   source instead of the removed line.
const inlineCustomGate = /\/\^custom_\/\.test\(agentProviderId\)/.test(src);
const budgetModule = fs.readFileSync(
  path.resolve(__dirname, "..", "lib", "tool-budget.js"),
  "utf8",
);
const budgetCall = src.includes("toolBudget.providerMaxOf(");
const budgetDef = /function providerMaxOf\(/.test(budgetModule);
assert(
  "A1  tool caps come from lib/tool-budget.js providerMaxOf, not an inline custom_ regex",
  !inlineCustomGate && budgetCall && budgetDef,
  "inline=" + inlineCustomGate + ", apiCall=" + budgetCall + ", module=" + budgetDef
);

// A2. A custom_N provider is really created. The env seed moved to
//   provider/custom.js (one resolver); api.js must still call it.
const customSource = fs.readFileSync(
  path.resolve(__dirname, "..", "provider", "custom.js"),
  "utf8",
);
const loaderCallLine = lines.findIndex((l) => /^loadCustomProviders\(\);/.test(l));
const listCall = src.includes("customProviders.listCustomNumbers(process.env)");
const fromEnvCall = src.includes("customProviders.fromEnv(num, process.env)");
const idBuild = /id:\s*"custom_"\s*\+\s*n/.test(customSource);
assert(
  "A2  CUSTOM_PROVIDER_N_* env seeds a custom_<n> provider via provider/custom.js",
  loaderCallLine > 0 && listCall && fromEnvCall && idBuild,
  "call line " + (loaderCallLine + 1) + ", list=" + listCall +
    ", fromEnv=" + fromEnvCall + ", id=" + idBuild
);

// A3. With exactOnly=true, resolveProvider returns null when the name misses.
const exactOnlyNullLine = lines.findIndex((l) => /if \(exactOnly\) return null;/.test(l));
assert(
  "A3  resolveProvider(model, true) returns null on a miss (the key gap starts here)",
  exactOnlyNullLine > 0,
  "line " + (exactOnlyNullLine + 1)
);

// A4. One resolver: api.js must not define a tool limit constant.
const maxToolsLines = lines.filter((l) => /MAX_TOOLS_LIMIT/.test(l));
assert(
  "A4  no MAX_TOOLS_LIMIT in api.js (lib/tool-budget.js owns the limit)",
  maxToolsLines.length === 0,
  maxToolsLines.length + " line(s)",
);

// A10. The tool-cap local heuristic no longer uses a hardcoded model-name list,
//   only config.local plus /^custom_/ (provider id).
//   (Rule: "No hardcoded model names anywhere".)
const modelNameRegex = /\/\^\(qwen\|deepseek\|llama\|mistral\)\//.test(src);
assert(
  "A10 isLocalAgent has no hardcoded model-name list",
  !modelNameRegex,
  "grep /^(qwen|deepseek|llama|mistral)/ -> " + (modelNameRegex ? "STILL PRESENT" : "0"),
);

// A5. How many MCP_TOOLS entries (the TOC claims 10)?
const mcpStart = lines.findIndex((l) => /^const MCP_TOOLS = \{$/.test(l));
let mcpEnd = mcpStart;
while (mcpEnd < lines.length && lines[mcpEnd] !== "};") mcpEnd++;
const mcpKeys = lines
  .slice(mcpStart, mcpEnd)
  .map((l) => { const m = l.match(/^  ([a-z_]+): \{$/); return m ? m[1] : null; })
  .filter(Boolean);
const tocClaim = (lines.find((l) => /Total: .*MCP tools/.test(l)) || "").trim();
fact("A5  actual MCP_TOOLS count = " + mcpKeys.length, "TOC claim: " + tocClaim);
assert("A5  MCP_TOOLS >= 10 (matches the TOC claim)", mcpKeys.length >= 10, "actual: " + mcpKeys.length);

// A6. Timeouts have one resolver (lib/provider-timeout.js): cfg.timeout /
//   cfg.streamTimeout still win, and the fallback is the same resolved
//   deadline for JSON and stream. No 60s/300s literals remain in transport.
const transportSrc = fs.readFileSync(path.resolve(__dirname, "..", "provider", "transport.js"), "utf8");
const tNonStream = /timeout: cfg\.timeout \|\| fallbackTimeouts\(\)\.timeout/.test(transportSrc);
const tStream = /cfg\.streamTimeout \|\| fallbackTimeouts\(\)\.streamTimeout/.test(transportSrc);
const tResolver = /require\(["']\.\.\/lib\/provider-timeout["']\)/.test(transportSrc);
const tNoLiteral = !/DEFAULT_TIMEOUT\s*=\s*60000/.test(transportSrc) && !/\|\|\s*300000\b/.test(transportSrc);
assert(
  "A6  transport: one resolver, cfg overrides, no 60s/300s literals",
  tNonStream && tStream && tResolver && tNoLiteral,
  "provider/transport.js — non-stream=" + tNonStream + ", stream=" + tStream +
    ", resolver=" + tResolver + ", no-literal=" + tNoLiteral,
);

// A7. api.js no longer holds outbound request code: the http2 client, proxy and
//   response-stream helpers were removed (proxy removal; request construction
//   is provider/transport.js's single responsibility).
const noOldTransport = !/http2Request|proxyHttpRequest|getResponseStream|http2GetSession/.test(src);
assert(
  "A7  api.js has no http2-client/proxy/outbound-request code (that lives in provider/)",
  noOldTransport,
  "grep http2Request|proxyHttpRequest|getResponseStream|http2GetSession -> " +
    (noOldTransport ? "0" : "STILL PRESENT"),
);

// A8. No client-identity impersonation: the provider key is the only
//   credential, and no fake CLI headers appear in the adapter or server.
const ocAdapterSrc = fs.readFileSync(path.resolve(__dirname, "..", "provider", "opencode.js"), "utf8");
const fakeIdentity = /x-opencode|opencode\/latest/.test(ocAdapterSrc);
const headersNotInServer = !/x-opencode/.test(src);
assert(
  "A8  no fake x-opencode-* headers in provider/opencode.js or api.js",
  !fakeIdentity && headersNotInServer,
  "adapter-clean=" + !fakeIdentity + ", server-clean=" + headersNotInServer,
);

// A9. Local provider priority defaults to 10 (lowest precedence).
const customPriority = (lines.find((l) => /CUSTOM_PROVIDER_" \+ num \+ "_PRIORITY/.test(l)) || "").trim();
fact("A9  custom_N default priority: " + (customPriority.includes('"10"') ? "10 (lowest precedence)" : "?"), "line 852-855");

// ────────────────────────────────────────────────────────────
// PART B — DYNAMIC: the single tool budget (lib/tool-budget.js)
//   The old local/cloud heuristic is gone. These assertions run the real
//   resolver, not a copy of it, against the same 155-tool shape production sees.
// ────────────────────────────────────────────────────────────
const toolBudget = require("../lib/tool-budget.js");
const budgetTools = [];
for (let i = 0; i < 155; i += 1) {
  budgetTools.push({
    type: "function",
    function: {
      name: "tool_" + String(i).padStart(3, "0"),
      description: "synthetic tool " + i,
      parameters: { type: "object", properties: {}, required: [] },
    },
  });
}
budgetTools[37].function.name = "tts__tts_speak";
budgetTools[80].function.name = "ocr__ocr_image";
const budgetCloud = toolBudget.resolveToolBudget({ tools: budgetTools, timeoutMs: 300000 });
const budgetCapped = toolBudget.resolveToolBudget({ tools: budgetTools, providerMax: 5, timeoutMs: 300000 });
assert("B1  155 tools -> limit 24", budgetCloud.limit === 24, "limit=" + budgetCloud.limit);
assert("B2  pinned tts__tts_speak survives", budgetCloud.tools.some((t) => t.function.name === "tts__tts_speak"));
assert("B3  provider ceiling -> limit 5", budgetCapped.limit === 5, "limit=" + budgetCapped.limit);
assert("B4  provider ceiling keeps tts__tts_speak", budgetCapped.tools.some((t) => t.function.name === "tts__tts_speak"));
assert("B5  bytes <= 12000", budgetCloud.bytes <= 12000, "bytes=" + budgetCloud.bytes);
assert("B6  estPrefillMs <= min(timeout/2, 45000)", budgetCloud.estPrefillMs <= Math.min(150000, 45000), "ms=" + budgetCloud.estPrefillMs);
fact("B7  limits live only in lib/tool-budget.js", "no MAX_TOOLS_LIMIT in api.js");

// ─────────────────────────────────────────────────────────────
// PART C — Universal Tool-Call Adapter ("external tools/tool.js")
//   Six official-doc fixtures (Groq / Gemini / Ollama / OpenAI Responses /
//   llama.cpp / Anthropic / Bedrock) verify adapter conversion. No guesses:
//   every fixture is a JSON copy from the docs.
// ─────────────────────────────────────────────────────────────
const ADAPTER_PATH = path.resolve(__dirname, "..", "external tools", "tool.js");
let ADAPTER = null;
try { ADAPTER = require(ADAPTER_PATH); } catch (e) { }
assert("C0  external tools/tool.js loads", !!ADAPTER,
  ADAPTER ? Object.keys(ADAPTER).length + " exports" : "load fail");

if (ADAPTER) {
  const chatTools = [{ type: "function", function: { name: "get_weather", description: "d", parameters: { type: "object", properties: { location: { type: "string" } }, required: ["location"], additionalProperties: false } } }];

  // C1 — Groq Tool Use doc: standard chat tool_calls [doc 1]
  const groqRaw = { choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "call_abc123", type: "function", function: { name: "get_weather", arguments: "{\"location\":\"San Francisco, CA\"}" } }] }, finish_reason: "tool_calls" }] };
  const c1 = ADAPTER.parseToolCalls(groqRaw);
  assert("C1  [Groq doc] chat tool_calls -> canonical", c1.length === 1 && c1[0].id === "call_abc123" && JSON.parse(c1[0].function.arguments).location === "San Francisco, CA");

  // C2 — Ollama doc: arguments OBJECT, no id [doc 4]
  const ollamaRaw = { message: { role: "assistant", content: "", tool_calls: [{ type: "function", function: { index: 0, name: "get_temperature", arguments: { city: "New York" } } }] } };
  const c2 = ADAPTER.parseToolCalls(ollamaRaw);
  assert("C2  [Ollama doc] object args -> JSON string + synthesized id", c2.length === 1 && typeof c2[0].function.arguments === "string" && JSON.parse(c2[0].function.arguments).city === "New York" && !!c2[0].id);

  // C3 — Ollama doc: tool result message -> tool_name [doc 4]
  const om = ADAPTER.toProviderMessages([{ role: "tool", tool_call_id: "call_1", content: "22°C" }], "ollama");
  assert("C3  [Ollama doc] result message -> {role:'tool', tool_name}", om[0].role === "tool" && om[0].tool_name === "call_1");

  // C4 — Gemini doc: parts[].functionCall {name, args:OBJECT} [doc 3]
  const gemRaw = { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "set_light_values", args: { brightness: 25, color_temp: "warm" } } }] }, finishReason: "STOP" }] };
  const c4 = ADAPTER.parseToolCalls(gemRaw);
  assert("C4  [Gemini doc] functionCall part -> tool_calls", c4.length === 1 && c4[0].function.name === "set_light_values" && JSON.parse(c4[0].function.arguments).brightness === 25);

  // C5 — Gemini doc: outbound functionDeclarations + schema sanitize [doc 3]
  const gt = ADAPTER.toProviderTools(chatTools, "gemini");
  assert("C5  [Gemini doc] tools -> functionDeclarations, additionalProperties stripped",
    Array.isArray(gt) && gt[0].functionDeclarations[0].name === "get_weather" &&
    gt[0].functionDeclarations[0].parameters.additionalProperties === undefined);

  // C6 — Gemini doc: history — assistant->model functionCall, tool->user functionResponse [doc 3]
  const gh = ADAPTER.toProviderMessages([
    { role: "user", content: "lights?" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_9", type: "function", function: { name: "set_light_values", arguments: "{\"brightness\":25}" } }] },
    { role: "tool", tool_call_id: "call_9", content: "{\"ok\":true}" },
  ], "gemini");
  assert("C6  [Gemini doc] history -> functionCall + functionResponse parts",
    gh[1].role === "model" && gh[1].parts[0].functionCall.name === "set_light_values" &&
    gh[2].role === "user" && gh[2].parts[0].functionResponse.name === "set_light_values" &&
    gh[2].parts[0].functionResponse.response.ok === true);

  // C7 — OpenAI Responses doc: FLAT tools + output[] function_call [doc 5]
  const respRaw = { id: "resp_1", output: [{ id: "fc_123", call_id: "call_12345xyz", type: "function_call", name: "get_horoscope", arguments: "{\"sign\":\"Taurus\"}" }] };
  const c7 = ADAPTER.parseToolCalls(respRaw);
  const rt = ADAPTER.toProviderTools(chatTools, "responses");
  assert("C7  [OpenAI Responses doc] output[] -> tool_calls + FLAT tools",
    c7.length === 1 && c7[0].id === "call_12345xyz" && JSON.parse(c7[0].function.arguments).sign === "Taurus" &&
    rt[0].type === "function" && rt[0].name === "get_weather" && !rt[0].function);

  // C8 — llama.cpp doc: text-embedded call + allow-list [doc 6]
  const c8 = ADAPTER.extractTextToolCalls('```tool_call\n{"name":"python","arguments":{"code":"print(1)"}}\n```', ["python"]);
  const c8b = ADAPTER.extractTextToolCalls('{"name":"evil_tool","arguments":{}}', ["python"]);
  assert("C8  [llama.cpp doc] text -> tool_calls; unknown name rejected", c8.length === 1 && JSON.parse(c8[0].function.arguments).code === "print(1)" && c8b.length === 0);

  // C9 — Anthropic tool_use -> OpenAI shape (the old path sent the raw block and object arguments)
  const c9 = ADAPTER.parseToolCalls({ content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "toolu_1", name: "get_weather", input: { location: "Paris" } }], stop_reason: "tool_use" });
  assert("C9  [Anthropic] tool_use -> {id, function:{name, arguments:STRING}}",
    c9.length === 1 && c9[0].id === "toolu_1" && typeof c9[0].function.arguments === "string" && JSON.parse(c9[0].function.arguments).location === "Paris");

  // C10 — Bedrock Converse toolUse [doc 8]
  const c10 = ADAPTER.parseToolCalls({ output: { message: { content: [{ toolUse: { toolUseId: "ts_1", name: "get_weather", input: { location: "Rome" } } }] } }, stopReason: "tool_use" });
  assert("C10 [Bedrock] toolUse -> tool_calls", c10.length === 1 && c10[0].id === "ts_1");

  // C11 — no call -> [] (no false positive)
  assert("C11 plain text -> [] (no false positive)", ADAPTER.parseToolCalls({ choices: [{ message: { content: "hello world" } }] }).length === 0);
}

// ─────────────────────────────────────────────────────────────
// PART D — adapter wiring into the normalizer (api.js)
//   STATIC: where it is wired; DYNAMIC: extract the real normalizeResponse
//   from api.js, eval it, then feed fixtures.
// ─────────────────────────────────────────────────────────────
assert("D1  response adapter requires external tools/tool.js",
  require("fs").readFileSync(require("path").resolve(__dirname, "..", "normalizer", "api-response.js"), "utf8")
    .includes('require("../external tools/tool.js")'));

// D2. Gemini outbound functionDeclarations now live in the adapter; api.js has
//   no gemini branch, so both paths (non-stream/stream) use the same code.
const geminiAdapterSrc = fs.readFileSync(path.resolve(__dirname, "..", "provider", "gemini.js"), "utf8");
const gemOutboundInServer = src.split('TOOLADAPTER.toProviderTools(tools, "gemini")').length - 1;
const gemOutboundInAdapter = /return \[\{ functionDeclarations: decls \}\]/.test(geminiAdapterSrc);
assert("D2  Gemini outbound functionDeclarations -> adapter (0 branches in api.js)",
  gemOutboundInServer === 0 && gemOutboundInAdapter,
  "server=" + gemOutboundInServer + " branch(es), adapter=" + gemOutboundInAdapter);

// D3. Gemini stream accumulates functionCall and resolves tool_calls (adapter).
const geminiStreamAccumulates =
  geminiAdapterSrc.includes("const calls = [];") &&
  geminiAdapterSrc.includes("if (Array.isArray(d.tool_calls))") &&
  geminiAdapterSrc.includes("calls[i].function.arguments +=") &&
  geminiAdapterSrc.includes("tool_calls: calls.length ? calls : null");
assert("D3  Gemini stream accumulates functionCall + resolves tool_calls",
  geminiStreamAccumulates,
  "provider/gemini.js");

// D4. OpenAI stream tool_call fragment accumulator (api.js) plus flat->nested
//   id synthesis (provider/index.js).
const registrySrc = fs.readFileSync(path.resolve(__dirname, "..", "provider", "index.js"), "utf8");
assert("D4  stream fragment accumulator (api.js) + flat->nested id synth (provider/index.js)",
  src.includes("accToolCalls") && registrySrc.includes("call_stream_"),
  "server-acc=" + src.includes("accToolCalls") + ", registry-id=" + registrySrc.includes("call_stream_"));

// D5. Both call sites (callModel + callModelStream) pass tools through the same
//   gate: toolRegister.prepare x2 (DB-driven capability gate, no hardcoded names).
const prepareCount = src.split("toolRegister.prepare(providerId").length - 1;
assert("D5  both call sites pass tools (toolRegister.prepare x2)",
  prepareCount === 2, prepareCount + " site(s)");

// D6 — the real adapter now lives in normalizer/api-response.js and delegates
// every text dialect to normalizer/index.js. No copy is evaluated here.
const apiResponse = require(path.resolve(__dirname, "..", "normalizer", "api-response.js"));
assert("D6  api.js delegates to normalizer/api-response.js",
  src.includes("createNormalizeResponse") && src.includes("normalizer/api-response.js"),
  "delegation missing");

let normalizeResponse = null;
try {
  normalizeResponse = apiResponse.createNormalizeResponse({
    maskModelName: (m) => m,
    log: () => {},
  });
} catch (e) { fact("D6  adapter error", e.message); }
assert("D6b normalizeResponse evaluated", typeof normalizeResponse === "function");

if (typeof normalizeResponse === "function" && ADAPTER) {
  // D7 — Gemini + functionCall -> tool_calls (the old path returned no text at all)
  const n7 = normalizeResponse({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "set_light_values", args: { brightness: 25, color_temp: "warm" } } }] }, finishReason: "STOP" }] }, "gemini-flash");
  const m7 = n7.choices[0];
  assert("D7  normalizeResponse(gemini+functionCall) -> finish=tool_calls + parsed args",
    m7.finish_reason === "tool_calls" && m7.message.tool_calls && m7.message.tool_calls.length === 1 &&
    JSON.parse(m7.message.tool_calls[0].function.arguments).color_temp === "warm" &&
    n7.toolCallsFrom === "universal-adapter",
    "originalFormat=" + n7.originalFormat);

  // D8 — Responses API output[] (the old path reported HAQ_MAWLA_UNKNOWN_FORMAT)
  const n8 = normalizeResponse({ id: "resp_1", output: [{ call_id: "call_12345xyz", type: "function_call", name: "get_horoscope", arguments: "{\"sign\":\"Taurus\"}" }] }, "gpt-oss-120b");
  assert("D8  normalizeResponse(responses output[]) -> tool_calls",
    n8.choices[0].message.tool_calls && n8.choices[0].message.tool_calls[0].id === "call_12345xyz",
    "originalFormat=" + n8.originalFormat);

  // D9 — Anthropic: arguments STRING (the old path sent a raw input object)
  const n9 = normalizeResponse({ content: [{ type: "text", text: "I am using a tool" }, { type: "tool_use", id: "toolu_1", name: "get_weather", input: { location: "Paris" } }], stop_reason: "tool_use" }, "claude-x");
  const t9 = n9.choices[0].message.tool_calls;
  assert("D9  normalizeResponse(anthropic tool_use) -> string arguments + content kept",
    t9 && typeof t9[0].function.arguments === "string" && n9.choices[0].message.content.includes("I am using a tool"));

  // D10 — Gemini TEXT-ONLY regression: the previous path stays intact.
  const n10 = normalizeResponse({ candidates: [{ content: { role: "model", parts: [{ text: "Hello there!" }] }, finishReason: "STOP" }] }, "gemini-flash");
  assert("D10 gemini text-only -> content kept, no tool_calls",
    n10.choices[0].message.content === "Hello there!" && !n10.choices[0].message.tool_calls && n10.choices[0].finish_reason === "stop");

  // D11 — unknown plain object -> previous fallback kept (no crash)
  const n11 = normalizeResponse({ foo: 1 }, "mystery-model");
  assert("D11 unknown format -> unknown_external fallback kept",
    n11.originalFormat === "unknown_external" && n11.choices[0].message.role === "assistant");

  // D12 — OpenAI-based path: object arguments (Ollama quirk) -> string
  const n12 = normalizeResponse({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ type: "function", function: { name: "f", arguments: { a: 1 } } }] }, finish_reason: "tool_calls" }] }, "m");
  assert("D12 choices-path: object arguments -> JSON string (normalizeChatToolCalls)",
    typeof n12.choices[0].message.tool_calls[0].function.arguments === "string" &&
    JSON.parse(n12.choices[0].message.tool_calls[0].function.arguments).a === 1);

  // D13 — without tools the OpenAI path has no tool_calls key (not an empty array)
  const n13 = normalizeResponse({ choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }, "m");
  assert("D13 plain chat -> tool_calls key absent", !("tool_calls" in n13.choices[0].message));
}

// D14 — the proxy /v1/chat/completions forwards tool_calls in the final
//   response. This block used to hardcode finish_reason:"stop" and drop
//   tool_calls; it was caught live, so it now has a static regression guard.
const proxyForwardsTools =
  src.includes("proxyToolCalls") &&
  src.includes('finish_reason: proxyToolCalls.length ? "tool_calls" : "stop"');
assert("D14 proxy response forwards tool_calls + dynamic finish_reason", proxyForwardsTools);

// D15 — the header tool note is dynamic (counted from the registry) and the
//   prose list is gone. The text lives in modules/system-prompt.js now and
//   api.js delegates to it (git log -S: ddd09d8 removed the old list).
const promptModule = fs.readFileSync(
  path.resolve(__dirname, "..", "modules", "system-prompt.js"),
  "utf8",
);
const moduleNote = /s\.toolsCount\s*\+\s*" tools are available in the function definitions/.test(promptModule);
const dynamicHeader =
  !src.includes("- TOOLS AVAILABLE:") &&
  !promptModule.includes("- TOOLS AVAILABLE:") &&
  moduleNote &&
  src.includes("buildSystemPrompt");
assert(
  "D15 agent header has no prose tool list; schemas live only in the tools argument",
  dynamicHeader,
  "module note=" + moduleNote + ", delegate=" + src.includes("buildSystemPrompt"),
);

// D16 — append_syllabus exists in the tool registry and in dispatch (fixes the
//   doc-audit mismatch where header rule 5 asked for a tool that did not exist).
const hasAppendEntry =
  /append_syllabus:\s*\{[\s\S]{0,1500}required:\s*\["topic",\s*"summary"\]/.test(src);
const hasAppendCase = src.includes('case "append_syllabus":');
assert(
  "D16 append_syllabus: MCP_TOOLS entry + executeMcpTool case exist",
  hasAppendEntry && hasAppendCase,
  "entry=" + hasAppendEntry + ", case=" + hasAppendCase,
);

// D17 — append_syllabus case behaviour (extract+eval like D6, stub writeSyllabus):
//   a keyPoints string is split; a missing required field never calls writeSyllabus.
{
  const cs = src.indexOf('case "append_syllabus":');
  const ce = src.indexOf('case "list_directory": {', cs);
  let blockOk = false, a = "", b = "";
  if (cs >= 0 && ce > cs) {
    const block = src.slice(src.indexOf(":", cs) + 1, ce).trim(); // "{ ... }"
    const fn = new Function(
      "args", "writeSyllabus", "mcpWorkingDir", "log",
      "return (function run(args, writeSyllabus, mcpWorkingDir, log) " + block +
        ")(args, writeSyllabus, mcpWorkingDir, log);",
    );
    let cap = null;
    const outA = fn(
      { topic: "T1", summary: "S1", source: "Web Search", keyPoints: "a, b\nc" },
      (dir, topic, entry) => { cap = { dir, topic, entry }; return true; },
      "/wd", () => {},
    );
    a = (cap && cap.topic === "T1" && Array.isArray(cap.entry.keyPoints) &&
         cap.entry.keyPoints.join("|") === "a|b|c" && /appended: T1/.test(outA.content[0].text))
      ? "ok" : JSON.stringify(cap) + "|" + outA.content[0].text;
    let called = false;
    const outB = fn(
      { topic: "T2" },
      () => { called = true; return true; },
      "/wd", () => {},
    );
    b = (!called && /required/.test(outB.content[0].text)) ? "ok" : "called=" + called;
    blockOk = a === "ok" && b === "ok";
  }
  assert(
    "D17 append_syllabus: keyPoints split + required-guard (stubbed eval)",
    blockOk,
    "keypoints=" + a + ", guard=" + b,
  );
}

// ─────────────────────────────────────────────────────────────
console.log("\n══════════════════════════════════════════════════════════");
console.log("  TEST: local tool cap + custom_ provider existence");
console.log("  source: " + SRC);
console.log("══════════════════════════════════════════════════════════");
for (const [st, name, detail] of rows) {
  const tag = st === "PASS" ? "  PASS " : st === "FAIL" ? "  FAIL " : "  INFO ";
  console.log(tag + name + (detail ? "   [" + detail + "]" : ""));
}
console.log("────────────────────────────────────────────────────────────");
console.log("  RESULT: " + pass + " passed, " + fail + " failed, " + rows.filter(r => r[0] === "INFO").length + " facts");
// Release gate marker: only when every assertion passed.
if (!fail) console.log("LOCAL_TOOL_CAP_OK");
console.log("══════════════════════════════════════════════════════════\n");
process.exit(fail ? 1 : 0);
