"use strict";

const { exec } = require("node:child_process");
const { workingRoot } = require("../path-guard");

const MAX_TIMEOUT_MS = 30000;
const MAX_BUFFER = 1024 * 1024;

const DENIED_PATTERNS = [
  /(^|[\s;|&])rm\s+(-[a-z]*r[a-z]*\s+)?\/(\s|;|$)/,
  /(^|[\s;|&])mkfs(\.\w+)?\s/,
  /(^|[\s;|&])dd\s+[^\n]*\bof=\/dev\//,
  />\s*\/dev\/sd[a-z]/,
  /\|\s*(sh|bash|zsh)\s*$/,
  /:\(\)\s*\{\s*:\|:\s*&\s*\};:/,
];

function denied(command) {
  const text = String(command || "");
  return DENIED_PATTERNS.some((re) => re.test(text));
}

const TOOL = {
  marker: "ZC_TOOL",
  name: "shell",
  description: "Run a shell command inside the session working directory.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      timeout_ms: { type: "number", description: "Optional timeout, max 30000." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  handler: async function (args, ctx) {
    if (!ctx || ctx.privilegedAllowed !== true) {
      return { ok: false, reason: "privileged-required" };
    }
    const root = workingRoot(ctx);
    if (!root) return { ok: false, reason: "no-working-dir" };
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return { ok: false, reason: "missing-command" };
    if (denied(command)) return { ok: false, reason: "denied-pattern" };
    const timeout = Number.isFinite(args.timeout_ms) && args.timeout_ms > 0
      ? Math.min(Math.floor(args.timeout_ms), MAX_TIMEOUT_MS)
      : MAX_TIMEOUT_MS;
    return new Promise((resolve) => {
      exec(
        command,
        { cwd: root, timeout, maxBuffer: MAX_BUFFER, shell: "/bin/bash" },
        (error, stdout, stderr) => {
          const exitCode = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
          resolve({
            ok: !error,
            result: {
              exit_code: exitCode,
              stdout: String(stdout || "").slice(0, MAX_BUFFER),
              stderr: String(stderr || "").slice(0, MAX_BUFFER),
            },
            ...(error ? { reason: error.killed ? "timeout" : "command-failed" } : {}),
          });
        },
      );
    });
  },
};

module.exports = TOOL;
