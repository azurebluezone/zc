// Build module — Phase K.
// REFERENCE-ONLY (Phase AR, audit 16 / review F-12): api.js never
// requires this module — no live build drives a plan subtask by
// subtask. It is kept as the reference implementation of plan →
// divide → build (write → test → verify → next, one broken subtask
// stops the build). Wiring it means driving a plan's subtasks through
// it from a mission/build route. Do not assume it runs in the live
// gateway.
// Runs a plan one subtask at a time: write -> test -> verify -> next.
// One broken subtask stops the build; the next subtask never runs on a
// broken build, so a failure cannot cascade into the rest of the plan.
//
// The build module is the last piece of our own working method made into
// code (plan -> divide -> build, with a function test and a UX test per
// step). It wires the three modules that already exist:
//   planner (Phase J) — the gate: no valid plan, no work at all.
//   working-dir manager (Phase E) — the handler writes files through it;
//     the builder never builds a path itself.
//   compiler (Phase G) — the verifier: every file a subtask declares is
//     compiled, and the subtask passes only when every compile passes.
//
// The core does no input/output of its own and has no require calls. The
// work of a subtask is done by the injected runSubtask handler:
//   runSubtask(subtask, { project, workingDir, compiler }) => { files }
// The handler writes its files (through the manager) and returns the
// relative paths it wrote. The builder verifies those files and nothing
// else: a subtask that declares no files fails closed, because there is
// nothing to verify — a build step that writes nothing is not a build
// step. A handler that throws fails the subtask the same way.
//
// The builder never runs subtasks in parallel: the loop awaits each one
// before starting the next, so the order is exactly the plan's order
// (the planner already sorted it) and a stop is a real stop.
//
// What the builder does NOT do: call agents or models (the Phase D
// executor owns that; the builder is the reference the executor calls
// through guardedExecute, and mission itself is untouched here — wiring
// it in is a migration item for the zombiebd repo, like the other Phase D
// items). It does not count agent calls either: the plan's totalBudget /
// ceiling are carried into the report for traceability, but call-budget
// accounting stays in the planner and executor. The builder's own budget
// rule is the stop: a failed subtask spends no later subtask's budget.
"use strict";

class BuildError extends Error {
  constructor(message) {
    super("build: " + message);
    this.name = "BuildError";
  }
}

function fail(message) {
  throw new BuildError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function createBuilder(opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    fail("options must be an object");
  }
  const compiler = opts.compiler;
  if (!compiler || typeof compiler !== "object") fail("a compiler is required");
  if (typeof compiler.compile !== "function") fail("compiler is missing compile");
  const planGate = opts.planGate;
  if (typeof planGate !== "function") fail("a plan gate is required");
  // Optional: passed through to runSubtask so the handler can write.
  const workingDir = opts.workingDir;

  // One entry point. Returns a build report; never throws for a refused
  // plan or a failed subtask — those are report outcomes, not crashes.
  // Only programmer errors (bad project, runSubtask not a function)
  // throw, so a caller cannot mistake them for a build result.
  async function build(plan, project, runSubtask) {
    if (!isNonEmptyString(project)) fail("project must be a non-empty string");
    if (typeof runSubtask !== "function") fail("runSubtask must be a function");
    const total = plan && Array.isArray(plan.subtasks) ? plan.subtasks.length : 0;
    const goal = plan && typeof plan.goal === "string" ? plan.goal : "";
    const totalBudget =
      plan && Number.isInteger(plan.totalBudget) ? plan.totalBudget : 0;
    const ceiling = plan && Number.isInteger(plan.ceiling) ? plan.ceiling : 0;

    function report(ok, stoppedAt, reason, reasons, results) {
      return {
        ok,
        project,
        goal,
        ran: results.length,
        total,
        stoppedAt,
        reason,
        reasons,
        results,
        totalBudget,
        ceiling,
      };
    }

    // The gate first: an invalid plan runs zero subtasks.
    const gate = planGate(plan);
    if (!gate || gate.ok !== true) {
      const reasons =
        gate && Array.isArray(gate.reasons) && gate.reasons.length > 0
          ? gate.reasons
          : ["invalid-plan"];
      return report(false, null, "no-valid-plan", reasons, []);
    }
    // The gate is injected, so do not trust it blindly: a passed gate
    // with no subtasks to run is still not a runnable plan.
    if (!Array.isArray(plan.subtasks) || plan.subtasks.length === 0) {
      return report(false, null, "no-valid-plan", ["empty-plan"], []);
    }

    const results = [];
    for (const subtask of plan.subtasks) {
      let outcome;
      try {
        outcome = await runSubtask(subtask, { project, workingDir, compiler });
      } catch (error) {
        results.push({
          id: subtask.id,
          ok: false,
          phase: "run",
          error: shortError(error),
        });
        return report(false, subtask.id, "run-failed", ["run-failed: " + subtask.id], results);
      }
      if (!outcome || !Array.isArray(outcome.files) || outcome.files.length === 0) {
        results.push({
          id: subtask.id,
          ok: false,
          phase: "verify",
          error: "no-files-declared",
        });
        return report(
          false,
          subtask.id,
          "verify-failed",
          ["no-files-declared: " + subtask.id],
          results,
        );
      }
      const seen = new Set();
      const files = [];
      let badEntry = null;
      for (const entry of outcome.files) {
        if (!isNonEmptyString(entry)) {
          badEntry = entry;
          break;
        }
        if (!seen.has(entry)) {
          seen.add(entry);
          files.push(entry);
        }
      }
      if (badEntry !== null) {
        results.push({
          id: subtask.id,
          ok: false,
          phase: "verify",
          error: "invalid-file-entry",
        });
        return report(
          false,
          subtask.id,
          "verify-failed",
          ["invalid-file-entry: " + subtask.id],
          results,
        );
      }
      // Verify in declared order, one file at a time; the first failure
      // stops the subtask, and the subtask stops the build.
      const checks = [];
      let failed = null;
      for (const relPath of files) {
        const compiled = await compiler.compile(project, relPath);
        checks.push(compiled);
        if (!compiled || compiled.verdict !== "pass") {
          failed = compiled;
          break;
        }
      }
      if (failed) {
        results.push({
          id: subtask.id,
          ok: false,
          phase: "verify",
          file: failed.file,
          errors:
            failed.errors && failed.errors.length > 0
              ? failed.errors
              : ["compile failed: " + failed.file],
          checks,
        });
        return report(
          false,
          subtask.id,
          "verify-failed",
          ["verify-failed: " + subtask.id + " (" + failed.file + ")"],
          results,
        );
      }
      results.push({ id: subtask.id, ok: true, phase: "done", files, checks });
    }
    return report(true, null, null, [], results);
  }

  return { build };
}

module.exports = { BuildError, createBuilder };
