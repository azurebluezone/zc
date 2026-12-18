// Phase G tests: compiler — write → compile/check → report.
// Static proof (no host imports in the core; the seam alone touches
// node:vm) + function tests against a fake manager/seam + integration
// tests on a real temp root with the real manager, real vm seam, and the
// real Phase F skill validator + UX tests for the write → compile →
// report pipeline: "done" is only honest when the report says pass.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const compiler = require("./compiler.js");
const { createNodeSyntaxChecker } = require("./node-syntax-seam.js");
const wd = require("../web/working-dir.js");
const { createNodeFsSeam } = require("../web/node-fs-seam.js");
const skills = require("../skills/skills.js");

const SRC = fs.readFileSync(path.join(__dirname, "compiler.js"), "utf8");
const SEAM_SRC = fs.readFileSync(path.join(__dirname, "node-syntax-seam.js"), "utf8");

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function isCompilerError(error) {
  return error && error.code === "ZC_COMPILER";
}

// Fake manager backed by a Map. "ghost" simulates a manager refusal
// (unknown project / boundary) instead of a missing file.
function makeFakeManager(files) {
  const store = new Map(Object.entries(files || {}));
  return {
    readFile: async (project, rel) => {
      if (project === "ghost") {
        const error = new Error("unknown project: ghost");
        error.code = "ZC_WORKING_DIR";
        throw error;
      }
      const key = project + "/" + rel;
      if (!store.has(key)) {
        const error = new Error("ENOENT: no such file or directory, " + rel);
        error.code = "ENOENT";
        throw error;
      }
      return store.get(key);
    },
  };
}

function makeCompiler(files, checker, validator) {
  return compiler.createCompiler({
    workingDir: makeFakeManager(files),
    checkSyntax: checker || (async () => ({ ok: true })),
    validateSkill: validator,
  });
}

const VALID_SKILL =
  "---\nname: demo-skill\ndescription: A demo skill\nversion: 1.0.0\n---\n# Demo\nDo the thing.\n";

