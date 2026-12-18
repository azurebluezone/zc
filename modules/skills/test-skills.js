// Phase F tests: skills — canonical form, frontmatter parser, on-demand load.
// Static boundary proof (no require calls in the core) + parser tests +
// validation tests + loader tests on a fake manager + loader tests on the
// real working-dir manager (boundary delegation proven with a symlink) +
// UX tests wiring the web interpreter to the manager to the loader.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sk = require("./skills.js");
const wd = require("../web/working-dir.js");
const interp = require("../web/web-interpreter.js");
const { createNodeFsSeam } = require("../web/node-fs-seam.js");

const SRC = fs.readFileSync(path.join(__dirname, "skills.js"), "utf8");

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function isSkillError(error) {
  return error && error.code === "ZC_SKILL";
}

async function rejectsSkill(promise, label) {
  await assert.rejects(promise, (error) => isSkillError(error), label);
  pass += 1;
  console.log("  PASS " + label);
}

function throwsSkill(fn, label) {
  assert.throws(fn, (error) => isSkillError(error), label);
  pass += 1;
  console.log("  PASS " + label);
}

const GOOD_MD = [
  "---",
  "name: order-tracker",
  "description: Track an order through courier stages.",
  "version: 1.2.3",
  "triggers:",
  "  - track my order",
  "  - where is my parcel",
  "steps:",
  "  - ask for the order id",
  "  - look up the courier status",
  "tools: [order_lookup]",
  "limits:",
  "  - never invent a delivery date",
  "---",
  "# Order tracker",
  "",
  "Ask for the order id first, then look the status up with the tool.",
  "",
].join("\n");

// Minimal in-memory manager: only the two methods the loader uses.
function createFakeManager(files) {
  const store = new Map(Object.entries(files || {}));
  function enoent(p) {
    const e = new Error("ENOENT: no such file or directory, " + p);
    e.code = "ENOENT";
    return e;
  }
  return {
    store,
    readFile: async (project, rel) => {
      const key = project + "/" + rel;
      if (!store.has(key)) throw enoent(key);
      return store.get(key);
    },
    listFiles: async (project, rel) => {
      const prefix = project + "/" + rel + "/";
      const names = [];
      for (const key of store.keys()) {
        if (key.startsWith(prefix)) names.push(key.slice(prefix.length));
      }
      if (names.length === 0) throw enoent(project + "/" + rel);
      return names;
    },
  };
}

