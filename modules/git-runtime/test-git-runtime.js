// Unit tests for Phase AA (git runtime download, gap #45).
// No real network, no real repo: every download runs against a local
// fixture HTTP server, with an injected DNS lookup where the SSRF guard
// needs a hostname. The factory runs with allowPrivate so the local
// fixture is reachable; the refusal cases use a second factory without
// it, exactly like production.
//
// Run: node modules/git-runtime/test-git-runtime.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const {
  createGitRuntime,
  sanitizeSkillName,
  splitSkillBlocks,
  MAX_REDIRECTS,
} = require("./git-runtime");

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zc-git-runtime-"));
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (_) {
    return [];
  }
}

const SKILLS_TEXT =
  "Preamble with no marker — dropped, never a file.\n" +
  "### Hello World!\n" +
  "First skill body.\n" +
  "### second-skill\n" +
  "Second body line 1.\n" +
  "Second body line 2.\n" +
  "### \n" +
  "Empty heading — skipped.\n" +
  "### a-very-long-skill-name-that-keeps-going-past-forty-chars\n" +
  "Long body.\n";
const INSTRUCTIONS_TEXT = "Follow the house rules.\nSecond line.\n";
const PERSONAS_TEXT = "persona: someone\n";

let fixturePort = 0;
let bigBody = "";
const fixture = http.createServer((req, res) => {
  const send = (status, body, extra) => {
    const headers = { "content-type": "text/plain", ...(extra || {}) };
    res.writeHead(status, headers);
    res.end(body);
  };
  if (req.url === "/skills") return send(200, SKILLS_TEXT);
  if (req.url === "/instructions") return send(200, INSTRUCTIONS_TEXT);
  if (req.url === "/personas") return send(200, PERSONAS_TEXT);
  if (req.url === "/not-found") return send(404, "nope");
  if (req.url === "/redirect") return send(302, "", { location: "/skills" });
  if (req.url === "/redirect-loop") return send(302, "", { location: "/redirect-loop" });
  if (req.url === "/redirect-target") return send(302, "", { location: "/final" });
  if (req.url === "/final") return send(200, "final body");
  if (req.url === "/big") return send(200, bigBody);
  if (req.url === "/slow") return; // never answers — the client timeout fires
  return send(404, "unknown");
});

