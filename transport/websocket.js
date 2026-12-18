"use strict";

// WebSocket transport (Phase U, gap #71) — RFC 6455, zero-dependency.
// No `ws` library: the handshake is node:crypto SHA-1, frames are parsed
// by hand below.
//
// Design (decided from what the repo expects):
// - Upgrade on the gateway HTTP server, paths `/` (the wsMcp helper) and
//   `/ws` (the live-machine e2e). Auth FIRST on the upgrade request
//   (Phase M): no auth -> 401 + destroy, never an anonymous session.
//   The old handler gated only on Origin and let any local client drive
//   `chat` + tools with no auth at all — that is NOT reproduced here.
// - Messages are JSON text frames. `mcp` mirrors the wsMcp contract
//   ({type:"mcp", id, tool, args} -> {type:"mcp_result", id, content}).
//   `chat` mirrors the live e2e ({type:"chat", ...} -> `delta` frames +
//   {type:"response_done", data:{content}}). `ping` -> `pong`. There is
//   no in-band `auth` message: auth happens at upgrade, never after.
// - Working dir is per-connection, never global (the #132 lesson): the
//   upgrade query `?project=<slug>` first, else the authed user's latest
//   registry session with a working dir, else none. `get_working_dir`
//   answers the dir's basename, never an absolute path.
// - Frames: FIN/opcode/mask/length incl. 126/127, fragmentation
//   reassembled, ping/pong/close handled. Client frames MUST be masked;
//   binary frames, unmasked frames, oversized messages (> 1 MiB) and any
//   other protocol violation close the connection (1002/1003/1007/1009).
//   WS runs on the TCP HTTP server only — WS over UDS is out of scope.

const crypto = require("crypto");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_PATHS = ["/", "/ws"];
// One message cap, fail-closed: chat/tool JSON never needs more.
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;

const OPCODE = {
  CONTINUATION: 0x00,
  TEXT: 0x01,
  BINARY: 0x02,
  CLOSE: 0x08,
  PING: 0x09,
  PONG: 0x0a,
};

const CLOSE = {
  NORMAL: 1000,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  INVALID_UTF8: 1007,
  TOO_BIG: 1009,
};

// RFC 6455 §4.2.2: Sec-WebSocket-Accept = base64(sha1(key + GUID)).
function computeAcceptKey(key) {
  return crypto.createHash("sha1").update(String(key) + WS_GUID).digest("base64");
}

// Server frames are never masked. `opcode` carries FIN (0x80 | op).
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(String(payload === undefined ? "" : payload), "utf8");
  let header;
  if (data.length < 126) {
    header = Buffer.from([opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function encodeTextFrame(text) {
  return encodeFrame(0x81, Buffer.from(String(text), "utf8"));
}

function encodeCloseFrame(code, reason) {
  const reasonBuf = Buffer.from(String(reason || ""), "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeFrame(0x88, payload);
}

function isValidUtf8(buf) {
  return Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

// Incremental frame parser. Drives the callbacks; never throws on bad
// input — a protocol violation is reported once via onProtocolError and
// the parser then ignores further bytes. Callbacks:
//   onMessage(text) — one complete UTF-8 text message.
//   onPing(payload Buffer) — caller echoes it as a pong frame.
//   onClose(code, reason) — the peer sent a close frame.
//   onProtocolError(code, reason) — caller closes with that code.
function createFrameParser(callbacks) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;
  let fragmentOpcode = null;
  let stopped = false;

  function fail(code, reason) {
    if (stopped) return;
    stopped = true;
    callbacks.onProtocolError(code, reason);
  }

  function deliver(payload, opcode) {
    if (opcode === OPCODE.BINARY) {
      fail(CLOSE.UNSUPPORTED_DATA, "binary frames not supported");
      return;
    }
    if (!isValidUtf8(payload)) {
      fail(CLOSE.INVALID_UTF8, "text frame is not valid UTF-8");
      return;
    }
    callbacks.onMessage(payload.toString("utf8"));
  }

  function push(chunk) {
    if (stopped) return;
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((first & 0x70) !== 0) {
        fail(CLOSE.PROTOCOL_ERROR, "reserved bits set");
        return;
      }
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      const isControl =
        opcode === OPCODE.CLOSE || opcode === OPCODE.PING || opcode === OPCODE.PONG;
      if (isControl && !fin) {
        fail(CLOSE.PROTOCOL_ERROR, "fragmented control frame");
        return;
      }
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          fail(CLOSE.TOO_BIG, "frame length overflows");
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (isControl && length > 125) {
        fail(CLOSE.PROTOCOL_ERROR, "control frame too large");
        return;
      }
      if (!isControl && length > MAX_WS_MESSAGE_BYTES) {
        fail(CLOSE.TOO_BIG, "frame exceeds max message size");
        return;
      }
      // RFC 6455 §5.1: every frame a client sends MUST be masked.
      if (!masked) {
        fail(CLOSE.PROTOCOL_ERROR, "unmasked client frame");
        return;
      }
      if (buffer.length < offset + 4) return;
      const mask = buffer.subarray(offset, offset + 4);
      offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + length);

      if (opcode === OPCODE.CONTINUATION) {
        if (fragmentOpcode === null) {
          fail(CLOSE.PROTOCOL_ERROR, "continuation without a message");
          return;
        }
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_WS_MESSAGE_BYTES) {
          fail(CLOSE.TOO_BIG, "message exceeds max message size");
          return;
        }
        fragments.push(payload);
        if (fin) {
          const complete = Buffer.concat(fragments);
          const op = fragmentOpcode;
          fragments = [];
          fragmentBytes = 0;
          fragmentOpcode = null;
          deliver(complete, op);
          if (stopped) return;
        }
        continue;
      }
      if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
        if (fragmentOpcode !== null) {
          fail(CLOSE.PROTOCOL_ERROR, "new data frame before previous finished");
          return;
        }
        if (!fin) {
          fragmentOpcode = opcode;
          fragments = [payload];
          fragmentBytes = payload.length;
          continue;
        }
        deliver(payload, opcode);
        if (stopped) return;
        continue;
      }
      if (opcode === OPCODE.CLOSE) {
        if (payload.length === 1) {
          fail(CLOSE.PROTOCOL_ERROR, "close frame with a 1-byte body");
          return;
        }
        let code = 1005;
        let reason = "";
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString("utf8");
        }
        stopped = true;
        callbacks.onClose(code, reason);
        return;
      }
      if (opcode === OPCODE.PING) {
        callbacks.onPing(payload);
        continue;
      }
      if (opcode === OPCODE.PONG) {
        continue;
      }
      fail(CLOSE.PROTOCOL_ERROR, "unknown opcode " + opcode);
      return;
    }
  }

  return { push };
}

