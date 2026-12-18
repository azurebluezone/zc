// Phase R: the context pack (the tray) — the 3-layer context loader.
// Unit tests — an in-memory SQLite DB + temp dirs, no server, no provider.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { createContextPack } = require("./context-pack");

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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-context-pack-"));
const pack = createContextPack({ db, dataDir });

// A temp project dir with an SSOT + a syllabus (the workspace adapter's
// server paths: <dir>/.zombie/SSOT.md and syllabus.md).
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-context-pack-proj-"));
const zombieDir = path.join(projectDir, ".zombie");
fs.mkdirSync(zombieDir, { recursive: true });
fs.writeFileSync(path.join(zombieDir, "SSOT.md"), "# SSOT\nThe shop sells shoes. Price is 500 taka.\n", "utf8");
fs.writeFileSync(path.join(zombieDir, "syllabus.md"), "# Syllabus\nRule 1: never invent a price.\n", "utf8");

// ── Layer 1: SSOT auto-inject (#29) ──
const ssot = pack.readSSOT(projectDir);
check("SSOT read", ssot.includes("The shop sells shoes"));
check("SSOT trimmed to budget", pack.readSSOT(projectDir, 10).length <= 10 + 18);
check("SSOT missing dir returns empty", pack.readSSOT("/no/such/dir") === "");
check("SSOT empty dir returns empty", pack.readSSOT("") === "");

// ── Layer 2: Syllabus ──
const syllabus = pack.readSyllabusText(projectDir);
check("syllabus read", syllabus.includes("never invent a price"));
check("syllabus missing dir returns empty", pack.readSyllabusText("/no/such/dir") === "");

// ── Layer 3: Per-agent memory (#32) ──
check("agent memory starts empty", pack.getAgentMemory("code-guru", "sess-1").length === 0);
const saved = pack.saveAgentMemory("code-guru", "sess-1", { input: "What is the price?", answer: "500 taka." });
check("save agent memory ok", saved.ok === true && saved.entries === 1);
const mem = pack.getAgentMemory("code-guru", "sess-1");
check("agent memory round-trips", mem.length === 1 && mem[0].input === "What is the price?" && mem[0].answer === "500 taka.");
pack.saveAgentMemory("code-guru", "sess-1", { input: "Second question", answer: "Second answer" });
check("agent memory appends", pack.getAgentMemory("code-guru", "sess-1").length === 2);
check("agent memory is per-agent", pack.getAgentMemory("qa-tyrant", "sess-1").length === 0);
check("agent memory is per-session", pack.getAgentMemory("code-guru", "sess-2").length === 0);
check("save agent memory rejects an empty agent", pack.saveAgentMemory("", "sess-1", {}).ok === false);
check("save agent memory rejects an empty session", pack.saveAgentMemory("code-guru", "", {}).ok === false);
// The cap: 10 entries max (the oldest are dropped).
for (let i = 0; i < 12; i += 1) {
  pack.saveAgentMemory("code-guru", "sess-cap", { input: "q" + i, answer: "a" + i });
}
const capped = pack.getAgentMemory("code-guru", "sess-cap");
check("agent memory caps at 10 entries", capped.length === 10);
check("agent memory keeps the newest", capped[0].input === "q2" && capped[9].input === "q11");
// A long entry is truncated (500 chars max per field).
pack.saveAgentMemory("code-guru", "sess-long", { input: "x".repeat(2000), answer: "y".repeat(2000) });
const longEntry = pack.getAgentMemory("code-guru", "sess-long")[0];
check("agent memory truncates long entries", longEntry.input.length <= 500 + 18 && longEntry.answer.length <= 500 + 18);

// ── The 3-layer loader (#34) ──
const ctx = pack.injectContext({ agentId: "code-guru", projectDir, sessionId: "sess-1" });
check("injectContext has all 3 layers", ctx.layers.ssot.included === true && ctx.layers.syllabus.included === true && ctx.layers.agentMemory.included === true);
check("injectContext text has the SSOT", ctx.text.includes("The shop sells shoes"));
check("injectContext text has the syllabus", ctx.text.includes("never invent a price"));
check("injectContext text has the agent memory", ctx.text.includes("What is the price?") && ctx.text.includes("500 taka."));
check("injectContext is within budget", ctx.chars <= 6000);
check("injectContext reports the layers", ctx.layers.agentMemory.entries === 2);
const ctxEmpty = pack.injectContext({ agentId: "code-guru", projectDir: "/no/such/dir", sessionId: "sess-none" });
check("injectContext with no project is empty", ctxEmpty.text === "" && ctxEmpty.layers.ssot.included === false);
const ctxSmall = pack.injectContext({ agentId: "code-guru", projectDir, sessionId: "sess-1", budget: 100 });
check("injectContext respects a small budget", ctxSmall.chars <= 100 && ctxSmall.truncated === true);

// ── Client list persistence (#33) ──
check("clients start empty", pack.readClients().length === 0);
const hb = pack.updateClientHeartbeat("user-1", "Alice");
check("heartbeat creates a client", hb.ok === true && hb.client.id === "user-1" && hb.client.name === "Alice" && hb.client.last_seen_at > 0);
check("heartbeat is persisted to clients.json", fs.existsSync(path.join(dataDir, "clients.json")));
check("readClients returns the client", pack.readClients().length === 1 && pack.readClients()[0].id === "user-1");
const hb2 = pack.updateClientHeartbeat("user-1", "Alice");
check("heartbeat updates last_seen_at", hb2.client.last_seen_at >= hb.client.last_seen_at);
const saved2 = pack.saveClient({ id: "user-2", name: "Bob", sessions: 3 });
check("saveClient ok", saved2.ok === true && saved2.client.name === "Bob" && saved2.client.sessions === 3);
check("readClients has both", pack.readClients().length === 2);
pack.saveClient({ id: "user-2", name: "Bobby" });
check("saveClient updates the name", pack.readClients().find((c) => c.id === "user-2").name === "Bobby");
check("saveClient rejects an empty id", pack.saveClient({ name: "NoId" }).ok === false);
check("heartbeat rejects an empty id", pack.updateClientHeartbeat("", "X").ok === false);
// A fresh pack on the same data dir reads the persisted clients.
const pack2 = createContextPack({ db: new DatabaseSync(":memory:"), dataDir });
check("clients survive a restart (fresh pack reads the file)", pack2.readClients().length === 2);
const flushed = pack2.flushClientsSync();
check("flushClientsSync ok", flushed.ok === true && flushed.clients === 2);
// A corrupt clients.json does not crash the pack.
fs.writeFileSync(path.join(dataDir, "clients.json"), "{not json", "utf8");
const pack3 = createContextPack({ db: new DatabaseSync(":memory:"), dataDir });
check("corrupt clients.json reads as empty", pack3.readClients().length === 0);

fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(projectDir, { recursive: true, force: true });
console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_CONTEXT_PACK_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_CONTEXT_PACK_OK");
}
