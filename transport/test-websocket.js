// Unit tests for transport/websocket.js (Phase U, gap #71). No network:
// the frame parser and the upgrade handler run against a fake socket.
// Run: node transport/test-websocket.js
"use strict";

const crypto = require("crypto");
const {
  WS_PATHS,
  MAX_WS_MESSAGE_BYTES,
  computeAcceptKey,
  encodeFrame,
  encodeTextFrame,
  encodeCloseFrame,
  createFrameParser,
  createWebSocketUpgradeHandler,
} = require("./websocket");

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

// ── Test-only wire helpers (independent of the module: masked client
// frames in, unmasked server frames out, as RFC 6455 requires) ──
function clientFrame(opcode, payload, opts) {
  const o = opts || {};
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ""), "utf8");
  const fin = o.fin === false ? 0x00 : 0x80;
  const masked = o.masked === false ? 0x00 : 0x80;
  const mask = o.masked === false ? null : crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.from([fin | opcode, masked | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = fin | opcode;
    header[1] = masked | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = fin | opcode;
    header[1] = masked | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  const maskedData = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) maskedData[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, maskedData]);
}

function decodeServerFrames(buf) {
  const frames = [];
  let rest = Buffer.from(buf);
  while (rest.length >= 2) {
    const opcode = rest[0] & 0x0f;
    let len = rest[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (rest.length < 4) break;
      len = rest.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (rest.length < 10) break;
      len = Number(rest.readBigUInt64BE(2));
      offset = 10;
    }
    if (rest.length < offset + len) break;
    frames.push({ opcode, payload: rest.subarray(offset, offset + len) });
    rest = rest.subarray(offset + len);
  }
  return frames;
}

function collectParser() {
  const seen = { messages: [], pings: [], closes: [], errors: [] };
  const parser = createFrameParser({
    onMessage: (text) => seen.messages.push(text),
    onPing: (payload) => seen.pings.push(Buffer.from(payload)),
    onClose: (code, reason) => seen.closes.push({ code, reason }),
    onProtocolError: (code, reason) => seen.errors.push({ code, reason }),
  });
  return { seen, parser };
}

// ── Handshake + server frames ──
check(
  "accept key matches the RFC 6455 example",
  computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ==") === "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
);
check("WS paths are / and /ws", WS_PATHS.indexOf("/") !== -1 && WS_PATHS.indexOf("/ws") !== -1);
check("max message is 1 MiB", MAX_WS_MESSAGE_BYTES === 1024 * 1024);

const short = encodeTextFrame("hi");
check("short text frame is unmasked FIN text", short[0] === 0x81 && short[1] === 2 && short.toString("utf8", 2) === "hi");
const mid = encodeFrame(0x81, Buffer.alloc(200, 0x61));
check("200-byte frame uses the 126 length form", mid[1] === 126 && mid.readUInt16BE(2) === 200);
const big = encodeFrame(0x81, Buffer.alloc(70000, 0x61));
check("70000-byte frame uses the 127 length form", big[1] === 127 && Number(big.readBigUInt64BE(2)) === 70000);
const close = encodeCloseFrame(1002, "bad");
check("close frame carries code + reason", close[0] === 0x88 && close.readUInt16BE(2) === 1002 && close.toString("utf8", 4) === "bad");

// ── Parser: happy paths ──
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, "hello"));
  check("masked text frame delivered", seen.messages.length === 1 && seen.messages[0] === "hello");
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, Buffer.alloc(200, 0x62).toString("utf8")));
  check("126-length frame delivered", seen.messages.length === 1 && seen.messages[0].length === 200);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, Buffer.alloc(70000, 0x63).toString("utf8")));
  check("127-length frame delivered", seen.messages.length === 1 && seen.messages[0].length === 70000);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, "frag-", { fin: false }));
  parser.push(clientFrame(0x00, "mented"));
  check("fragmented message reassembled", seen.messages.length === 1 && seen.messages[0] === "frag-mented");
}
{
  const { seen, parser } = collectParser();
  parser.push(Buffer.concat([clientFrame(0x01, "one"), clientFrame(0x01, "two")]));
  check("two frames in one chunk both delivered", seen.messages.length === 2 && seen.messages[1] === "two");
}
{
  const { seen, parser } = collectParser();
  const frame = clientFrame(0x01, "split");
  parser.push(frame.subarray(0, 3));
  check("partial frame delivers nothing yet", seen.messages.length === 0);
  parser.push(frame.subarray(3));
  check("rest of the frame completes the message", seen.messages.length === 1 && seen.messages[0] === "split");
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x09, "ping-me"));
  check("ping reaches the ping callback with its payload", seen.pings.length === 1 && seen.pings[0].toString("utf8") === "ping-me");
  parser.push(clientFrame(0x0a, "pong-me"));
  check("pong is ignored", seen.pings.length === 1 && seen.messages.length === 0 && seen.errors.length === 0);
}
{
  const { seen, parser } = collectParser();
  parser.push(encodeCloseFrame(1000, ""));
  // A close frame from the client is masked in real traffic; the parser
  // rejects unmasked frames first, so build it masked here.
  check("unmasked close is a protocol error (client must mask)", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x08, Buffer.from([0x03, 0xe8])));
  check("masked close frame reaches onClose with code 1000", seen.closes.length === 1 && seen.closes[0].code === 1000);
}

