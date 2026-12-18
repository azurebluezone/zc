// Phase K tests: build module + ESM syntax seam.
// Static proof (core has no host imports, no Bengali) + factory
// validation + the gate (invalid plan runs zero subtasks) + sequential
// runs (one subtask at a time, stop on first failure, later subtasks
// never spend their budget) + verify step (compile every declared
// file, fail-closed on no files) + the ESM seam (real node --check:
// valid ESM passes where the vm seam said ESM_NOT_VERIFIED) +
// compiler integration (node-check seam as checkSyntax) + full
// integration (real planner + real working-dir manager + real
// compiler + builder: goal -> plan -> build -> report).
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const build = require("./build.js");
const { createNodeCheckSyntax } = require("./node-check-seam.js");
const planning = require("../planning/planning.js");
const router = require("../mission/mission-router.js");
const compiler = require("../compiler/compiler.js");
const { createNodeSyntaxChecker } = require("../compiler/node-syntax-seam.js");
const wd = require("../web/working-dir.js");
const { createNodeFsSeam } = require("../web/node-fs-seam.js");

const BUILD_SRC = fs.readFileSync(path.join(__dirname, "build.js"), "utf8");
const SEAM_SRC = fs.readFileSync(path.join(__dirname, "node-check-seam.js"), "utf8");

const PERSONA_DIR = path.join(__dirname, "..", "..", "lib", "foundation", "personas");
const POOL = fs
  .readdirSync(PERSONA_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(PERSONA_DIR, f), "utf8")));

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  pass += 1;
  console.log("  PASS " + label);
}

function throwsSync(fn, pattern, label) {
  assert.throws(fn, pattern, label);
  pass += 1;
  console.log("  PASS " + label);
}

function sub(id, owner = "qa-tyrant") {
  return {
    id,
    title: "Subtask " + id,
    owner,
    dependsOn: [],
    budget: 3,
    kind: "analysis",
    verify: "evidence",
  };
}

function makePlan(subtasks, overrides = {}) {
  return {
    valid: true,
    goal: overrides.goal || "test goal",
    subtasks,
    totalBudget: subtasks.reduce((sum, t) => sum + (t.budget || 0), 0),
    ceiling: 22,
    agents: [...new Set(subtasks.map((s) => s.owner))],
    combiner: null,
    reasons: [],
  };
}

function makeFakeCompiler(failFiles = {}) {
  const calls = [];
  return {
    calls,
    compile: async (project, relPath) => {
      calls.push(relPath);
      if (failFiles[relPath]) {
        return {
          project,
          file: relPath,
          ok: false,
          verdict: "fail",
          checks: [],
          errors: ["bad file: " + relPath],
          warnings: [],
        };
      }
      return {
        project,
        file: relPath,
        ok: true,
        verdict: "pass",
        checks: [],
        errors: [],
        warnings: [],
      };
    },
  };
}

function passGate() {
  return () => ({ ok: true, reasons: [] });
}

function makeBuilder(fakeCompiler, gate = passGate()) {
  return build.createBuilder({ compiler: fakeCompiler, planGate: gate });
}

