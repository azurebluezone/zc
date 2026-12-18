// Phase T: remote MCP mutations (gaps #116/#117) — unit tests.
// EXTERNAL_MCP_CONFIG and MCP_CLIENTS_FILE point at temp files BEFORE
// the module is required, so no live config is ever touched. The SSRF
// guard is tested with an injected DNS resolver; the full add/remove
// flow runs against a canned MCP server on loopback (allowPrivate).
// The real internet is never touched.
//
// Run: node external-mcp/test-external-mcp.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-mcp-mutations-"));
const serversFile = path.join(tmpDir, "servers.json");
const clientsFile = path.join(tmpDir, "mcp-clients.json");
process.env.EXTERNAL_MCP_CONFIG = serversFile;
process.env.MCP_CLIENTS_FILE = clientsFile;

const { validateRemoteUrl, addRemoteServer, removeRemoteServer, getStatus, loadAll } = require("./external-mcp");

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

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
const privateDns = async () => [{ address: "10.0.0.5", family: 4 }];
const mixedDns = async () => [{ address: "10.0.0.5", family: 4 }, { address: "93.184.216.34", family: 4 }];
const failingDns = async () => { throw new Error("getaddrinfo ENOTFOUND"); };

function readServersFile() {
  try {
    return JSON.parse(fs.readFileSync(serversFile, "utf8")).servers || [];
  } catch (_) {
    return [];
  }
}

// The canned MCP server: JSON-RPC initialize + tools/list over HTTP.
const MCP_PORT = 5191;
const mcpServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    res.writeHead(200, { "content-type": "application/json" });
    if (body.method === "initialize") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "phase-t-mcp", version: "1.0.0" } } }));
    } else if (body.method === "tools/list") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "phase_t_tool", description: "test tool", inputSchema: { type: "object", properties: {} } }] } }));
    } else {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id || 0, result: {} }));
    }
  });
});