async function mainTest() {
  await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  fixturePort = fixture.address().port;
  const base = "http://127.0.0.1:" + fixturePort;
  bigBody = "x".repeat(500);

  const strict = createGitRuntime({ skillsDir: tmpDir() });
  const local = createGitRuntime({
    skillsDir: tmpDir(),
    allowPrivate: true,
    timeoutMs: 200,
  });
  const tiny = createGitRuntime({
    skillsDir: tmpDir(),
    allowPrivate: true,
    maxBytes: 100,
    timeoutMs: 200,
  });

  // ── downloadFromGit: bad URLs, fail-closed, never null ──
  check("empty url is invalid-url", (await strict.downloadFromGit("")).reason === "invalid-url");
  check("garbage url is invalid-url", (await strict.downloadFromGit("notaurl")).reason === "invalid-url");
  check(
    "ftp scheme refused",
    (await strict.downloadFromGit("ftp://example.com/x")).reason === "invalid-url-scheme",
  );
  check(
    "credentials in url refused",
    (await strict.downloadFromGit("http://user:pass@example.com/x")).reason === "invalid-url",
  );
  check(
    "localhost refused without allowPrivate",
    (await strict.downloadFromGit(base + "/skills")).reason === "private-url-rejected",
  );
  check(
    "unresolvable host refused (injected dns throws)",
    (await strict.downloadFromGit("http://example.test/x", {
      dnsLookup: async () => {
        throw new Error("ENOTFOUND");
      },
    })).reason === "unresolvable-host",
  );
  check(
    "host resolving only private refused (injected dns)",
    (await strict.downloadFromGit("http://example.test/x", {
      dnsLookup: async () => [{ address: "10.0.0.5", family: 4 }],
    })).reason === "private-url-rejected",
  );

  // ── downloadFromGit: HTTP failures ──
  const notFound = await local.downloadFromGit(base + "/not-found");
  check("404 is http-error", notFound.ok === false && notFound.reason === "http-error");
  check("404 carries the status", notFound.status === 404);
  check(
    "connection refused is network-error",
    (await local.downloadFromGit("http://127.0.0.1:9/x")).reason === "network-error",
  );
  check(
    "slow server is timeout",
    (await local.downloadFromGit(base + "/slow")).reason === "timeout",
  );
  check(
    "body over maxBytes is oversize",
    (await tiny.downloadFromGit(base + "/big")).reason === "oversize",
  );

  // ── downloadFromGit: redirects ──
  const redirected = await local.downloadFromGit(base + "/redirect");
  check("redirect followed to final url", redirected.ok && redirected.url === base + "/skills");
  check("redirected body arrives", redirected.ok && redirected.data === SKILLS_TEXT);
  check(
    "redirect loop is too-many-redirects",
    (await local.downloadFromGit(base + "/redirect-loop")).reason === "too-many-redirects",
  );
  check("max redirects is 3", MAX_REDIRECTS === 3);
  const rejectHop = createGitRuntime({
    skillsDir: tmpDir(),
    allowPrivate: true,
    validateRemoteUrl: async (u) =>
      String(u).endsWith("/final")
        ? { ok: false, error: "private-url-rejected" }
        : { ok: true, url: u },
  });
  check(
    "redirect to a refused url is rejected, not followed",
    (await rejectHop.downloadFromGit(base + "/redirect-target")).reason ===
      "private-url-rejected",
  );

  // ── downloadFromGit: happy path ──
  const happy = await local.downloadFromGit(base + "/skills");
  check("happy path ok", happy.ok === true);
  check("happy path data", happy.data === SKILLS_TEXT);
  check("happy path bytes", happy.bytes === Buffer.byteLength(SKILLS_TEXT, "utf8"));
  check("happy path url", happy.url === base + "/skills");

  // ── sanitize + split (old shapes) ──
  check("sanitize spaces and bang", sanitizeSkillName("Hello World!") === "Hello_World_");
  check("sanitize keeps hyphen and underscore", sanitizeSkillName("a-b_c") === "a-b_c");
  check("sanitize caps at 40", sanitizeSkillName("a".repeat(50)).length === 40);
  check("sanitize empty stays empty", sanitizeSkillName("   ") === "");
  const blocks = splitSkillBlocks(SKILLS_TEXT);
  check("split finds 3 named blocks", blocks.length === 3);
  check("split first name sanitized", blocks[0].name === "Hello_World_");
  check("split second name kept", blocks[1].name === "second-skill");
  check("split long name capped at 40", blocks[2].name.length === 40);
  check("split content keeps the marker", blocks[0].content.startsWith("### Hello World!\n"));
  check("split preamble dropped", !blocks.some((b) => b.content.includes("Preamble")));
  check("split empty text is no blocks", splitSkillBlocks("").length === 0);
  check("split no-marker text is no blocks", splitSkillBlocks("just text\n").length === 0);

  // ── syncSkills: writes, sanitized names, atomic ──
  const skillsDir = tmpDir();
  const syncer = createGitRuntime({ skillsDir, allowPrivate: true });
  const synced = await syncer.syncSkills(base + "/skills");
  check("syncSkills ok", synced.ok === true);
  check(
    "syncSkills files",
    JSON.stringify(synced.files) ===
      JSON.stringify(["Hello_World_.md", "second-skill.md", "a-very-long-skill-name-that-keeps-going-.md"]),
  );
  check(
    "syncSkills first file content",
    fs.readFileSync(path.join(skillsDir, "Hello_World_.md"), "utf8") ===
      "### Hello World!\nFirst skill body.\n",
  );
  check(
    "syncSkills second file content",
    fs.readFileSync(path.join(skillsDir, "second-skill.md"), "utf8") ===
      "### second-skill\nSecond body line 1.\nSecond body line 2.\n",
  );
  check("syncSkills leaves no tmp files", listFiles(skillsDir).every((f) => !f.includes(".tmp-")));

  // ── syncSkills: no URL / bad download writes nothing ──
  const emptyDir = tmpDir();
  const noUrl = createGitRuntime({ skillsDir: emptyDir, allowPrivate: true, skillsUrl: "" });
  check(
    "syncSkills without a url is no-url-configured",
    (await noUrl.syncSkills()).reason === "no-url-configured",
  );
  check("syncSkills without a url writes nothing", listFiles(emptyDir).length === 0);
  const badDl = createGitRuntime({ skillsDir: emptyDir, allowPrivate: true });
  check(
    "syncSkills on 404 is http-error",
    (await badDl.syncSkills(base + "/not-found")).reason === "http-error",
  );
  check("syncSkills on 404 writes nothing", listFiles(emptyDir).length === 0);

  // ── syncInstructions ──
  const instDir = tmpDir();
  const inst = createGitRuntime({ skillsDir: instDir, allowPrivate: true });
  const instOut = await inst.syncInstructions(base + "/instructions");
  check("syncInstructions ok", instOut.ok === true);
  check("syncInstructions file", JSON.stringify(instOut.files) === JSON.stringify(["_instructions.md"]));
  check(
    "syncInstructions content is the whole body",
    fs.readFileSync(path.join(instDir, "_instructions.md"), "utf8") === INSTRUCTIONS_TEXT,
  );
  check(
    "syncInstructions without a url writes nothing",
    (await createGitRuntime({ skillsDir: tmpDir(), instructionsUrl: "" }).syncInstructions())
      .reason === "no-url-configured",
  );

  // ── syncPersonas: downloaded, never applied ──
  const perDir = tmpDir();
  const per = createGitRuntime({ skillsDir: perDir, allowPrivate: true });
  const perOut = await per.syncPersonas(base + "/personas");
  check("syncPersonas is unsupported", perOut.reason === "personas-remote-unsupported");
  check("syncPersonas writes nothing", listFiles(perDir).length === 0);
  check(
    "syncPersonas bad download reports the download failure",
    (await per.syncPersonas(base + "/not-found")).reason === "http-error",
  );

  // ── sync: all-or-nothing across kinds ──
  const bothDir = tmpDir();
  const both = createGitRuntime({
    skillsDir: bothDir,
    allowPrivate: true,
    skillsUrl: base + "/skills",
    instructionsUrl: base + "/instructions",
  });
  const bothOut = await both.sync({ skills: true, instructions: true });
  check("sync both ok", bothOut.ok === true);
  check("sync both skills files", bothOut.results.skills.files.length === 3);
  check("sync both instructions file", bothOut.results.instructions.files[0] === "_instructions.md");
  check("sync both wrote 4 files", listFiles(bothDir).length === 4);

  const halfDir = tmpDir();
  const half = createGitRuntime({
    skillsDir: halfDir,
    allowPrivate: true,
    skillsUrl: base + "/skills",
    instructionsUrl: base + "/not-found",
  });
  const halfOut = await half.sync({ skills: true, instructions: true });
  check("sync with one failing download is not ok", halfOut.ok === false);
  check("sync failing part reports http-error", halfOut.results.instructions.reason === "http-error");
  check("sync failing download writes nothing at all", listFiles(halfDir).length === 0);

  check("sync with nothing selected", (await both.sync({})).reason === "nothing-selected");
  check("sync ignores unknown keys", (await both.sync({ skills: true, bogus: true })).ok === true);

  const noEnv = createGitRuntime({ skillsDir: tmpDir(), allowPrivate: true });
  check(
    "sync with no urls configured reports per-part",
    (await noEnv.sync({ skills: true })).results.skills.reason === "no-url-configured",
  );

  fixture.close();
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_GIT_RUNTIME_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_GIT_RUNTIME_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_GIT_RUNTIME_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
