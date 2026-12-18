"use strict";

// modules/multipart.js — zero-dependency multipart/form-data parsing.
//
// One job: split a bounded request body on its boundary into text fields
// and file parts, without ever interpreting a file's bytes as text. The
// caller owns the size cap (readRawBodyBuffer enforces MAX_BODY_SIZE);
// this module only enforces shape: a part count cap, one file part at
// most per call site (the caller picks which part it wants), and header
// parsing that never throws on malformed input.
//
// A part is {field, filename, mime, data: Buffer} for files and
// {field, value: string} for text fields. Filenames are returned as
// sent; the caller sanitizes them (chat-upload.sanitizeName) before
// any filesystem use.

const MAX_PARTS = 16;

class MultipartError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "MultipartError";
    this.code = code;
    this.status = status || 400;
  }
}

function parseBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ""));
  const value = m ? (m[1] || m[2] || "").trim() : "";
  return value || null;
}

function parsePartHeaders(head) {
  const out = { field: "", filename: null, mime: "" };
  for (const line of String(head).split("\r\n")) {
    const [name, ...rest] = line.split(":");
    if (!name || !rest.length) continue;
    const value = rest.join(":").trim();
    const lower = name.trim().toLowerCase();
    if (lower === "content-disposition") {
      const field = /name="([^"]*)"/.exec(value);
      if (field) out.field = field[1];
      const file = /filename="([^"]*)"/.exec(value);
      if (file) out.filename = file[1];
    } else if (lower === "content-type") {
      out.mime = value.split(";")[0].trim().toLowerCase();
    }
  }
  return out;
}

// Split body on the boundary. Binary-safe: every operation is on the
// Buffer, never on a decoded string, so a file's bytes survive intact.
function parseMultipart(body, boundary) {
  if (!Buffer.isBuffer(body)) {
    throw new MultipartError("MULTIPART_BODY", "multipart body must be a Buffer", 400);
  }
  if (!boundary || typeof boundary !== "string") {
    throw new MultipartError("MULTIPART_BOUNDARY", "multipart boundary is required", 400);
  }
  const delim = Buffer.from("--" + boundary);
  const fields = {};
  const files = [];
  let start = 0;
  let parts = 0;
  for (;;) {
    const at = body.indexOf(delim, start);
    if (at === -1) break;
    const after = at + delim.length;
    // The closing delimiter ends with "--"; anything else starts a part.
    if (body[after] === 0x2d && body[after + 1] === 0x2d) break;
    // Skip the CRLF after the delimiter (or a lone LF).
    let pos = after;
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    else if (body[pos] === 0x0a) pos += 1;
    const headEnd = body.indexOf("\r\n\r\n", pos);
    if (headEnd === -1) break;
    const head = body.subarray(pos, headEnd).toString("utf8");
    const dataStart = headEnd + 4;
    const next = body.indexOf(delim, dataStart);
    if (next === -1) break;
    // The part's bytes end at the CRLF before the next delimiter.
    let dataEnd = next;
    if (body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (body[dataEnd - 1] === 0x0a) dataEnd -= 1;
    const meta = parsePartHeaders(head);
    if (!meta.field) throw new MultipartError("MULTIPART_FIELD", "multipart part has no field name", 400);
    parts += 1;
    if (parts > MAX_PARTS) {
      throw new MultipartError("MULTIPART_TOO_MANY", "too many multipart parts", 400);
    }
    if (meta.filename !== null) {
      files.push({
        field: meta.field,
        filename: meta.filename,
        mime: meta.mime || "application/octet-stream",
        data: Buffer.from(body.subarray(dataStart, dataEnd)),
      });
    } else {
      fields[meta.field] = body.subarray(dataStart, dataEnd).toString("utf8");
    }
    start = next;
  }
  if (!parts) throw new MultipartError("MULTIPART_EMPTY", "multipart body has no parts", 400);
  return { fields, files };
}

module.exports = { MultipartError, MAX_PARTS, parseBoundary, parseMultipart };