async function mainTest() {
  await new Promise((resolve) => mcpServer.listen(MCP_PORT, "127.0.0.1", resolve));
  const MCP_URL = "http://127.0.0.1:" + MCP_PORT + "/mcp";

  // ── SSRF guard: validateRemoteUrl ──
  check("public hostname passes", (await validateRemoteUrl("https://example.com/mcp", { dnsLookup: publicDns })).ok === true);
  check("public literal IP passes", (await validateRemoteUrl("http://8.8.8.8/mcp", { dnsLookup: failingDns })).ok === true);
  check("ftp scheme rejected", (await validateRemoteUrl("ftp://example.com/mcp", { dnsLookup: publicDns, allowPrivate: true })).error === "invalid-url-scheme");
  check("non-URL rejected", (await validateRemoteUrl("not a url", { dnsLookup: publicDns })).error === "invalid-url");
  check("credentials in URL rejected", (await validateRemoteUrl("http://user:pass@example.com/mcp", { dnsLookup: publicDns })).error === "invalid-url");
  check("loopback rejected", (await validateRemoteUrl("http://127.0.0.1:8080/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("loopback allowed with the flag", (await validateRemoteUrl("http://127.0.0.1:8080/mcp", { dnsLookup: publicDns, allowPrivate: true })).ok === true);
  check("scheme still checked with the flag", (await validateRemoteUrl("ftp://127.0.0.1/mcp", { dnsLookup: publicDns, allowPrivate: true })).error === "invalid-url-scheme");
  check("10/8 rejected", (await validateRemoteUrl("http://10.0.0.5/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("192.168 rejected", (await validateRemoteUrl("http://192.168.1.1/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("172.16 rejected", (await validateRemoteUrl("http://172.16.0.9/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("::1 rejected", (await validateRemoteUrl("http://[::1]/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("localhost rejected", (await validateRemoteUrl("http://localhost:3000/mcp", { dnsLookup: publicDns })).error === "private-url-rejected");
  check("hostname resolving private-only rejected", (await validateRemoteUrl("https://private.example/mcp", { dnsLookup: privateDns })).error === "private-url-rejected");
  check("hostname resolving mixed passes", (await validateRemoteUrl("https://mixed.example/mcp", { dnsLookup: mixedDns })).ok === true);
  check("unresolvable hostname rejected", (await validateRemoteUrl("https://gone.example/mcp", { dnsLookup: failingDns })).error === "unresolvable-host");

  // ── Add: validation before any file write ──
  check("add rejects a bad name", (await addRemoteServer({ name: "Bad Name!", url: MCP_URL }, { allowPrivate: true })).error === "invalid-name");
  check("add rejects an ftp URL", (await addRemoteServer({ name: "phase-t-ftp", url: "ftp://example.com/mcp" }, { allowPrivate: true })).error === "invalid-url-scheme");
  check("add rejects a loopback URL without the flag", (await addRemoteServer({ name: "phase-t-lo", url: MCP_URL }, {})).error === "private-url-rejected");
  check("no file written by rejected adds", readServersFile().length === 0);

  // ── Add: full flow against the canned MCP server ──
  const added = await addRemoteServer({ name: "phase-t-mcp", url: MCP_URL }, { allowPrivate: true });
  check("add succeeds", added.ok === true);
  const addedRow = (added.servers || []).find((s) => s.name === "phase-t-mcp");
  check("added server is connected", addedRow && addedRow.status === "connected");
  check("added server lists its tool", addedRow && addedRow.tools === 1);
  check("servers.json holds the entry", readServersFile().some((s) => s.name === "phase-t-mcp" && s.url === MCP_URL));
  check("add rejects a duplicate name", (await addRemoteServer({ name: "phase-t-mcp", url: MCP_URL }, { allowPrivate: true })).error === "remote-already-exists");

  // ── Remove: a stdio entry is not a remote ──
  const fileData = JSON.parse(fs.readFileSync(serversFile, "utf8"));
  fileData.servers.push({ name: "phase-t-stdio", transport: "stdio", script: "external-mcp/tts-mcp.js" });
  fs.writeFileSync(serversFile, JSON.stringify(fileData, null, 2), "utf8");
  check("remove refuses a stdio entry", (await removeRemoteServer("phase-t-stdio")).error === "remote-not-found");
  check("stdio entry still in the file", readServersFile().some((s) => s.name === "phase-t-stdio"));

  // ── Remove: full flow ──
  const removed = await removeRemoteServer("phase-t-mcp");
  check("remove succeeds", removed.ok === true);
  check("removed server leaves the status", !(removed.servers || []).some((s) => s.name === "phase-t-mcp"));
  check("removed server leaves the file", !readServersFile().some((s) => s.name === "phase-t-mcp"));
  check("remove of a missing name is 404-shaped", (await removeRemoteServer("phase-t-mcp")).error === "remote-not-found");
  check("remove rejects a bad name", (await removeRemoteServer("Bad Name!")).error === "invalid-name");
  check("getStatus still works", Array.isArray(getStatus()));

  // ── Phase AM (#112): getStatus() never leaks a path or a credential ──
  // A fresh servers.json: one stdio entry whose script does not exist
  // (the child dies fast — the error must not name the script path),
  // one remote entry whose URL carries userinfo and whose token must
  // never surface in any row.
  const amDir = path.join(tmpDir, "phase-am");
  fs.mkdirSync(amDir, { recursive: true });
  const amScript = path.join(amDir, "no-such-server.js");
  const amToken = "phase-am-secret-token-xyz";
  fs.writeFileSync(serversFile, JSON.stringify({ servers: [
    { name: "phase-am-stdio", transport: "stdio", script: amScript, autoConnect: true },
    { name: "phase-am-remote", transport: "http", url: "http://phase-am-user:phase-am-pass@127.0.0.1:" + MCP_PORT + "/mcp", token: amToken, autoConnect: true },
  ] }, null, 2), "utf8");
  await loadAll();
  const amStatus = getStatus();
  const stdioRow = amStatus.find((s) => s.name === "phase-am-stdio");
  check("stdio row exists", !!stdioRow);
  check("stdio row reports url stdio, no path", stdioRow && stdioRow.url === "stdio");
  check("stdio row is error status", stdioRow && stdioRow.status === "error");
  check("stdio row error is a string", stdioRow && typeof stdioRow.error === "string" && stdioRow.error.length > 0);
  check("stdio row error has no script path", stdioRow && stdioRow.error.indexOf(amScript) === -1);
  check("stdio row error has no tmp path", stdioRow && stdioRow.error.indexOf(tmpDir) === -1);
  const remoteRow = amStatus.find((s) => s.name === "phase-am-remote");
  check("remote row exists", !!remoteRow);
  check("remote row is connected", remoteRow && remoteRow.status === "connected");
  check("remote row url has no userinfo", remoteRow && remoteRow.url === "http://127.0.0.1:" + MCP_PORT + "/mcp");
  check("remote row has no token field", remoteRow && remoteRow.token === undefined);
  check("remote row lists its tool", remoteRow && remoteRow.tools === 1);
  check("no status row carries the token", JSON.stringify(amStatus).indexOf(amToken) === -1);
  check("no status row carries the script path", JSON.stringify(amStatus).indexOf(amScript) === -1);
  // getStatus() builds fresh rows: mutating a returned row must not
  // corrupt the module's own state (same copy-proof as cors describe()).
  if (stdioRow) {
    stdioRow.url = "MUTATED";
    stdioRow.error = "MUTATED";
  }
  const amStatusAgain = getStatus();
  const stdioAgain = amStatusAgain.find((s) => s.name === "phase-am-stdio");
  check("getStatus returns fresh rows (mutation does not stick)", stdioAgain && stdioAgain.url === "stdio" && stdioAgain.error !== "MUTATED");

  mcpServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_EXTERNAL_MCP_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_EXTERNAL_MCP_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_EXTERNAL_MCP_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