// The upgrade handler factory. `deps` is injected so the wire protocol
// stays testable without the gateway:
//   authenticate(headers) -> {ok, user, reason} (Phase M).
//   resolveWorkingDir(user, slug) -> Promise<string|null>.
//   executeMcpTool(workingDir, tool, args) -> Promise<{content}|{error}>.
//   streamChat(msg, user, onDelta) -> Promise<{ok, answer, agentId,
//     model, verification}|{ok:false, error}>.
function createWebSocketUpgradeHandler(deps) {
  const authenticate = deps.authenticate;
  const resolveWorkingDir = deps.resolveWorkingDir;
  const executeMcpTool = deps.executeMcpTool;
  const streamChat = deps.streamChat;

  return function handleUpgrade(req, socket, head) {
    (async () => {
      const deny = (status) => {
        // end() (not write + destroy): the status line must reach the
        // client before the socket closes, or the client sees only EOF.
        try {
          socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } catch (_) {
          try {
            socket.destroy();
          } catch (_) {}
        }
      };
      let url = null;
      try {
        url = new URL(req.url || "/", "http://127.0.0.1");
      } catch (_) {
        deny("400 Bad Request");
        return;
      }
      if (WS_PATHS.indexOf(url.pathname) === -1) {
        deny("404 Not Found");
        return;
      }
      // Auth first: an unauthenticated upgrade is rejected, never an
      // anonymous session. Any authed role may upgrade — chat and the
      // safe tools are user-level; file-write tools are not wired here.
      let authed = null;
      try {
        authed = authenticate(req.headers || {});
      } catch (_) {
        authed = null;
      }
      if (!authed || !authed.ok || !authed.user) {
        deny("401 Unauthorized");
        return;
      }
      const user = authed.user;
      const upgrade = String(req.headers.upgrade || "").toLowerCase();
      const connection = String(req.headers.connection || "").toLowerCase();
      const key = req.headers["sec-websocket-key"];
      const version = req.headers["sec-websocket-version"];
      if (
        upgrade !== "websocket" ||
        connection.indexOf("upgrade") === -1 ||
        !key ||
        typeof key !== "string" ||
        version !== "13"
      ) {
        deny("400 Bad Request");
        return;
      }
      let workingDir = null;
      try {
        workingDir = await resolveWorkingDir(user, url.searchParams.get("project"));
      } catch (_) {
        workingDir = null;
      }
      try {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
            computeAcceptKey(key) +
            "\r\n\r\n",
        );
      } catch (_) {
        try {
          socket.destroy();
        } catch (_) {}
        return;
      }

      let closed = false;
      const sendText = (text) => {
        if (closed) return;
        try {
          socket.write(encodeTextFrame(text));
        } catch (_) {}
      };
      const closeWith = (code, reason) => {
        if (closed) return;
        closed = true;
        try {
          socket.write(encodeCloseFrame(code, reason));
        } catch (_) {}
        try {
          socket.end();
        } catch (_) {}
      };
      // Messages run one at a time, in arrival order, so two chat
      // streams can never interleave their deltas.
      let queue = Promise.resolve();
      const handleMessage = async (text) => {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch (_) {
          sendText(JSON.stringify({ type: "error", data: { error: "invalid JSON" } }));
          return;
        }
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          sendText(
            JSON.stringify({ type: "error", data: { error: "message must be a JSON object" } }),
          );
          return;
        }
        if (data.type === "mcp") {
          const tool = typeof data.tool === "string" ? data.tool : "";
          const args =
            data.args && typeof data.args === "object" && !Array.isArray(data.args)
              ? data.args
              : {};
          const id = data.id === undefined ? null : data.id;
          let out;
          try {
            out = await executeMcpTool(workingDir, tool, args);
          } catch (_) {
            out = { error: "tool-failed" };
          }
          if (out && !out.error && Array.isArray(out.content)) {
            sendText(JSON.stringify({ type: "mcp_result", id, content: out.content }));
          } else {
            sendText(
              JSON.stringify({
                type: "mcp_error",
                id,
                error: (out && out.error) || "tool-failed",
              }),
            );
          }
          return;
        }
        if (data.type === "chat" || data.type === "question") {
          const id = data.id === undefined ? null : data.id;
          let result;
          try {
            result = await streamChat(data, user, (token) => {
              sendText(JSON.stringify({ type: "delta", id, delta: token }));
            });
          } catch (_) {
            result = { ok: false, error: "chat-failed" };
          }
          if (result && result.ok) {
            sendText(
              JSON.stringify({
                type: "response_done",
                id,
                data: { content: result.answer },
                agentId: result.agentId || null,
                model: result.model || null,
                verification: result.verification || null,
              }),
            );
          } else {
            sendText(
              JSON.stringify({
                type: "error",
                id,
                error: (result && result.error) || "chat-failed",
              }),
            );
          }
          return;
        }
        if (data.type === "ping") {
          sendText(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
          return;
        }
        if (data.type === "auth") {
          // Auth happens at upgrade, never as a message.
          sendText(JSON.stringify({ type: "error", data: { error: "auth-at-upgrade-only" } }));
          return;
        }
        sendText(
          JSON.stringify({ type: "error", data: { error: "Unknown type: " + String(data.type) } }),
        );
      };
      const parser = createFrameParser({
        onMessage: (text) => {
          queue = queue.then(() => handleMessage(text)).catch(() => {});
        },
        onPing: (payload) => {
          if (closed) return;
          try {
            socket.write(encodeFrame(0x8a, payload));
          } catch (_) {}
        },
        onClose: () => {
          closeWith(CLOSE.NORMAL, "");
        },
        onProtocolError: (code, reason) => {
          closeWith(code, reason);
        },
      });
      socket.on("data", (chunk) => {
        try {
          parser.push(chunk);
        } catch (_) {
          closeWith(CLOSE.PROTOCOL_ERROR, "parser failed");
        }
      });
      socket.on("error", () => {
        closed = true;
        try {
          socket.destroy();
        } catch (_) {}
      });
      // An upgraded socket is detached from the HTTP server: when the
      // peer goes away Node fires "end" but never "close", so the
      // socket — and the adapter's registry entry for it — leak, and
      // server.close() waits for it forever (Phase AE: found by the
      // transport adapter's connection registry; a minimal 101-only
      // handler reproduces it, destroy-on-end fixes it). Destroy on
      // "end" so the close is real.
      socket.on("end", () => {
        try {
          socket.destroy();
        } catch (_) {}
      });
      socket.on("close", () => {
        closed = true;
      });
      // Bytes the HTTP layer already read (a frame pipelined with the
      // upgrade) belong to the parser, not to the void.
      if (head && head.length) {
        try {
          parser.push(head);
        } catch (_) {
          closeWith(CLOSE.PROTOCOL_ERROR, "parser failed");
        }
      }
    })().catch(() => {
      try {
        socket.destroy();
      } catch (_) {}
    });
  };
}

module.exports = {
  WS_PATHS,
  MAX_WS_MESSAGE_BYTES,
  computeAcceptKey,
  encodeFrame,
  encodeTextFrame,
  encodeCloseFrame,
  createFrameParser,
  createWebSocketUpgradeHandler,
};
