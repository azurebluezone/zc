// Compiler — Phase G.
// REFERENCE-ONLY (Phase AR, audit 16 / review F-04): api.js never
// requires this module — the live gateway never compiles a written file.
// It is kept as the reference implementation of write → compile/check
// → report. Wiring it means calling compileFile from a write path
// (e.g. the /api/connect write_file branch) with the working-dir
// manager and the node-syntax-seam checker injected. Do not assume it
// runs in the live gateway.
// write → compile/check → report. A written file is never "done" until the
// compiler has verified it and said so in a structured report. The compiler
// checks one file and reports; orchestrating a multi-file build belongs to
// Phase K (build module), not here.
//
// The core does no input/output of its own and has no require calls. It
// takes three injected dependencies:
//   workingDir  — a Phase E working-dir manager; only readFile is used, so
//                 every path check (slug, realpath walk, symlink refusal)
//                 is the manager's, not a second copy here.
//   checkSyntax — (text, relPath) => { ok, line?, message?, code? }.
//                 The production seam (node-syntax-seam.js) wraps
//                 node:vm new Script: real syntax validation, not
//                 string matching. The core never sees node:vm.
//   validateSkill — (text, fileName) => canonical skill, or throws.
//                 The Phase F parser (parseSkillText). Optional: when it
//                 is not given, skill files fail closed with
//                 "no skill validator configured" instead of passing.
//
// Checks, in order: read (through the manager), size (16 MB hard ceiling
// from the audit's syllabus ceiling, warning above 8 MB), then one
// type check by file extension. A file with no applicable checker is a
// failure ("unsupported file type"), never a pass. A failed error-severity
// check blocks the verdict; a failed warning does not.
//
// What the compiler does NOT do: write files (the caller writes through
// the manager, then compiles); Bengali / hidden-character scanning — that
// is the repo-wide hidden-char guard's job, not duplicated here;
// ESM module syntax — node:vm new Script compiles scripts only, and
// vm.SourceTextModule is not available in this runtime without a flag, so
// a file using import/export fails with code ESM_NOT_VERIFIED: not
// verified, not a false syntax error, and never a pass. Closing that hole
// (e.g. node --check on a .mjs copy) belongs to Phase K's build scope.
"use strict";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const WARN_FILE_BYTES = 8 * 1024 * 1024;
const SKILL_DIR_PREFIX = "skills/";

class CompilerError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "CompilerError";
    this.code = "ZC_COMPILER";
  }
}

function fail(message) {
  throw new CompilerError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

function baseName(relPath) {
  const parts = relPath.split("/");
  return parts.length ? parts[parts.length - 1] : "";
}

function fileExtension(relPath) {
  const base = baseName(relPath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

function isSkillPath(relPath) {
  return relPath.toLowerCase().startsWith(SKILL_DIR_PREFIX)
    && fileExtension(relPath) === "md";
}

function createCompiler(options) {
  const opts = options || {};
  const workingDir = opts.workingDir;
  if (!workingDir || typeof workingDir !== "object") {
    fail("a working-dir manager is required");
  }
  if (typeof workingDir.readFile !== "function") {
    fail("working-dir manager is missing readFile");
  }
  const checkSyntax = opts.checkSyntax;
  if (typeof checkSyntax !== "function") {
    fail("a syntax checker is required");
  }
  const validateSkill = opts.validateSkill;
  if (validateSkill !== undefined && typeof validateSkill !== "function") {
    fail("validateSkill must be a function");
  }

  function check(name, ok, severity, message, extra) {
    const entry = { name, ok, severity, message };
    if (extra && typeof extra.line === "number") entry.line = extra.line;
    if (extra && typeof extra.code === "string") entry.code = extra.code;
    return entry;
  }

  function finish(project, relPath, checks) {
    const errors = [];
    const warnings = [];
    let blocked = false;
    for (const entry of checks) {
      if (!entry.ok && entry.severity === "error") {
        blocked = true;
        errors.push(entry.message);
      } else if (!entry.ok) {
        warnings.push(entry.message);
      }
    }
    const ok = checks.length > 0 && !blocked;
    return {
      project,
      file: relPath,
      ok,
      verdict: ok ? "pass" : "fail",
      checks,
      errors,
      warnings,
    };
  }

  // Reads the file through the manager and runs the real checks. Never
  // throws for file or content problems: those become a failed report.
  // Only programmer errors (non-string arguments) throw.
  async function compile(project, relPath) {
    if (typeof project !== "string") fail("project must be a string");
    if (typeof relPath !== "string" || !relPath) {
      fail("relPath must be a non-empty string");
    }
    const checks = [];
    let content;
    try {
      content = await workingDir.readFile(project, relPath);
    } catch (error) {
      checks.push(check(
        "read", false, "error",
        "cannot read file: " + shortError(error),
      ));
      return finish(project, relPath, checks);
    }
    if (typeof content !== "string") {
      checks.push(check(
        "read", false, "error",
        "cannot read file: unreadable content",
      ));
      return finish(project, relPath, checks);
    }
    const bytes = byteLength(content);
    checks.push(check("read", true, "error", "read " + bytes + " bytes"));
    if (bytes > MAX_FILE_BYTES) {
      checks.push(check(
        "size", false, "error",
        "file too large: " + bytes + " bytes, max " + MAX_FILE_BYTES,
      ));
      return finish(project, relPath, checks);
    }
    if (bytes > WARN_FILE_BYTES) {
      checks.push(check(
        "size", false, "warning",
        "file is large: " + bytes + " bytes (max " + MAX_FILE_BYTES + ")",
      ));
    } else {
      checks.push(check("size", true, "error", bytes + " bytes"));
    }

    const ext = fileExtension(relPath);
    if (ext === "js") {
      let result;
      try {
        result = await checkSyntax(content, relPath);
      } catch (error) {
        checks.push(check(
          "syntax", false, "error",
          "syntax checker failed: " + shortError(error),
        ));
        return finish(project, relPath, checks);
      }
      if (!result || typeof result !== "object") {
        checks.push(check(
          "syntax", false, "error",
          "syntax checker returned no result",
        ));
        return finish(project, relPath, checks);
      }
      if (result.ok) {
        checks.push(check("syntax", true, "error", "syntax valid"));
      } else {
        const extra = {};
        if (typeof result.line === "number") extra.line = result.line;
        if (typeof result.code === "string") extra.code = result.code;
        checks.push(check(
          "syntax", false, "error",
          result.message ? String(result.message).slice(0, 200) : "syntax invalid",
          extra,
        ));
      }
      return finish(project, relPath, checks);
    }

    if (isSkillPath(relPath)) {
      if (typeof validateSkill !== "function") {
        checks.push(check(
          "skill", false, "error",
          "no skill validator configured",
        ));
        return finish(project, relPath, checks);
      }
      try {
        const skill = validateSkill(content, baseName(relPath));
        checks.push(check(
          "skill", true, "error",
          "skill '" + skill.name + "' v" + skill.version + " valid",
        ));
      } catch (error) {
        checks.push(check(
          "skill", false, "error",
          "invalid skill: " + shortError(error),
        ));
      }
      return finish(project, relPath, checks);
    }

    checks.push(check(
      "type", false, "error",
      ext
        ? "unsupported file type: ." + ext + " — no checker for this type"
        : "unsupported file type: no extension — no checker for this type",
    ));
    return finish(project, relPath, checks);
  }

  return { compile };
}

module.exports = {
  MAX_FILE_BYTES,
  WARN_FILE_BYTES,
  SKILL_DIR_PREFIX,
  CompilerError,
  createCompiler,
};