async function main() {
  // ── Static: the core has no host imports ───────────────────────────
  ok(!SRC.includes("require("), "static: compiler core has no require calls");
  ok(SEAM_SRC.includes('require("node:vm")'), "static: syntax seam is the only host import (node:vm)");

  // ── Construction fails closed ──────────────────────────────────────
  assert.throws(
    () => compiler.createCompiler({}),
    isCompilerError,
    "missing working-dir manager throws",
  );
  pass += 1;
  console.log("  PASS missing working-dir manager throws");
  assert.throws(
    () => compiler.createCompiler({ workingDir: {}, checkSyntax: async () => ({ ok: true }) }),
    /readFile/,
    "manager without readFile throws",
  );
  pass += 1;
  console.log("  PASS manager without readFile throws");
  assert.throws(
    () => compiler.createCompiler({ workingDir: makeFakeManager({}) }),
    /syntax checker/,
    "missing syntax checker throws",
  );
  pass += 1;
  console.log("  PASS missing syntax checker throws");
  assert.throws(
    () => compiler.createCompiler({
      workingDir: makeFakeManager({}),
      checkSyntax: async () => ({ ok: true }),
      validateSkill: "not-a-function",
    }),
    /validateSkill/,
    "non-function validateSkill throws",
  );
  pass += 1;
  console.log("  PASS non-function validateSkill throws");

  // ── Valid .js: full pass ───────────────────────────────────────────
  let c = makeCompiler({ "shop/app.js": '"use strict";\nconst x = 1;\n' });
  let report = await c.compile("shop", "app.js");
  ok(report.ok === true, "valid js: report ok");
  ok(report.verdict === "pass", "valid js: verdict pass");
  ok(report.checks.length === 3, "valid js: three checks ran (read, size, syntax)");
  ok(report.checks.every((entry) => entry.ok), "valid js: every check passed");
  ok(report.errors.length === 0 && report.warnings.length === 0, "valid js: no errors or warnings");
  ok(report.project === "shop" && report.file === "app.js", "valid js: report names project and file");

  // ── Syntax failure carries the real line ───────────────────────────
  c = makeCompiler(
    { "shop/bad.js": "const a = 1;\n" },
    async () => ({ ok: false, line: 3, message: "Unexpected token ';'" }),
  );
  report = await c.compile("shop", "bad.js");
  ok(report.ok === false, "syntax fail: report not ok");
  ok(report.verdict === "fail", "syntax fail: verdict fail");
  const syntaxCheck = report.checks.find((entry) => entry.name === "syntax");
  ok(syntaxCheck && !syntaxCheck.ok && syntaxCheck.line === 3, "syntax fail: line number preserved");
  ok(report.errors.length === 1 && /Unexpected token/.test(report.errors[0]), "syntax fail: error message in report");

  // ── A throwing seam becomes a failed check, not a thrown report ────
  c = makeCompiler({ "shop/x.js": "const x = 1;\n" }, async () => {
    throw new Error("vm crashed");
  });
  report = await c.compile("shop", "x.js");
  ok(report.ok === false, "throwing seam: report not ok");
  ok(/syntax checker failed/.test(report.errors[0]), "throwing seam: failure recorded as a check");

  // ── A seam returning no result fails closed ────────────────────────
  c = makeCompiler({ "shop/x.js": "const x = 1;\n" }, async () => null);
  report = await c.compile("shop", "x.js");
  ok(report.ok === false, "empty seam result: report not ok");
  ok(/no result/.test(report.errors[0]), "empty seam result: failure recorded");

  // ── ESM code keeps its distinct code ───────────────────────────────
  c = makeCompiler(
    { "shop/mod.js": "import x from 'y';\n" },
    async () => ({ ok: false, code: "ESM_NOT_VERIFIED", message: "module syntax cannot be verified" }),
  );
  report = await c.compile("shop", "mod.js");
  ok(report.ok === false, "ESM: report not ok (unverified is a failure)");
  const esmCheck = report.checks.find((entry) => entry.name === "syntax");
  ok(esmCheck && esmCheck.code === "ESM_NOT_VERIFIED", "ESM: distinct code preserved, not a false syntax error");

  // ── Unsupported types fail, never pass ─────────────────────────────
  for (const rel of ["data.json", "notes.txt", "README.md", "Makefile", ".gitignore", "skills"]) {
    c = makeCompiler({ ["shop/" + rel]: "anything" });
    report = await c.compile("shop", rel);
    ok(report.ok === false, "unsupported type fails: " + rel);
    const typeCheck = report.checks.find((entry) => entry.name === "type");
    ok(typeCheck && !typeCheck.ok && /unsupported file type/.test(typeCheck.message), "unsupported type check recorded: " + rel);
    ok(report.checks.length >= 1, "unsupported type: at least one check ran (nothing verified is a failure)");
  }

  // ── Skill files reuse the Phase F validator ────────────────────────
  const fakeValidator = (text, fileName) => skills.parseSkillText(text, fileName);
  c = makeCompiler({ "shop/skills/demo-skill.md": VALID_SKILL }, undefined, fakeValidator);
  report = await c.compile("shop", "skills/demo-skill.md");
  ok(report.ok === true, "valid skill: report ok");
  ok(/demo-skill.*1\.0\.0/.test(report.checks.find((e) => e.name === "skill").message), "valid skill: check names skill and version");
  c = makeCompiler(
    { "shop/skills/bad.md": "no frontmatter here\n" },
    undefined,
    fakeValidator,
  );
  report = await c.compile("shop", "skills/bad.md");
  ok(report.ok === false, "invalid skill: report not ok");
  ok(/invalid skill/.test(report.errors[0]), "invalid skill: validator message recorded");
  // Nested skill path is still a skill file.
  c = makeCompiler({ "shop/skills/sub/demo-skill.md": VALID_SKILL }, undefined, fakeValidator);
  report = await c.compile("shop", "skills/sub/demo-skill.md");
  ok(report.ok === true, "nested skills/ path still checked as a skill");
  // Uppercase extension is still a skill file.
  c = makeCompiler({ "shop/skills/demo-skill.MD": VALID_SKILL }, undefined, fakeValidator);
  report = await c.compile("shop", "skills/demo-skill.MD");
  ok(report.ok === true, "uppercase .MD under skills/ still checked as a skill");
  // No validator configured: skill files fail closed, never pass.
  c = makeCompiler({ "shop/skills/demo-skill.md": VALID_SKILL });
  report = await c.compile("shop", "skills/demo-skill.md");
  ok(report.ok === false, "no validator: skill file fails closed");
  ok(/no skill validator configured/.test(report.errors[0]), "no validator: reason recorded");

  // ── Read failures become a failed report ───────────────────────────
  c = makeCompiler({});
  report = await c.compile("shop", "missing.js");
  ok(report.ok === false, "missing file: report not ok");
  ok(report.checks.length === 1 && report.checks[0].name === "read", "missing file: only the read check ran");
  ok(/cannot read file/.test(report.errors[0]), "missing file: reason recorded");
  report = await c.compile("ghost", "app.js");
  ok(report.ok === false, "manager refusal: report not ok");
  ok(/unknown project/.test(report.errors[0]), "manager refusal: manager message preserved");
  const nullManager = {
    readFile: async () => null,
  };
  c = compiler.createCompiler({ workingDir: nullManager, checkSyntax: async () => ({ ok: true }) });
  report = await c.compile("shop", "app.js");
  ok(report.ok === false && /unreadable content/.test(report.errors[0]), "non-string content: read check fails");

  // ── Size: hard ceiling blocks, warning does not ────────────────────
  c = makeCompiler({ "shop/big.js": "x".repeat(17 * 1024 * 1024) });
  report = await c.compile("shop", "big.js");
  ok(report.ok === false, "over 16 MB: report not ok");
  ok(report.checks.find((e) => e.name === "size" && !e.ok && e.severity === "error"), "over 16 MB: size error blocks");
  ok(!report.checks.some((e) => e.name === "syntax"), "over 16 MB: no syntax check runs after a size failure");
  c = makeCompiler({ "shop/large.js": '"use strict";\n' + "x".repeat(9 * 1024 * 1024) });
  report = await c.compile("shop", "large.js");
  ok(report.ok === true, "9 MB valid js: warning does not block the verdict");
  ok(report.warnings.length === 1 && /large/.test(report.warnings[0]), "9 MB valid js: warning recorded");

  // ── Empty .js is a valid (empty) program ───────────────────────────
  c = makeCompiler({ "shop/empty.js": "" });
  report = await c.compile("shop", "empty.js");
  ok(report.ok === true, "empty js: compiles as an empty program");

  // ── Programmer errors throw, file problems do not ──────────────────
  c = makeCompiler({});
  await assert.rejects(() => c.compile(42, "app.js"), isCompilerError, "non-string project throws");
  pass += 1;
  console.log("  PASS non-string project throws");
  await assert.rejects(() => c.compile("shop", ""), isCompilerError, "empty relPath throws");
  pass += 1;
  console.log("  PASS empty relPath throws");

  // ── Real seam, direct ──────────────────────────────────────────────
  const realCheck = createNodeSyntaxChecker();
  let result = realCheck('"use strict";\nconst x = 1;\n', "app.js");
  ok(result.ok === true, "real seam: valid js passes");
  result = realCheck("const a = 1;\nconst b = 2;\nconst c = ;\n", "proj/app.js");
  ok(result.ok === false && result.line === 3, "real seam: broken js fails with the real line");
  ok(/Unexpected token/.test(result.message), "real seam: real vm message preserved");
  result = realCheck('import x from "y";\n', "proj/mod.js");
  ok(result.ok === false && result.code === "ESM_NOT_VERIFIED", "real seam: ESM is not-verified, not a false syntax error");
  ok(result.line === 1, "real seam: ESM failure still carries a line");
  result = realCheck("const x = ;", "app.js");
  ok(result.ok === false && result.line === 1, "real seam: single-line error reports line 1");

  // ── Integration: real manager + real seam + real skill validator ───
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-compiler-"));
  try {
    const mgr = wd.createWorkingDirManager({ root, fs: createNodeFsSeam() });
    const comp = compiler.createCompiler({
      workingDir: mgr,
      checkSyntax: createNodeSyntaxChecker(),
      validateSkill: (text, fileName) => skills.parseSkillText(text, fileName),
    });
    await mgr.createProject({ name: "shop" });
    await mgr.writeFile("shop", "app.js", '"use strict";\nmodule.exports = { ok: true };\n');
    report = await comp.compile("shop", "app.js");
    ok(report.ok === true, "integration: real valid js passes");
    await mgr.writeFile("shop", "bad.js", "const a = 1;\nconst b = 2;\nconst c = ;\n");
    report = await comp.compile("shop", "bad.js");
    ok(report.ok === false, "integration: real broken js fails");
    ok(report.checks.find((e) => e.name === "syntax").line === 3, "integration: real broken js reports line 3");
    await mgr.writeFile("shop", "mod.js", 'import x from "node:fs";\n');
    report = await comp.compile("shop", "mod.js");
    ok(report.ok === false && report.checks.find((e) => e.name === "syntax").code === "ESM_NOT_VERIFIED", "integration: real ESM file is not-verified");
    await mgr.writeFile("shop", "skills/demo-skill.md", VALID_SKILL);
    report = await comp.compile("shop", "skills/demo-skill.md");
    ok(report.ok === true, "integration: real valid skill passes");
    await mgr.writeFile("shop", "skills/bad.md", "no frontmatter\n");
    report = await comp.compile("shop", "skills/bad.md");
    ok(report.ok === false, "integration: real invalid skill fails");
    await mgr.writeFile("shop", "data.json", '{"a": 1}\n');
    report = await comp.compile("shop", "data.json");
    ok(report.ok === false, "integration: json is unsupported");
    report = await comp.compile("shop", "../outside.js");
    ok(report.ok === false && /cannot read file/.test(report.errors[0]), "integration: path escape fails closed at read");
    report = await comp.compile("shop", "missing.js");
    ok(report.ok === false, "integration: missing file fails closed");

    // ── UX: write → compile → report decides "done" ──────────────────
    await mgr.writeFile("shop", "feature.js", '"use strict";\nconst total = 40 + 2;\n');
    report = await comp.compile("shop", "feature.js");
    const done = report.ok;
    ok(done === true && report.verdict === "pass", "UX: valid write + pass report means done is honest");
    await mgr.writeFile("shop", "feature.js", '"use strict";\nconst total = ;\n');
    report = await comp.compile("shop", "feature.js");
    ok(report.ok === false && report.verdict === "fail", "UX: broken write + fail report means done must NOT be claimed");
    ok(report.errors.length > 0, "UX: the report tells the writer what is wrong");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log("\nCOMPILER TESTS: " + pass + " passed, 0 failed");
}

main().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