async function main() {
  // ── Static boundary proof ──────────────────────────────────────────
  ok(!/require\s*\(/.test(SRC), "static: skills.js has no require calls");
  ok(!/node:fs|require\("fs"\)|require\('fs'\)/.test(SRC), "static: skills.js never touches the filesystem module");
  ok(typeof sk.createSkillLoader === "function", "static: createSkillLoader is exported");
  ok(typeof sk.parseFrontmatter === "function", "static: parseFrontmatter is exported");
  ok(typeof sk.parseSkillText === "function", "static: parseSkillText is exported");

  // ── Slug rule shared with web ──────────────────────────────────
  ok(
    sk.SKILL_NAME_RE.source === wd.PROJECT_SLUG_RE.source,
    "slug rule is identical in skills and working-dir",
  );
  // Behavioural sync with the interpreter's validateProjectName on inputs
  // that need no normalization. Uppercase is the documented asymmetry:
  // project names are lowercased by the manager, skill names are exact
  // (a skill name is a file name).
  const syncNames = ["a", "shop-1", "my_shop", "a b", "..", "-x", "a".repeat(64), "a".repeat(65), ""];
  for (const candidate of syncNames) {
    let skillOk = true;
    let interpOk = true;
    try {
      sk.validateSkillName(candidate);
    } catch {
      skillOk = false;
    }
    try {
      interp.validateProjectName(candidate);
    } catch {
      interpOk = false;
    }
    ok(skillOk === interpOk, "slug rule agrees with web-interpreter for '" + candidate.slice(0, 12) + "'");
  }
  ok(interp.validateProjectName("My-Shop") === "my-shop", "project names normalize to lowercase");
  throwsSkill(
    () => sk.validateSkillName("My-Shop"),
    "skill names do not normalize: uppercase is rejected",
  );

  // ── parseScalar ────────────────────────────────────────────────────
  ok(sk.parseScalar("hello", 1) === "hello", "scalar: plain string");
  ok(sk.parseScalar('"a \\"quoted\\" word"', 1) === 'a "quoted" word', "scalar: double-quoted with escaped quotes");
  ok(sk.parseScalar("'it''s'", 1) === "it's", "scalar: single-quoted with doubled quote");
  ok(sk.parseScalar("true", 1) === true, "scalar: true parses as boolean");
  ok(sk.parseScalar("42", 1) === 42, "scalar: integer parses as number");
  ok(sk.parseScalar("1.5", 1) === 1.5, "scalar: float parses as number");
  ok(sk.parseScalar("say hi # a note", 1) === "say hi", "scalar: trailing comment is stripped");
  ok(sk.parseScalar('"hash # inside"', 1) === "hash # inside", "scalar: hash inside quotes is kept");
  throwsSkill(() => sk.parseScalar('"unterminated', 1), "scalar: unterminated double quote is an error");
  throwsSkill(() => sk.parseScalar("*alias", 1), "scalar: YAML anchor is not supported");
  throwsSkill(() => sk.parseScalar("a: b", 1), "scalar: colon-space inside a plain scalar is an error");

  // ── parseFlowList ──────────────────────────────────────────────────
  assert.deepEqual(sk.parseFlowList("[a, b]", 1), ["a", "b"]);
  pass += 1;
  console.log("  PASS flow list: simple");
  assert.deepEqual(sk.parseFlowList('["a, b", c]', 1), ["a, b", "c"]);
  pass += 1;
  console.log("  PASS flow list: comma inside quotes is kept");
  assert.deepEqual(sk.parseFlowList("[]", 1), []);
  pass += 1;
  console.log("  PASS flow list: empty");
  throwsSkill(() => sk.parseFlowList("[a, b", 1), "flow list: unterminated is an error");
  throwsSkill(() => sk.parseFlowList('["open', 1), "flow list: unterminated quote is an error");

  // ── parseFrontmatter ───────────────────────────────────────────────
  const meta = sk.parseFrontmatter(
    [
      "# a comment",
      "name: order-tracker",
      "description: Track an order. # trailing note",
      "version: 1.2.3",
      "triggers:",
      "  - track my order",
      "- where is my parcel",
      "tools: [order_lookup] # flow list with comment",
      "",
      "limits:",
      "  - never invent a date",
      "",
    ].join("\n"),
  );
  assert.deepEqual(meta.triggers, ["track my order", "where is my parcel"]);
  pass += 1;
  console.log("  PASS frontmatter: block list with mixed indent");
  ok(meta.description === "Track an order.", "frontmatter: trailing comment stripped from a value");
  assert.deepEqual(meta.tools, ["order_lookup"]);
  pass += 1;
  console.log("  PASS frontmatter: flow list with trailing comment");
  assert.deepEqual(meta.limits, ["never invent a date"]);
  pass += 1;
  console.log("  PASS frontmatter: blank lines end a list cleanly");
  const crlf = sk.parseFrontmatter("name: crlf-skill\r\ndescription: x\r\nversion: 0.0.1\r\n");
  ok(crlf.name === "crlf-skill", "frontmatter: CRLF line endings are handled");
  throwsSkill(
    () => sk.parseFrontmatter("name: a\nname: b\ndescription: x\nversion: 1.0.0\n"),
    "frontmatter: duplicate key is an error",
  );
  throwsSkill(
    () => sk.parseFrontmatter("name: a\ndescripton: x\nversion: 1.0.0\n"),
    "frontmatter: unknown key is an error",
  );
  throwsSkill(
    () => sk.parseFrontmatter("name: a\nnested:\n  sub: 1\n"),
    "frontmatter: nested mapping is not supported",
  );
  throwsSkill(
    () => sk.parseFrontmatter("name: a\n\tdescription: x\n"),
    "frontmatter: tab indentation is an error",
  );
  throwsSkill(
    () => sk.parseFrontmatter("- orphan\nname: a\n"),
    "frontmatter: list item without a key is an error",
  );
  throwsSkill(
    () => sk.parseFrontmatter("name: a\ntriggers:\ndescription: x\n"),
    "frontmatter: key left with neither scalar nor list is an error",
  );
  throwsSkill(
    () => sk.parseFrontmatter("name: a\ntriggers:\n  - \n"),
    "frontmatter: empty list item is an error",
  );
  const numVersion = sk.parseFrontmatter("name: a\nversion: 2\n");
  ok(numVersion.version === 2, "frontmatter: bare number version parses as a number (validation rejects it later)");

  // ── parseSkillText ─────────────────────────────────────────────────
  const skill = sk.parseSkillText(GOOD_MD, "order-tracker.md");
  assert.deepEqual(skill, {
    name: "order-tracker",
    description: "Track an order through courier stages.",
    version: "1.2.3",
    instructions: "# Order tracker\n\nAsk for the order id first, then look the status up with the tool.",
    triggers: ["track my order", "where is my parcel"],
    steps: ["ask for the order id", "look up the courier status"],
    toolsAllowed: ["order_lookup"],
    inputs: [],
    outputs: [],
    limits: ["never invent a delivery date"],
  });
  pass += 1;
  console.log("  PASS parseSkillText: full file becomes the canonical form");
  throwsSkill(() => sk.parseSkillText("no frontmatter here\n", "x.md"), "parseSkillText: missing frontmatter is an error");
  throwsSkill(
    () => sk.parseSkillText("---\nname: a\n", "a.md"),
    "parseSkillText: missing closing --- is an error",
  );
  throwsSkill(
    () =>
      sk.parseSkillText(
        "---\nname: a\ndescription: x\nversion: 1.0.0\n---\n   \n",
        "a.md",
      ),
    "parseSkillText: empty body is an error",
  );
  throwsSkill(
    () => sk.parseSkillText(GOOD_MD, "other-name.md"),
    "parseSkillText: name must match the file name",
  );
  throwsSkill(
    () =>
      sk.parseSkillText(
        "---\nname: a\ndescription: x\nversion: 1.0.0\ntools: [t]\ntoolsAllowed: [t]\n---\nDo it.\n",
        "a.md",
      ),
    "parseSkillText: both tools and toolsAllowed is an error",
  );
  const aliased = sk.parseSkillText(
    "---\nname: a\ndescription: x\nversion: 1.0.0\ntools: [t1, t2]\n---\nDo it.\n",
    "a.md",
  );
  assert.deepEqual(aliased.toolsAllowed, ["t1", "t2"]);
  pass += 1;
  console.log("  PASS parseSkillText: tools is an alias for toolsAllowed");
  const wrapped = sk.parseSkillText(
    "---\nname: a\ndescription: x\nversion: 1.0.0\ntriggers: track it\n---\nDo it.\n",
    "a.md",
  );
  assert.deepEqual(wrapped.triggers, ["track it"]);
  pass += 1;
  console.log("  PASS parseSkillText: a scalar list field wraps to one item");
  const bom = sk.parseSkillText(
    "\uFEFF---\nname: a\ndescription: x\nversion: 1.0.0\n---\nDo it.\n",
    "a.md",
  );
  ok(bom.name === "a", "parseSkillText: leading BOM is stripped");
  throwsSkill(
    () =>
      sk.parseSkillText(
        "---\nname: a\ndescription: x\nversion: 1.2\n---\nDo it.\n",
        "a.md",
      ),
    "parseSkillText: version must be x.y.z",
  );
  throwsSkill(
    () => sk.parseSkillText("---\nname: a\nversion: 1.0.0\n---\nDo it.\n", "a.md"),
    "parseSkillText: missing description is an error",
  );

  // ── validateSkill ──────────────────────────────────────────────────
  const minimal = sk.validateSkill({
    name: "plain",
    description: "Just a skill.",
    version: "0.1.0",
    instructions: "Do the thing.",
  });
  assert.deepEqual(minimal.triggers, []);
  pass += 1;
  console.log("  PASS validateSkill: minimal skill gets empty optional lists");
  throwsSkill(
    () => sk.validateSkill({ name: "plain", description: "x", version: "0.1.0", instructions: "y", extra: 1 }),
    "validateSkill: unknown field is an error",
  );
  throwsSkill(
    () => sk.validateSkill({ name: "Plain", description: "x", version: "0.1.0", instructions: "y" }),
    "validateSkill: uppercase name is an error (no silent normalization)",
  );
  throwsSkill(
    () => sk.validateSkill({ name: "a".repeat(65), description: "x", version: "0.1.0", instructions: "y" }),
    "validateSkill: name over 64 chars is an error",
  );
  throwsSkill(
    () => sk.validateSkill({ name: "a", description: "   ", version: "0.1.0", instructions: "y" }),
    "validateSkill: blank description is an error",
  );
  throwsSkill(
    () => sk.validateSkill({ name: "a", description: "x", version: "0.1.0", instructions: "y", steps: ["ok", 7] }),
    "validateSkill: non-string list item is an error",
  );
  throwsSkill(
    () => sk.validateSkill({ name: "a", description: "x", version: "0.1.0", instructions: "y", steps: ["ok", "  "] }),
    "validateSkill: empty list item is an error",
  );
  ok(sk.skillFileRel("order-tracker") === "skills/order-tracker.md", "skillFileRel: path under skills/");
  throwsSkill(() => sk.skillFileRel("../escape"), "skillFileRel: non-slug name is an error");

  // ── Loader on a fake manager ───────────────────────────────────────
  const fake = createFakeManager({
    "shop/skills/order-tracker.md": GOOD_MD,
    "shop/skills/broken.md": "---\nname: broken\ndescription: x\n---\nNo version.\n",
    "shop/skills/notes.txt": "not a skill",
    "shop/skills/Bad-Name.md": "---\nname: bad\ndescription: x\nversion: 1.0.0\n---\nNope.\n",
  });
  const loader = sk.createSkillLoader({ workingDir: fake });
  const loaded = await loader.loadSkill("shop", "order-tracker");
  ok(loaded.name === "order-tracker" && loaded.version === "1.2.3", "loader: valid skill loads to canonical form");
  ok(loaded.toolsAllowed[0] === "order_lookup", "loader: frontmatter tools reach the canonical form");
  await rejectsSkill(loader.loadSkill("shop", "missing"), "loader: missing skill file fails closed");
  await rejectsSkill(loader.loadSkill("shop", "broken"), "loader: malformed skill file fails closed");
  await rejectsSkill(loader.loadSkill("shop", "Bad-Name"), "loader: non-slug skill name is rejected before any read");
  await rejectsSkill(loader.loadSkill("no-such-project", "order-tracker"), "loader: unknown project fails closed");
  const names = await loader.listSkills("shop");
  assert.deepEqual(names, ["broken", "order-tracker"]);
  pass += 1;
  console.log("  PASS loader: listSkills returns sorted skill names, ignores non-md and non-slug files");
  const empty = createFakeManager({});
  const emptyLoader = sk.createSkillLoader({ workingDir: empty });
  assert.deepEqual(await emptyLoader.listSkills("shop"), []);
  pass += 1;
  console.log("  PASS loader: a project with no skills/ directory lists empty");
  const badList = createFakeManager({});
  badList.listFiles = async () => {
    throw new Error("EACCES: permission denied");
  };
  const badLoader = sk.createSkillLoader({ workingDir: badList });
  await assert.rejects(badLoader.listSkills("shop"), /EACCES/);
  pass += 1;
  console.log("  PASS loader: a real list failure propagates instead of pretending empty");
  throwsSkill(() => sk.createSkillLoader({}), "loader: a working-dir manager is required");
  throwsSkill(
    () => sk.createSkillLoader({ workingDir: { readFile: async () => "" } }),
    "loader: a manager without listFiles is rejected",
  );

  // ── Loader on the real manager (temp root, node seam) ──────────────
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-skills-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "zc-skills-out-"));
  try {
    const mgr = wd.createWorkingDirManager({ root, fs: createNodeFsSeam() });
    const realLoader = sk.createSkillLoader({ workingDir: mgr });
    await mgr.createProject({ name: "shop" });
    await mgr.writeFile("shop", "skills/order-tracker.md", GOOD_MD);
    const fromDisk = await realLoader.loadSkill("shop", "order-tracker");
    ok(fromDisk.name === "order-tracker", "real: skill written by the manager loads through the loader");
    assert.deepEqual(await realLoader.listSkills("shop"), ["order-tracker"]);
    pass += 1;
    console.log("  PASS real: listSkills sees the file the manager wrote");

    // Boundary delegation: replace skills/ with a link to the outside.
    // The outside file is a perfectly valid skill — if the boundary failed,
    // it would load. It must not.
    const outsideSkill = GOOD_MD.replace("order-tracker", "smuggled");
    await fsp.writeFile(path.join(outside, "smuggled.md"), outsideSkill);
    await fsp.rm(path.join(root, "shop", "skills"), { recursive: true, force: true });
    await fsp.symlink(outside, path.join(root, "shop", "skills"));
    await rejectsSkill(
      realLoader.loadSkill("shop", "smuggled"),
      "real: a skill behind a symlinked skills/ directory is refused (boundary delegated to the manager)",
    );
    await assert.rejects(
      realLoader.listSkills("shop"),
      (error) => error && error.code === "ZC_WORKING_DIR",
    );
    pass += 1;
    console.log("  PASS real: listing through a symlinked skills/ directory is refused too");
    await fsp.rm(path.join(root, "shop", "skills"), { force: true });
    await fsp.mkdir(path.join(root, "shop", "skills"));

    // Oversize file: the manager allows up to 16 MB writes, the loader
    // refuses skill files over 1 MB.
    const bigBody = "x".repeat(sk.MAX_SKILL_FILE_BYTES + 1);
    const bigFile =
      "---\nname: big\ndescription: too big\nversion: 1.0.0\n---\n" + bigBody + "\n";
    await mgr.writeFile("shop", "skills/big.md", bigFile);
    await rejectsSkill(realLoader.loadSkill("shop", "big"), "real: skill file over 1 MB is refused");

    // ── UX: interpreter -> manager -> loader ─────────────────────────
    const session = await interp.interpret({
      channel: "web-chat",
      input: "create project My-Shop",
      delegates: {
        createProject: async ({ name }) => mgr.createProject({ name }),
      },
    });
    ok(session.intent === "project_create", "UX: interpreter project_create reaches the manager");
    const uxSkill = GOOD_MD;
    await mgr.writeFile("my-shop", "skills/order-tracker.md", uxSkill);
    const uxLoaded = await realLoader.loadSkill("my-shop", "order-tracker");
    ok(
      uxLoaded.name === "order-tracker" && uxLoaded.description.length > 0,
      "UX: a skill created in the interpreter's project loads on demand",
    );
    ok(
      (await realLoader.listSkills("my-shop")).length === 1,
      "UX: the new project lists exactly its own skill, nothing else",
    );

    console.log("\nSKILLS TESTS: " + pass + " passed, 0 failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
