// ESM-capable syntax seam for the compiler (Phase K).
// Closes the hole Phase G documented: node:vm new Script compiles
// scripts only, so a file using import/export could not be proven valid
// — it failed with ESM_NOT_VERIFIED. This seam verifies real syntax
// with `node --check` on a temporary file, so ESM is verified, not
// guessed: the text is written to check.mjs when it declares import or
// export, otherwise to check.js, and node parses it for real.
//
// The seam is the only file that touches the host here: it requires
// node:fs/promises, node:os, node:path and node:child_process. The
// compiler core never imports it; the caller builds the checker and
// injects it as checkSyntax, so the core stays free of host imports.
// The temporary directory is removed in a finally block, so a check
// never leaves a file behind — success or failure.
//
// Return shape matches the compiler's checkSyntax contract:
//   { ok: true } on valid syntax;
//   { ok: false, line?, message, code } on failure, where code is
//   ESM_SYNTAX_ERROR for module files and SYNTAX_ERROR otherwise.
// A timeout or a temp-dir failure is also a failure, never a pass.
//
// Limits, documented not hidden:
// - `node --check` parses, it does not resolve imports: a file can pass
//   here and still fail at runtime on a missing module. That is a
//   resolution check, not a syntax check, and it belongs elsewhere.
// - A .js file with top-level await but no import/export is checked as
//   a script, so node rejects the await — the same limit the vm seam
//   has. A file that needs module goal must declare import or export.
"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const CHECK_TIMEOUT_MS = 30000;

// A declaration at the start of a line: `import ...` or `export ...`.
// Dynamic import() is not a declaration, so it does not trigger the
// module goal on its own — a file using only dynamic import is still a
// script, which node --check handles as .js.
const ESM_DECL = /^\s*import\s|^\s*export\s/m;

function extractLine(stderr) {
  const first = String(stderr || "").split("\n")[0] || "";
  const match = /:(\d+)\s*$/.exec(first.trim());
  if (!match) return undefined;
  const line = parseInt(match[1], 10);
  return Number.isFinite(line) && line > 0 ? line : undefined;
}

function extractMessage(stderr, fallback) {
  const text = String(stderr || "");
  const match = /SyntaxError:([^\n]*)/.exec(text);
  if (match) return ("SyntaxError: " + match[1].trim()).slice(0, 200);
  const first = text.split("\n").filter((line) => line.trim().length > 0)[0];
  return (first || fallback).slice(0, 200);
}

async function checkSyntax(text, _relPath) {
  if (typeof text !== "string") {
    return { ok: false, message: "text must be a string" };
  }
  const isEsm = ESM_DECL.test(text);
  const ext = isEsm ? ".mjs" : ".js";
  let dir;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-check-"));
  } catch (error) {
    return {
      ok: false,
      message:
        "cannot create temp dir: " + String((error && error.message) || error).slice(0, 200),
    };
  }
  const file = path.join(dir, "check" + ext);
  try {
    await fs.writeFile(file, text, "utf8");
    await execFileAsync("node", ["--check", file], { timeout: CHECK_TIMEOUT_MS });
    return { ok: true };
  } catch (error) {
    if (error && error.code === "ETIMEDOUT") {
      return { ok: false, message: "syntax check timed out" };
    }
    const stderr = error && typeof error.stderr === "string" ? error.stderr : "";
    return {
      ok: false,
      line: extractLine(stderr),
      message: extractMessage(stderr, "syntax invalid"),
      code: isEsm ? "ESM_SYNTAX_ERROR" : "SYNTAX_ERROR",
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function createNodeCheckSyntax() {
  return checkSyntax;
}

module.exports = { CHECK_TIMEOUT_MS, createNodeCheckSyntax };