async function main() {
  // ── Static proof ────────────────────────────────────────────────────
  ok(!BUILD_SRC.includes("require("), "static: build core has no require calls");
  ok(!/[\u0980-\u09FF]/.test(BUILD_SRC), "static: no Bengali characters in build core");
  ok(!/[\u0980-\u09FF]/.test(SEAM_SRC), "static: no Bengali characters in check seam");

  // ── Factory validation ──────────────────────────────────────────────
  throwsSync(() => build.createBuilder({}), /a compiler is required/, "factory: missing compiler throws");
  throwsSync(
    () => build.createBuilder({ compiler: {}, planGate: passGate() }),
    /compiler is missing compile/,
    "factory: compiler without compile throws",
  );
  throwsSync(
    () => build.createBuilder({ compiler: makeFakeCompiler() }),
    /a plan gate is required/,
    "factory: missing plan gate throws",
  );

  // ── Gate: an invalid plan runs zero subtasks ───────────────────────
  {
    const fake = makeFakeCompiler();
    const builder = makeBuilder(fake, () => ({ ok: false, reasons: ["empty-plan"] }));
    let calls = 0;
    const plan = makePlan([sub("t1")]);
    const report = await builder.build(plan, "shop", async () => {
      calls += 1;
      return { files: ["a.js"] };
    });
    ok(report.ok === false, "gate: invalid plan fails the build");
    eq(report.reason, "no-valid-plan", "gate: refusal reason is no-valid-plan");
    ok(report.reasons.includes("empty-plan"), "gate: refusal carries the planner reasons");
    eq(report.ran, 0, "gate: invalid plan runs zero subtasks");
    eq(calls, 0, "gate: handler is never called for an invalid plan");
    eq(fake.calls.length, 0, "gate: compiler is never called for an invalid plan");
  }
  {
    const builder = makeBuilder(makeFakeCompiler());
    let calls = 0;
    const plan = makePlan([]);
    const report = await builder.build(plan, "shop", async () => {
      calls += 1;
      return { files: ["a.js"] };
    });
    ok(report.ok === false && report.reasons.includes("empty-plan"), "gate: passed gate with no subtasks still refuses");
    eq(calls, 0, "gate: empty plan calls no handler");
  }
  {
    const builder = makeBuilder(makeFakeCompiler(), () => null);
    let calls = 0;
    const report = await builder.build(makePlan([sub("t1")]), "shop", async () => {
      calls += 1;
      return { files: ["a.js"] };
    });
    ok(report.ok === false && report.reason === "no-valid-plan", "gate: a gate returning nothing refuses");
    eq(calls, 0, "gate: null gate calls no handler");
  }

  // ── Sequential run: one subtask at a time ─────────────────────────
  {
    const fake = makeFakeCompiler();
    const builder = makeBuilder(fake);
    const order = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const report = await builder.build(makePlan([sub("t1"), sub("t2"), sub("t3")]), "shop", async (s) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      order.push(s.id);
      concurrent -= 1;
      return { files: [s.id + ".js"] };
    });
    ok(report.ok === true, "run: three passing subtasks build ok");
    eq(report.ran, 3, "run: all three subtasks ran");
    eq(report.total, 3, "run: total is three");
    eq(report.stoppedAt, null, "run: nothing stopped the build");
    eq(order, ["t1", "t2", "t3"], "run: subtasks run in plan order");
    eq(maxConcurrent, 1, "run: never two subtasks at once");
    eq(report.results.map((r) => r.phase), ["done", "done", "done"], "run: every result is done");
    eq(fake.calls, ["t1.js", "t2.js", "t3.js"], "run: every declared file is compiled");
  }
  {
    // Plan order is the builder's order: it does not re-sort.
    const fake = makeFakeCompiler();
    const builder = makeBuilder(fake);
    const order = [];
    const plan = makePlan([
      { ...sub("t2"), dependsOn: ["t1"] },
      sub("t1"),
    ]);
    const report = await builder.build(plan, "shop", async (s) => {
      order.push(s.id);
      return { files: [s.id + ".js"] };
    });
    eq(order, ["t2", "t1"], "run: builder runs the plan's order as given, it does not re-sort");
    ok(report.ok === true, "run: out-of-order plan still builds when every subtask passes");
  }

  // ── Stop on first failure: later subtasks never run ───────────────
  {
    const builder = makeBuilder(makeFakeCompiler());
    const called = [];
    const report = await builder.build(makePlan([sub("t1"), sub("t2"), sub("t3")]), "shop", async (s) => {
      called.push(s.id);
      if (s.id === "t2") throw new Error("agent failed");
      return { files: [s.id + ".js"] };
    });
    ok(report.ok === false, "stop: a throwing handler fails the build");
    eq(report.stoppedAt, "t2", "stop: build stops at the throwing subtask");
    eq(report.reason, "run-failed", "stop: reason is run-failed");
    eq(report.ran, 2, "stop: only the two attempted subtasks are counted");
    eq(called, ["t1", "t2"], "stop: the third subtask never runs after a throw");
    eq(report.results[1].phase, "run", "stop: the failed result names the run phase");
    ok(report.results[1].error.includes("agent failed"), "stop: the result carries the handler error");
  }
  {
    const fake = makeFakeCompiler();
    const builder = makeBuilder(fake);
    const called = [];
    const report = await builder.build(makePlan([sub("t1"), sub("t2"), sub("t3")]), "shop", async (s) => {
      called.push(s.id);
      if (s.id === "t2") return { files: [] };
      return { files: [s.id + ".js"] };
    });
    ok(report.ok === false, "stop: a subtask declaring no files fails the build");
    eq(report.stoppedAt, "t2", "stop: build stops at the file-less subtask");
    eq(report.results[1].error, "no-files-declared", "stop: no-files-declared is fail-closed");
    eq(called, ["t1", "t2"], "stop: no later subtask runs after a file-less subtask");
    eq(fake.calls, ["t1.js"], "stop: the compiler never sees the file-less subtask");
  }
  {
    const builder = makeBuilder(makeFakeCompiler());
    const report = await builder.build(makePlan([sub("t1")]), "shop", async () => {
      return { files: ["a.js", 42] };
    });
    ok(report.ok === false && report.results[0].error === "invalid-file-entry", "stop: a non-string file entry fails closed");
  }
  {
    const fake = makeFakeCompiler({ "bad.js": true });
    const builder = makeBuilder(fake);
    const called = [];
    const report = await builder.build(makePlan([sub("t1"), sub("t2"), sub("t3")]), "shop", async (s) => {
      called.push(s.id);
      if (s.id === "t2") return { files: ["good.js", "bad.js"] };
      return { files: [s.id + ".js"] };
    });
    ok(report.ok === false, "stop: a failing compile fails the build");
    eq(report.stoppedAt, "t2", "stop: build stops at the subtask whose file failed");
    eq(report.results[1].file, "bad.js", "stop: the failed result names the bad file");
    ok(report.results[1].errors.includes("bad file: bad.js"), "stop: the failed result carries the compile errors");
    eq(called, ["t1", "t2"], "stop: the third subtask never runs after a compile failure");
    eq(fake.calls, ["t1.js", "good.js", "bad.js"], "stop: compile stops at the first bad file");
  }
  {
    // Duplicate declarations compile once.
    const fake = makeFakeCompiler();
    const builder = makeBuilder(fake);
    const report = await builder.build(makePlan([sub("t1")]), "shop", async () => {
      return { files: ["a.js", "a.js", "b.js"] };
    });
    ok(report.ok === true, "run: duplicate file declarations still build ok");
    eq(fake.calls, ["a.js", "b.js"], "run: each unique file is compiled once");
    eq(report.results[0].files, ["a.js", "b.js"], "run: the result lists deduped files");
  }
  {
    // The plan's budget numbers ride into the report.
    const builder = makeBuilder(makeFakeCompiler());
    const plan = makePlan([sub("t1"), sub("t2")]);
    const report = await builder.build(plan, "shop", async (s) => ({ files: [s.id + ".js"] }));
    eq(report.totalBudget, 6, "report: totalBudget comes from the plan");
    eq(report.ceiling, 22, "report: ceiling comes from the plan");
    eq(report.goal, "test goal", "report: goal comes from the plan");
  }

  // ── ESM seam: real node --check ───────────────────────────────────
  const check = createNodeCheckSyntax();
  {
    const result = await check('"use strict";\nconst x = 1;\n', "a.js");
    ok(result.ok === true, "seam: valid CommonJS passes node --check");
  }
  {
    const result = await check('import fs from "node:fs";\nexport const x = 1;\n', "a.js");
    ok(result.ok === true, "seam: valid ESM passes node --check (the hole Phase G left open)");
  }
  {
    const result = await check('"use strict";\nconst x = ;\n', "a.js");
    ok(result.ok === false, "seam: broken CommonJS fails");
    eq(result.line, 2, "seam: broken CommonJS reports the real line");
    eq(result.code, "SYNTAX_ERROR", "seam: broken CommonJS code is SYNTAX_ERROR");
    ok(result.message.length > 0, "seam: broken CommonJS carries a message");
  }
  {
    const result = await check('import fs from "node:fs";\nexport const x = ;\n', "a.js");
    ok(result.ok === false, "seam: broken ESM fails");
    eq(result.line, 2, "seam: broken ESM reports the real line");
    eq(result.code, "ESM_SYNTAX_ERROR", "seam: broken ESM code is ESM_SYNTAX_ERROR");
  }
  {
    const result = await check(42, "a.js");
    ok(result.ok === false, "seam: non-string input fails closed");
  }
  {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("zc-check-"));
    await check('"use strict";\nconst x = 1;\n', "a.js");
    const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("zc-check-"));
    eq(after.length, before.length, "seam: the temp dir is removed after a check");
  }

  // ── Compiler integration: the seam as checkSyntax ─────────────────
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-build-"));
  try {
    const manager = wd.createWorkingDirManager({ root, fs: createNodeFsSeam() });
    await manager.createProject({ name: "shop" });
    const esmText = 'import fs from "node:fs";\nexport const x = 1;\n';
    await manager.writeFile("shop", "esm-feature.js", esmText);
    await manager.writeFile("shop", "broken.js", '"use strict";\nconst x = ;\n');

    const vmCompiler = compiler.createCompiler({
      workingDir: manager,
      checkSyntax: createNodeSyntaxChecker(),
    });
    const vmReport = await vmCompiler.compile("shop", "esm-feature.js");
    ok(
      vmReport.ok === false && vmReport.checks.some((c) => c.code === "ESM_NOT_VERIFIED"),
      "integration: the vm seam still says ESM_NOT_VERIFIED (the hole, as control)",
    );

    const checkCompiler = compiler.createCompiler({
      workingDir: manager,
      checkSyntax: createNodeCheckSyntax(),
    });
    const esmReport = await checkCompiler.compile("shop", "esm-feature.js");
    ok(esmReport.ok === true && esmReport.verdict === "pass", "integration: node --check seam compiles valid ESM to pass (hole closed)");
    const brokenReport = await checkCompiler.compile("shop", "broken.js");
    ok(
      brokenReport.ok === false && brokenReport.checks.some((c) => c.line === 2),
      "integration: node --check seam still fails broken JS with the real line",
    );

    // ── Full integration: real planner + manager + compiler + builder
    const planner = planning.createPlanner({
      pool: POOL,
      selectMissionAgents: router.selectMissionAgents,
    });
    const plan = planner.createPlan("fix the security vulnerability and XSS injection");
    ok(plan.valid === true, "integration: a real plan is valid");
    const builder = build.createBuilder({
      compiler: checkCompiler,
      planGate: planner.planGate,
      workingDir: manager,
    });
    const written = [];
    const goodReport = await builder.build(plan, "shop", async (subtask, ctx) => {
      const rel = subtask.id + ".js";
      await ctx.workingDir.writeFile("shop", rel, '"use strict";\nconst answer = "' + subtask.id + '";\n');
      written.push(rel);
      return { files: [rel] };
    });
    ok(goodReport.ok === true, "integration: a real plan builds end to end");
    eq(goodReport.ran, plan.subtasks.length, "integration: every planned subtask ran");
    eq(goodReport.totalBudget, plan.totalBudget, "integration: the report carries the plan budget");

    // UX: a broken last subtask stops the build, and the report says
    // exactly which file broke — the earlier files stay built.
    const plan2 = planner.createPlan("fix the security vulnerability and XSS injection");
    const called = [];
    const badReport = await builder.build(plan2, "shop", async (subtask, ctx) => {
      called.push(subtask.id);
      const rel = "second-" + subtask.id + ".js";
      const text =
        subtask.id === plan2.subtasks[plan2.subtasks.length - 1].id
          ? '"use strict";\nconst broken = ;\n'
          : '"use strict";\nconst answer = "' + subtask.id + '";\n';
      await ctx.workingDir.writeFile("shop", rel, text);
      return { files: [rel] };
    });
    ok(badReport.ok === false, "UX: a broken last subtask fails the build");
    eq(badReport.stoppedAt, plan2.subtasks[plan2.subtasks.length - 1].id, "UX: the build stops at the broken subtask");
    eq(badReport.ran, plan2.subtasks.length, "UX: every subtask up to the broken one ran");
    eq(called.length, plan2.subtasks.length, "UX: no subtask after the broken one exists to run");
    ok(
      badReport.results[badReport.results.length - 1].errors.length > 0,
      "UX: the report tells the writer what is wrong",
    );

    // UX: an invalid plan refuses before any write happens.
    const badPlan = planner.createPlan("");
    let uxCalls = 0;
    const refused = await builder.build(badPlan, "shop", async (subtask, ctx) => {
      uxCalls += 1;
      await ctx.workingDir.writeFile("shop", "never.js", '"use strict";\n');
      return { files: ["never.js"] };
    });
    ok(refused.ok === false && refused.reason === "no-valid-plan", "UX: an invalid plan is refused");
    eq(uxCalls, 0, "UX: a refused plan writes nothing");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log("\nBUILD TESTS: " + pass + " passed, 0 failed");
}

main().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
