// Tests for modules/tool-loop/tool-loop.js — the tool execution loop.
// Fake chat / dispatch / execute seams: no provider, no real tools.
"use strict";

const {
  parseAgentCall,
  safeCalculate,
  createBuiltinExecutor,
  createToolLoop,
} = require("./tool-loop");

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

function toolCall(id, name, args) {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

// A fake chat that plays a scripted list of replies, one per call.
// Each reply: {content, tool_calls} or {ok:false, error}.
function fakeChat(replies) {
  const seen = [];
  let i = 0;
  const chat = async (messages, tools) => {
    seen.push({ messages: JSON.parse(JSON.stringify(messages)), tools });
    const reply = replies[Math.min(i, replies.length - 1)];
    i += 1;
    if (reply && reply.ok === false) return { ok: false, error: reply.error };
    return { ok: true, content: reply.content || "", tool_calls: reply.tool_calls || null };
  };
  chat.seen = seen;
  return chat;
}

function fakeDispatch(session) {
  return (call) => {
    if (!call || typeof call.tool !== "string" || !call.tool) {
      return { ok: false, reason: "bad-call" };
    }
    if (call.tool === "nope") return { ok: false, reason: "unknown-tool" };
    if (call.tool === "get_time" || call.tool === "calculate") {
      return { ok: true, call: { id: "disp_1", name: call.tool, args: call.args || {} } };
    }
    return { ok: false, reason: "unknown-tool" };
  };
}

async function main() {
  // parseAgentCall: dispatcher wrapper.
  const wrapped = parseAgentCall(
    toolCall("c1", "dispatch_tool", { tool: "get_time", args: {} })
  );
  check("parse wrapper", wrapped.ok && wrapped.tool === "get_time" && wrapped.id === "c1");
  // parseAgentCall: direct call.
  const direct = parseAgentCall(toolCall("c2", "get_time", {}));
  check("parse direct", direct.ok && direct.tool === "get_time" && direct.id === "c2");
  // parseAgentCall: arguments already an object.
  const objArgs = parseAgentCall({
    id: "c3",
    function: { name: "calculate", arguments: { expression: "2+2" } },
  });
  check("parse object args", objArgs.ok && objArgs.args.expression === "2+2");
  // parseAgentCall: bad JSON, missing name, wrapper naming itself.
  check("parse bad json", !parseAgentCall({ id: "c4", function: { name: "get_time", arguments: "{nope" } }).ok);
  check("parse missing name", !parseAgentCall({ id: "c5", function: {} }).ok);
  check(
    "parse wrapper recursion",
    !parseAgentCall(toolCall("c6", "dispatch_tool", { tool: "dispatch_tool", args: {} })).ok
  );

  // safeCalculate.
  check("calc 2+3*4", safeCalculate("2+3*4").result === 14);
  check("calc parens", safeCalculate("(2+3)*4").result === 20);
  check("calc divide", safeCalculate("10/4").result === 2.5);
  check("calc unary minus", safeCalculate("-5+3").result === -2);
  check("calc div zero", !safeCalculate("1/0").ok && safeCalculate("1/0").reason === "divide-by-zero");
  check("calc identifier rejected", !safeCalculate("alert(1)").ok);
  check("calc double operator", !safeCalculate("2++3").ok);
  check("calc trailing junk", !safeCalculate("2+2 abc").ok);

  // Builtin executor.
  const exec = createBuiltinExecutor();
  const t = await exec.execute({ name: "get_time", args: {} });
  check("executor get_time", t.ok && typeof t.result === "string" && !Number.isNaN(Date.parse(t.result)));
  const c = await exec.execute({ name: "calculate", args: { expression: "6*7" } });
  check("executor calculate", c.ok && c.result === 42);
  check("executor unknown", !(await exec.execute({ name: "nope", args: {} })).ok);
  check("executor missing expr", !(await exec.execute({ name: "calculate", args: {} })).ok);

  // Loop: no tools -> single call.
  const single = createToolLoop({
    chat: fakeChat([{ content: "hello" }]),
    dispatch: fakeDispatch(),
    execute: exec.execute,
  });
  const s = await single.run([{ role: "user", content: "hi" }], null);
  check("no-tools single call", s.ok && s.answer === "hello" && s.callsUsed === 1 && s.toolCalls.length === 0);

  // Loop: wrapper call -> execute -> final answer; the tool result feeds back.
  const chat2 = fakeChat([
    { content: "", tool_calls: [toolCall("c1", "dispatch_tool", { tool: "get_time", args: {} })] },
    { content: "the time is now" },
  ]);
  const loop2 = createToolLoop({ chat: chat2, dispatch: fakeDispatch(), execute: exec.execute });
  const r2 = await loop2.run([{ role: "user", content: "what time is it?" }], [{ name: "dispatch_tool" }]);
  check("loop runs tool then answers", r2.ok && r2.answer === "the time is now" && r2.callsUsed === 2);
  check("loop records tool call", r2.toolCalls.length === 1 && r2.toolCalls[0].name === "get_time" && r2.toolCalls[0].ok);
  const secondCall = chat2.seen[1].messages;
  const toolMsg = secondCall.find((m) => m.role === "tool");
  check("loop feeds tool result back", !!toolMsg && typeof toolMsg.content === "string" && toolMsg.content.length > 0);

  // Loop: unknown tool -> error result fed back, executor never called, model answers.
  let execCount = 0;
  const countingExec = async (call) => {
    execCount += 1;
    return exec.execute(call);
  };
  const chat3 = fakeChat([
    { content: "", tool_calls: [toolCall("c1", "dispatch_tool", { tool: "nope", args: {} })] },
    { content: "no such tool" },
  ]);
  const loop3 = createToolLoop({ chat: chat3, dispatch: fakeDispatch(), execute: countingExec });
  const r3 = await loop3.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("unknown tool -> error result, still answers", r3.ok && r3.answer === "no such tool" && execCount === 0);
  check("unknown tool recorded", r3.toolCalls.length === 1 && !r3.toolCalls[0].ok && r3.toolCalls[0].reason === "unknown-tool");

  // Loop: bad JSON arguments -> bad-args error result, no execution.
  const chat4 = fakeChat([
    { content: "", tool_calls: [{ id: "c1", function: { name: "get_time", arguments: "{broken" } }] },
    { content: "fixed" },
  ]);
  const loop4 = createToolLoop({ chat: chat4, dispatch: fakeDispatch(), execute: countingExec });
  const before = execCount;
  const r4 = await loop4.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("bad args -> error result, no execution", r4.ok && execCount === before);

  // Loop: model always calls a tool -> budget stops it.
  const chat5 = fakeChat([
    { content: "", tool_calls: [toolCall("c1", "dispatch_tool", { tool: "get_time", args: {} })] },
  ]);
  const loop5 = createToolLoop({ chat: chat5, dispatch: fakeDispatch(), execute: exec.execute, maxIterations: 3 });
  const r5 = await loop5.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("budget stops the loop", !r5.ok && r5.reason === "tool-loop-budget-exceeded" && r5.callsUsed === 3);

  // Loop: provider failure stops the loop with the provider reason.
  const loop6 = createToolLoop({
    chat: fakeChat([{ ok: false, error: "provider-down" }]),
    dispatch: fakeDispatch(),
    execute: exec.execute,
  });
  const r6 = await loop6.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("provider failure stops loop", !r6.ok && r6.reason === "provider-down");

  // Loop: empty answer, no tool calls.
  const loop7 = createToolLoop({
    chat: fakeChat([{ content: "   " }]),
    dispatch: fakeDispatch(),
    execute: exec.execute,
  });
  const r7 = await loop7.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("empty answer rejected", !r7.ok && r7.reason === "empty-agent-answer");

  // Loop: an executor throw becomes a tool error result, not a crash.
  const throwingExec = async () => {
    throw new Error("boom");
  };
  const chat8 = fakeChat([
    { content: "", tool_calls: [toolCall("c1", "dispatch_tool", { tool: "get_time", args: {} })] },
    { content: "recovered" },
  ]);
  const loop8 = createToolLoop({ chat: chat8, dispatch: fakeDispatch(), execute: throwingExec });
  const r8 = await loop8.run([{ role: "user", content: "x" }], [{ name: "dispatch_tool" }]);
  check("executor throw -> error result, still answers", r8.ok && r8.toolCalls[0].reason === "boom");

  console.log("TOOL-LOOP TESTS: " + passed + " passed, " + failed + " failed");
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error("test crashed: " + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
});
