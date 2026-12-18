// Production syntax seam for the compiler (Phase G).
// A thin wrapper over node:vm: new Script compiles the text without
// running it, so a syntax error is a real parse failure with a real line
// number — not string matching. The compiler core never imports this file;
// the caller builds the checker and injects it, so the core stays free of
// host imports and testable against a fake checker.
//
// Limits, documented not hidden:
// - Scripts only. new Script compiles CommonJS-style scripts, which is
//   this codebase's convention (every phase module uses "use strict" and
//   module.exports). A file using import/export is NOT reported as a
//   syntax error — that would be a false failure. It is reported as
//   ESM_NOT_VERIFIED: the file may be valid ESM, but this runtime cannot
//   prove it, because vm.SourceTextModule is not available here without
//   the --experimental-vm-modules flag. Unverified is a failure, never a
//   pass. A module-syntax path (e.g. node --check on a .mjs copy) belongs
//   to Phase K's build scope.
// - The filename is passed through so the error stack carries it; the line
//   is read from the first stack line ("file.js:3"), falling back to no
//   line when the stack does not carry one.
"use strict";

const vm = require("node:vm");

const ESM_MESSAGE = /import statement outside a module|Unexpected token 'export'/;

function extractLine(error) {
  const stack = error && typeof error.stack === "string" ? error.stack : "";
  const first = stack.split("\n")[0] || "";
  const match = /:(\d+)$/.exec(first.trim());
  if (!match) return undefined;
  const line = parseInt(match[1], 10);
  return Number.isFinite(line) && line > 0 ? line : undefined;
}

function createNodeSyntaxChecker() {
  function checkSyntax(text, relPath) {
    const filename = typeof relPath === "string" && relPath ? relPath : "file.js";
    try {
      new vm.Script(text, { filename });
      return { ok: true };
    } catch (error) {
      const message = String((error && error.message) || error);
      const line = extractLine(error);
      if (ESM_MESSAGE.test(message)) {
        return {
          ok: false,
          code: "ESM_NOT_VERIFIED",
          line,
          message: "module syntax (import/export) cannot be verified by this checker: " + message,
        };
      }
      return { ok: false, line, message };
    }
  }
  return checkSyntax;
}

module.exports = { createNodeSyntaxChecker };
