// Phase E tests: web interpreter boundary — classify, route, delegate.
// Static boundary proof (no filesystem, no model, no network inside the
// interpreter) + function tests + UX tests (simulated web sessions).
// Delegates are fakes; the real model, search adapter, and project creator
// are injected by the caller, never by this module.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const w = require("./web-interpreter.js");

const SRC = fs.readFileSync(path.join(__dirname, "web-interpreter.js"), "utf8");

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function base(overrides) {
  return Object.assign(
    {
      channel: "web-chat",
      input: "hello",
      delegates: {
        chat: async () => "hi there",
        webSearch: async () => [],
        streamChat: async function* () {
          yield "a";
        },
        createProject: async ({ name }) => ({ workingDir: "/projects/" + name }),
      },
    },
    overrides || {},
  );
}

// ── Static boundary: the interpreter stays thin ──────────────────────────
ok(!SRC.includes("require("), "no require calls in the interpreter");
ok(!SRC.includes("fs."), "no filesystem access in the interpreter");
ok(!SRC.includes("fetch("), "no network calls in the interpreter");
ok(!SRC.includes("child_process"), "no child processes in the interpreter");
ok(!SRC.includes("process.env"), "no env reads in the interpreter");
ok(!/https?:\/\//.test(SRC), "no URLs in the interpreter");

// ── Classification ───────────────────────────────────────────────────────
let c = w.classifyWebInput("hello, how are you?");
ok(c.intent === "chat", "plain greeting is chat");
ok(c.reason === "no-trigger-match:general-chat", "chat fallback reason is explicit");

c = w.classifyWebInput("search the web for Dhaka weather");
ok(c.intent === "web_search" && c.needsWebSearch, "search the web routes to web_search");
ok(c.reason.startsWith("search-trigger:"), "search reason names the trigger");

c = w.classifyWebInput("what is the latest news on the election?");
ok(c.intent === "web_search", "latest news routes to web_search");

c = w.classifyWebInput("google the price of rice today");
ok(c.intent === "web_search", "google routes to web_search");

c = w.classifyWebInput("create project my-shop");
ok(c.intent === "project_create" && c.projectName === "my-shop", "create project captures the slug");

c = w.classifyWebInput("create a project");
ok(c.intent === "project_create" && c.projectName === "", "create project without a name keeps an empty name");

c = w.classifyWebInput("please make a new project called my-shop");
ok(c.intent === "project_create", "project sentence still classifies as project_create");

c = w.classifyWebInput("write this to a file");
ok(c.intent === "file_request", "write to a file is a file request");

c = w.classifyWebInput("delete the file config.json");
ok(c.intent === "file_request", "delete the file is a file request");

c = w.classifyWebInput("run write_file on notes.txt");
ok(c.intent === "file_request", "explicit write_file name is a file request");

c = w.classifyWebInput("write a function that sorts a list");
ok(c.intent === "chat", "write code as text is chat, not a file request");

c = w.classifyWebInput("save this for later");
ok(c.intent === "file_request", "save this is a file request: web-chat has no save");

c = w.classifyWebInput("remind me about this later");
ok(c.intent === "chat", "remind me is chat, not a file request");

assert.throws(() => w.classifyWebInput("   "), /empty input/, "empty input throws");
pass += 1;
console.log("  PASS empty input throws");

// ── Project name validation ──────────────────────────────────────────────
ok(w.validateProjectName("my-shop") === "my-shop", "valid slug passes");
ok(w.validateProjectName("My-Shop_2") === "my-shop_2", "uppercase is lowercased");
ok(w.validateProjectName("shop1") === "shop1", "slug may start with a digit");
assert.throws(() => w.validateProjectName(".."), /slug/, ".. is rejected");
assert.throws(() => w.validateProjectName("/etc/passwd"), /slug/, "absolute path is rejected");
assert.throws(() => w.validateProjectName("my shop"), /slug/, "space in name is rejected");
assert.throws(() => w.validateProjectName(""), /empty/, "empty name is rejected");
assert.throws(() => w.validateProjectName("a".repeat(65)), /too long/, "65-char name is rejected");
pass += 8;
console.log("  PASS project name rejects .., absolute paths, spaces, empty, too long");

// ── Web-chat tool allowlist ──────────────────────────────────────────────
const offered = w.selectWebTools([
  "web_search",
  "get_time",
  "calculate",
  "write_file",
  { name: "web_search" },
  { function: { name: "read_file" } },
]);
ok(offered.length === 2, "only web_search survives the allowlist");
ok(offered.every((t) => w.selectWebTools([t]).length === 1), "each kept tool is web_search");
ok(
  w.DOCUMENTED_WEB_CHAT_TOOLS.includes("get_time") && !w.WEB_CHAT_TOOLS.includes("get_time"),
  "get_time is documented but dead, so it is not offered",
);

// ── interpret: hard errors ───────────────────────────────────────────────
(async () => {
  await assert.rejects(
    () => w.interpret(base({ channel: "mcp" })),
    (e) => e.code === "ZC_WEB_SURFACE",
    "non-web channel is a hard surface error",
  );
  pass += 1;
  console.log("  PASS non-web channel is a hard surface error");

  await assert.rejects(() => w.interpret(base({ input: "  " })), /empty input/, "empty input errors");
  pass += 1;
  console.log("  PASS empty input errors");

  let fileDelegateCalled = false;
  await assert.rejects(
    () =>
      w.interpret(
        base({
          input: "write this to a file",
          delegates: {
            chat: async () => {
              fileDelegateCalled = true;
              return "x";
            },
          },
        }),
      ),
    (e) => e.code === "ZC_WEB_SURFACE",
    "file request from web-chat is a hard surface error",
  );
  pass += 1;
  console.log("  PASS file request from web-chat is a hard surface error");
  ok(!fileDelegateCalled, "file request never reaches a delegate");

  await assert.rejects(
    () => w.interpret(base({ input: "create project my-shop", delegates: {} })),
    /no createProject delegate/,
    "project_create without a delegate errors",
  );
  pass += 1;
  console.log("  PASS project_create without a delegate errors");

  await assert.rejects(
    () =>
      w.interpret(
        base({
          input: "create project my-shop",
          delegates: { createProject: async () => ({}) },
        }),
      ),
    /no workingDir/,
    "createProject without a workingDir errors",
  );
  pass += 1;
  console.log("  PASS createProject without a workingDir errors");

  await assert.rejects(
    () => w.interpret(base({ input: "create project my shop" })),
    /slug/,
    "project sentence name is rejected, never guessed",
  );
  pass += 1;
  console.log("  PASS project sentence name is rejected, never guessed");

  await assert.rejects(
    () => w.interpret(base({ input: "hello", delegates: {} })),
    /no chat delegate/,
    "chat without a delegate errors",
  );
  pass += 1;
  console.log("  PASS chat without a delegate errors");

  await assert.rejects(
    () => w.interpret(base({ input: "hello", stream: true, delegates: {} })),
    /no streamChat delegate/,
    "stream without a delegate errors",
  );
  pass += 1;
  console.log("  PASS stream without a delegate errors");

  await assert.rejects(
    () =>
      w.interpret(
        base({
          input: "hello",
          stream: true,
          delegates: { streamChat: () => "not-iterable" },
        }),
      ),
    /async iterable/,
    "streamChat must return an async iterable",
  );
  pass += 1;
  console.log("  PASS streamChat must return an async iterable");

  // ── interpret: chat ────────────────────────────────────────────────────
  let seenMessages = null;
  let seenTools = null;
  let out = await w.interpret(
    base({
      input: "explain SOLID",
      history: [{ role: "user", content: "hi" }],
      tools: ["web_search", "write_file"],
      delegates: {
        chat: async ({ messages, tools }) => {
          seenMessages = messages;
          seenTools = tools;
          return { reply: "SOLID is five principles." };
        },
      },
    }),
  );
  ok(out.intent === "chat" && out.reply === "SOLID is five principles.", "chat returns the delegate reply");
  ok(seenMessages.length === 3, "chat messages are system + history + user");
  ok(seenMessages[0].role === "system", "first message is the system prompt");
  ok(seenMessages[2].content === "explain SOLID", "last message is the user input");
  ok(seenTools.length === 1 && seenTools[0] === "web_search", "chat only offers web_search");
  ok(out.meta.toolsOffered === 2 && out.meta.toolsAllowed === 1, "meta counts offered vs allowed");

  // History cap: 12 turns in, 10 kept.
  const longHistory = Array.from({ length: 12 }, (_, i) => ({ role: "user", content: "turn " + i }));
  out = await w.interpret(base({ input: "next", history: longHistory }));
  ok(out.meta.history === 10, "history is capped at 10 turns");

  // Long turn truncation: 3000 chars in, 2000 kept.
  out = await w.interpret(
    base({
      input: "next",
      history: [{ role: "user", content: "x".repeat(3000) }],
      delegates: {
        chat: async ({ messages }) => {
          ok(messages[1].content.length === 2000, "history turn is truncated to 2000 chars");
          return "ok";
        },
      },
    }),
  );

  // ── interpret: web search ──────────────────────────────────────────────
  let searchedQuery = "";
  out = await w.interpret(
    base({
      input: "search the web for Dhaka weather",
      delegates: {
        webSearch: async (query) => {
          searchedQuery = query;
          return [
            { title: "Weather", url: "https://example.com/w", snippet: "sunny" },
            { title: "Too long " + "t".repeat(500), url: "https://example.com/l", snippet: "s" },
          ];
        },
        chat: async () => "sunny in Dhaka",
      },
    }),
  );
  ok(out.intent === "web_search", "search intent reaches the chat delegate with context");
  ok(searchedQuery === "search the web for Dhaka weather", "webSearch gets the full input as query");
  ok(out.results.length === 2, "both results are kept (cap is 5)");
  ok(out.results[1].title.length === 200, "result title is truncated to 200 chars");
  ok(out.webContext.includes("untrusted data"), "context block marks results as untrusted");
  ok(out.reply === "sunny in Dhaka", "search reply comes from the chat delegate");

  // Search adapter throws: chat still runs, error is recorded.
  out = await w.interpret(
    base({
      input: "search the web for rain",
      delegates: {
        webSearch: async () => {
          throw new Error("provider down");
        },
        chat: async () => "no data, but here is the general answer",
      },
    }),
  );
  ok(out.searchError === "provider down", "search failure is recorded, not hidden");
  ok(out.reply.includes("general answer"), "chat still runs when search fails");

  // No search adapter: error recorded, chat still runs.
  out = await w.interpret(
    base({
      input: "search the web for rain",
      delegates: { chat: async () => "general answer" },
    }),
  );
  ok(out.searchError === "no web search adapter", "missing search adapter is recorded");

  // ── interpret: project_create ──────────────────────────────────────────
  let createdName = "";
  out = await w.interpret(
    base({
      input: "create project My-Shop",
      delegates: {
        createProject: async ({ name }) => {
          createdName = name;
          return { projectId: "p-1", workingDir: "/projects/my-shop" };
        },
      },
    }),
  );
  ok(out.intent === "project_create", "project_create returns a project envelope");
  ok(createdName === "my-shop", "project name is normalized before delegation");
  ok(out.project.workingDir === "/projects/my-shop", "envelope carries the working dir");
  ok(out.project.projectId === "p-1", "envelope carries the delegate project id");

  // ── interpret: streaming passthrough ───────────────────────────────────
  let releaseSecond;
  const gate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  out = await w.interpret(
    base({
      input: "tell me a story",
      stream: true,
      delegates: {
        streamChat: async function* () {
          yield "once ";
          await gate;
          yield "upon a time";
        },
      },
    }),
  );
  ok(out.intent === "stream_chat", "stream mode returns a stream envelope");
  const frames = [];
  const it = out.stream[Symbol.asyncIterator]();
  const first = await it.next();
  ok(first.value.type === "chunk" && first.value.text === "once ", "first chunk arrives before the delegate finishes");
  releaseSecond();
  let step = await it.next();
  frames.push(step.value);
  step = await it.next();
  frames.push(step.value);
  ok(frames[0].text === "upon a time", "second chunk follows in order");
  ok(frames[1].type === "done", "stream ends with a done frame");

  // ── UX: simulated web sessions ─────────────────────────────────────────
  out = await w.interpret(
    base({
      input: "search the web for the latest Bangladesh cricket score",
      delegates: {
        webSearch: async () => [{ title: "Score", url: "https://example.com/s", snippet: "BAN 250/4" }],
        chat: async () => "Bangladesh scored 250/4.",
      },
    }),
  );
  ok(out.intent === "web_search" && out.reply.includes("250/4"), "UX: web search session answers with cited results");

  out = await w.interpret(
    base({
      input: "create project ecommerce-bot",
      delegates: { createProject: async ({ name }) => ({ workingDir: "/projects/" + name }) },
    }),
  );
  ok(out.project.workingDir === "/projects/ecommerce-bot", "UX: project session returns its own working dir");

  console.log("\nWEB TESTS: " + pass + " passed, 0 failed");
})().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