// ── Parser: protocol violations close the connection ──
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, "plain", { masked: false }));
  check("unmasked client frame -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(MAX_WS_MESSAGE_BYTES + 1), 2);
  parser.push(header);
  check("declared length over the cap -> 1009", seen.errors.length === 1 && seen.errors[0].code === 1009);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, Buffer.alloc(600 * 1024, 0x61).toString("utf8"), { fin: false }));
  parser.push(clientFrame(0x00, Buffer.alloc(600 * 1024, 0x62).toString("utf8")));
  check("fragmented total over the cap -> 1009", seen.errors.length === 1 && seen.errors[0].code === 1009);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x02, "binary"));
  check("binary frame -> 1003", seen.errors.length === 1 && seen.errors[0].code === 1003);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x00, "orphan"));
  check("continuation without a message -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x09, "x", { fin: false }));
  check("fragmented control frame -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x09, Buffer.alloc(200, 0x61).toString("utf8")));
  check("control frame over 125 bytes -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, Buffer.from([0xff, 0xfe, 0xfd])));
  check("invalid UTF-8 text -> 1007", seen.errors.length === 1 && seen.errors[0].code === 1007);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x03, "reserved"));
  check("unknown opcode -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  const frame = clientFrame(0x01, "rsv");
  frame[0] |= 0x40;
  parser.push(frame);
  check("reserved bits set -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x08, Buffer.from([0x03])));
  check("close frame with a 1-byte body -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, "first", { fin: false }));
  parser.push(clientFrame(0x01, "second"));
  check("new data frame before the previous finished -> 1002", seen.errors.length === 1 && seen.errors[0].code === 1002);
}
{
  const { seen, parser } = collectParser();
  parser.push(clientFrame(0x01, "bad", { masked: false }));
  parser.push(clientFrame(0x01, "ignored"));
  check("parser stops after the first protocol error", seen.messages.length === 0 && seen.errors.length === 1);
}

// ── Upgrade handler against a fake socket ──
class FakeSocket {
  constructor() {
    this.written = [];
    this.destroyed = false;
    this.ended = false;
    this.handlers = {};
  }
  write(chunk) {
    this.written.push(Buffer.from(chunk));
    return true;
  }
  destroy() {
    this.destroyed = true;
  }
  end(chunk) {
    // Real sockets: end(data) writes the data, then ends.
    if (chunk !== undefined) this.written.push(Buffer.from(chunk));
    this.ended = true;
  }
  on(event, fn) {
    this.handlers[event] = fn;
  }
  emitData(chunk) {
    if (this.handlers.data) this.handlers.data(chunk);
  }
  writtenText() {
    return Buffer.concat(this.written).toString("latin1");
  }
}

function stubDeps() {
  return {
    authenticate: (headers) =>
      headers["x-api-key"] === "admin-key"
        ? { ok: true, user: { id: "u1", name: "admin", role: "admin" } }
        : { ok: false, reason: "bad-key" },
    resolveWorkingDir: async (user, slug) => (slug === "shop" ? "/tmp/projects/shop" : null),
    executeMcpTool: async (workingDir, tool, args) => {
      if (tool === "get_time") return { content: [{ type: "text", text: "2026-12-04T00:00:00.000Z" }] };
      if (tool === "get_working_dir") {
        return workingDir ? { content: [{ type: "text", text: "shop" }] } : { error: "no-working-dir" };
      }
      return { error: "unknown-tool" };
    },
    streamChat: async (msg, user, onDelta) => {
      onDelta("hello ");
      return { ok: true, answer: "hello world", agentId: "code-guru", model: "code-arch", verification: { ok: true } };
    },
  };
}

function upgradeReq(path, headers) {
  return {
    url: path,
    headers: Object.assign(
      {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
      headers || {},
    ),
  };
}

// Frames written after the HTTP 101 header (the header bytes are not frames).
function wsFrames(socket) {
  const all = Buffer.concat(socket.written);
  const headEnd = all.indexOf("\r\n\r\n");
  if (headEnd === -1) return [];
  return decodeServerFrames(all.subarray(headEnd + 4));
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

(async () => {
  const handler = createWebSocketUpgradeHandler(stubDeps());

  {
    const socket = new FakeSocket();
    handler(upgradeReq("/", {}), socket, Buffer.alloc(0));
    await tick();
    check("upgrade without auth -> 401 + end", socket.writtenText().startsWith("HTTP/1.1 401 Unauthorized") && socket.ended);
  }
  {
    const socket = new FakeSocket();
    handler(upgradeReq("/nope", { "x-api-key": "admin-key" }), socket, Buffer.alloc(0));
    await tick();
    check("upgrade to an unknown path -> 404 + end", socket.writtenText().startsWith("HTTP/1.1 404 Not Found") && socket.ended);
  }
  {
    const socket = new FakeSocket();
    const req = upgradeReq("/", { "x-api-key": "admin-key" });
    delete req.headers["sec-websocket-version"];
    handler(req, socket, Buffer.alloc(0));
    await tick();
    check("upgrade without Sec-WebSocket-Version 13 -> 400 + end", socket.writtenText().startsWith("HTTP/1.1 400 Bad Request") && socket.ended);
  }
  {
    const socket = new FakeSocket();
    handler(upgradeReq("/ws?project=shop", { "x-api-key": "admin-key" }), socket, Buffer.alloc(0));
    await tick();
    const text = socket.writtenText();
    check(
      "upgrade with auth -> 101 with the RFC accept key",
      text.startsWith("HTTP/1.1 101 Switching Protocols") &&
        text.indexOf("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") !== -1 &&
        !socket.destroyed,
    );
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "mcp", id: 7, tool: "get_time", args: {} })));
    await tick();
    const frames = wsFrames(socket);
    const last = frames[frames.length - 1];
    const json = last ? JSON.parse(last.payload.toString("utf8")) : null;
    check(
      "mcp get_time over the socket -> mcp_result frame",
      last && last.opcode === 0x01 && json && json.type === "mcp_result" && json.id === 7 && json.content[0].text === "2026-12-04T00:00:00.000Z",
    );
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "mcp", id: 8, tool: "get_working_dir", args: {} })));
    await tick();
    const frames2 = wsFrames(socket);
    const last2 = frames2[frames2.length - 1];
    const json2 = last2 ? JSON.parse(last2.payload.toString("utf8")) : null;
    check(
      "mcp get_working_dir answers the bound dir basename, never an absolute path",
      json2 && json2.type === "mcp_result" && json2.content[0].text === "shop",
    );
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "chat", id: 9, message: "hi" })));
    await tick();
    const frames3 = wsFrames(socket);
    const types = frames3.map((f) => {
      try {
        return JSON.parse(f.payload.toString("utf8")).type;
      } catch (_) {
        return "?";
      }
    });
    check(
      "chat streams a delta then response_done",
      types.indexOf("delta") !== -1 && types[types.length - 1] === "response_done",
    );
    const done = JSON.parse(frames3[frames3.length - 1].payload.toString("utf8"));
    check(
      "response_done carries the answer + alias model",
      done.data.content === "hello world" && done.model === "code-arch" && done.agentId === "code-guru",
    );
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "ping" })));
    await tick();
    const frames4 = wsFrames(socket);
    const pong = JSON.parse(frames4[frames4.length - 1].payload.toString("utf8"));
    check("message ping -> pong", pong.type === "pong");
    socket.emitData(clientFrame(0x09, "rfc-ping"));
    await tick();
    const frames5 = wsFrames(socket);
    const last5 = frames5[frames5.length - 1];
    check(
      "RFC ping opcode -> pong frame with the same payload",
      last5 && last5.opcode === 0x0a && last5.payload.toString("utf8") === "rfc-ping",
    );
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "auth", token: "x" })));
    await tick();
    const frames6 = wsFrames(socket);
    const authErr = JSON.parse(frames6[frames6.length - 1].payload.toString("utf8"));
    check(
      "in-band auth message is rejected (auth happens at upgrade)",
      authErr.type === "error" && authErr.data.error === "auth-at-upgrade-only",
    );
    socket.emitData(clientFrame(0x01, "not json{"));
    await tick();
    const frames7 = wsFrames(socket);
    const badJson = JSON.parse(frames7[frames7.length - 1].payload.toString("utf8"));
    check("bad JSON -> error frame, connection stays open", badJson.type === "error" && !socket.ended && !socket.destroyed);
    socket.emitData(clientFrame(0x01, "plain", { masked: false }));
    await tick();
    const frames8 = wsFrames(socket);
    const last8 = frames8[frames8.length - 1];
    check(
      "unmasked frame over the socket -> close frame + end",
      last8 && last8.opcode === 0x08 && last8.payload.readUInt16BE(0) === 1002 && socket.ended,
    );
  }
  {
    const socket = new FakeSocket();
    handler(upgradeReq("/", { "x-api-key": "admin-key" }), socket, Buffer.alloc(0));
    await tick();
    socket.emitData(clientFrame(0x01, JSON.stringify({ type: "mcp", id: 1, tool: "get_working_dir", args: {} })));
    await tick();
    const frames = wsFrames(socket);
    const json = JSON.parse(frames[frames.length - 1].payload.toString("utf8"));
    check(
      "get_working_dir with no bound dir -> mcp_error no-working-dir",
      json.type === "mcp_error" && json.error === "no-working-dir",
    );
  }

  console.log("\npassed=" + passed + " failed=" + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error("FAIL: harness threw: " + (e && e.message ? e.message : String(e)));
  process.exit(1);
});
