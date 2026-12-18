// Tests for Phase AZ (one-command install/update + README options).
// Local fixtures only — no network: a bare git repo and a tarball,
// both containing scripts/install.sh (copied from this repo) plus a
// stub scripts/setup.sh that echoes a marker and mimics the real
// setup contract (.env created only when missing, data/ kept).
// Proves: bash -n, --help, unknown flag exit 2, --dry-run changes
// nothing (fresh + existing), git clone install, git update picks
// up a new commit while preserving .env + data/, tarball fallback
// install + update with the same preservation, --check on an
// existing install, setup.sh --help/--dry-run markers.
//
// Run: node tests/test-install-script.js
"use strict";

const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const INSTALL_SH = path.join(ROOT, "scripts", "install.sh");
const SETUP_SH = path.join(ROOT, "scripts", "setup.sh");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-az-"));
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { recursive: true });

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name + (detail === undefined ? "" : " — " + detail));
  }
}

function run(args, env) {
  const r = spawnSync("bash", args, {
    encoding: "utf8",
    env: Object.assign({}, process.env, { HOME }, env || {}),
    timeout: 120000,
  });
  return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

function git(cwd, args) {
  execFileSync("git", args, { cwd, encoding: "utf8" });
}

const SETUP_STUB = [
  "#!/usr/bin/env bash",
  'echo "SETUP_STUB_OK args=$*"',
  'for a in "$@"; do',
  '  if [ "$a" = "--check" ] || [ "$a" = "--dry-run" ]; then echo "SETUP_DRY_RUN_OK nothing was changed"; exit 0; fi',
  "done",
  'if [ ! -f .env ]; then printf "PORT=5050\\nSTUB_CREATED=1\\n" > .env; fi',
  "mkdir -p data logs cache locks",
  'echo "SETUP_OK"',
  "",
].join("\n");

function writeFixtureTree(dir, version) {
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "api.js"), "// fixture gateway " + version + "\n");
  fs.writeFileSync(path.join(dir, "version.txt"), version + "\n");
  fs.copyFileSync(INSTALL_SH, path.join(dir, "scripts", "install.sh"));
  fs.writeFileSync(path.join(dir, "scripts", "setup.sh"), SETUP_STUB);
}

function read(p) {
  return fs.readFileSync(p, "utf8");
}

function main() {
  // ── syntax + help + unknown flag ─────────────────────────────
  execFileSync("bash", ["-n", INSTALL_SH]);
  execFileSync("bash", ["-n", SETUP_SH]);
  check("install.sh + setup.sh bash -n ok", true);

  const installHelp = run([INSTALL_SH, "--help"]);
  check("install --help lists options",
    installHelp.status === 0 &&
    installHelp.out.includes("--dir") &&
    installHelp.out.includes("--branch") &&
    installHelp.out.includes("--dry-run") &&
    installHelp.out.includes("ZC_INSTALL_DIR") &&
    installHelp.out.includes("curl -fsSL"),
    installHelp.out.slice(0, 300));

  const setupHelp = run([SETUP_SH, "--help"]);
  check("setup --help lists options + fallbacks",
    setupHelp.status === 0 &&
    setupHelp.out.includes("--skip-caddy") &&
    setupHelp.out.includes("--no-start") &&
    setupHelp.out.includes("gateway-only") &&
    setupHelp.out.includes("never overwritten"),
    setupHelp.out.slice(0, 300));

  const unknown = run([INSTALL_SH, "--no-such-flag"]);
  check("install unknown flag exits 2 with usage",
    unknown.status === 2 && unknown.out.includes("unknown option"),
    "status=" + unknown.status);

  const setupUnknown = run([SETUP_SH, "--no-such-flag"]);
  check("setup unknown flag exits 2 with usage",
    setupUnknown.status === 2 && setupUnknown.out.includes("unknown option"),
    "status=" + setupUnknown.status);

  // ── git fixture: clone install, then update ──────────────────
  const src = path.join(TMP, "fixture-src");
  const bare = path.join(TMP, "fixture.git");
  writeFixtureTree(src, "v1");
  git(src, ["init", "-b", "main"]);
  git(src, ["config", "user.email", "az-test@example.com"]);
  git(src, ["config", "user.name", "AZ Test"]);
  git(src, ["add", "-A"]);
  git(src, ["commit", "-m", "v1"]);
  git(TMP, ["clone", "--bare", src, bare]);
  git(src, ["remote", "add", "origin", bare]);

  const target = path.join(TMP, "installed");
  const repoUrl = "file://" + bare;

  const dryFresh = run([INSTALL_SH, "--dry-run", "--dir", target, "--yes"],
    { ZC_REPO_URL: repoUrl });
  check("dry-run fresh prints plan and changes nothing",
    dryFresh.status === 0 &&
    dryFresh.out.includes("INSTALL_DRY_RUN_OK") &&
    dryFresh.out.includes("mode=fresh") &&
    !fs.existsSync(target),
    dryFresh.out.slice(-300));

  const install1 = run(
    [INSTALL_SH, "--dir", target, "--yes", "--skip-caddy", "--no-start"],
    { ZC_REPO_URL: repoUrl });
  check("git clone install runs setup stub",
    install1.status === 0 &&
    install1.out.includes("SETUP_STUB_OK") &&
    install1.out.includes("INSTALL_OK") &&
    read(path.join(target, "version.txt")).trim() === "v1",
    install1.out.slice(-400));
  check("setup stub created .env on fresh install",
    fs.existsSync(path.join(target, ".env")) &&
    read(path.join(target, ".env")).includes("STUB_CREATED=1"));

  // Operator state that an update must preserve.
  fs.writeFileSync(path.join(target, ".env"), "PORT=5050\nOPERATOR_SECRET=keep-me\n");
  fs.writeFileSync(path.join(target, "data", "marker.txt"), "keep-data\n");
  fs.writeFileSync(path.join(target, "logs", "marker.txt"), "keep-logs\n");

  const dryExisting = run([INSTALL_SH, "--dry-run", "--dir", target, "--yes"],
    { ZC_REPO_URL: repoUrl });
  check("dry-run existing prints update plan and changes nothing",
    dryExisting.status === 0 &&
    dryExisting.out.includes("mode=update-git") &&
    read(path.join(target, "version.txt")).trim() === "v1" &&
    read(path.join(target, ".env")).includes("OPERATOR_SECRET=keep-me"),
    dryExisting.out.slice(-300));

  writeFixtureTree(src, "v2");
  git(src, ["add", "-A"]);
  git(src, ["commit", "-m", "v2"]);
  git(src, ["push", "origin", "main"]);

  const install2 = run(
    [INSTALL_SH, "--dir", target, "--yes", "--skip-caddy", "--no-start"],
    { ZC_REPO_URL: repoUrl });
  check("git update picks up the new commit",
    install2.status === 0 &&
    read(path.join(target, "version.txt")).trim() === "v2",
    install2.out.slice(-400));
  check("git update preserves .env + data/ + logs/",
    read(path.join(target, ".env")).includes("OPERATOR_SECRET=keep-me") &&
    read(path.join(target, "data", "marker.txt")).trim() === "keep-data" &&
    read(path.join(target, "logs", "marker.txt")).trim() === "keep-logs");

  const checkRun = run([INSTALL_SH, "--check", "--dir", target],
    { ZC_REPO_URL: repoUrl });
  check("--check on existing install is read-only and ok",
    checkRun.status === 0 &&
    checkRun.out.includes("INSTALL_CHECK_OK") &&
    read(path.join(target, "version.txt")).trim() === "v2",
    checkRun.out.slice(-300));

  // ── tarball fallback: install, then update ───────────────────
  const tarSrc = path.join(TMP, "tarball-src");
  const tarTop = path.join(tarSrc, "zombie-main");
  writeFixtureTree(tarTop, "t1");
  const tarball = path.join(TMP, "source.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", tarSrc, "zombie-main"]);

  const tarTarget = path.join(TMP, "tarball-installed");
  const tarEnv = { ZC_NO_GIT: "1", ZC_TARBALL_URL: "file://" + tarball };
  const tarInstall = run(
    [INSTALL_SH, "--dir", tarTarget, "--yes", "--skip-caddy", "--no-start"],
    tarEnv);
  check("tarball fallback install runs setup stub",
    tarInstall.status === 0 &&
    tarInstall.out.includes("SETUP_STUB_OK") &&
    read(path.join(tarTarget, "version.txt")).trim() === "t1" &&
    !fs.existsSync(path.join(tarTarget, ".git")),
    tarInstall.out.slice(-400));

  fs.writeFileSync(path.join(tarTarget, ".env"), "PORT=5050\nOPERATOR_SECRET=keep-tar\n");
  fs.writeFileSync(path.join(tarTarget, "data", "marker.txt"), "keep-tar-data\n");
  fs.writeFileSync(path.join(tarTarget, "cache", "marker.txt"), "keep-cache\n");
  fs.writeFileSync(path.join(tarTarget, "locks", "marker.txt"), "keep-locks\n");
  fs.writeFileSync(path.join(tarTarget, "stale-top-level.txt"), "left-in-place\n");

  writeFixtureTree(tarTop, "t2");
  // The update tarball deliberately carries operator-state names with
  // different values: the update must not let them win.
  fs.writeFileSync(path.join(tarTop, ".env"), "PORT=5050\nTARBALL_ENV=should-not-win\n");
  for (const d of ["data", "cache", "locks"]) {
    fs.mkdirSync(path.join(tarTop, d), { recursive: true });
    fs.writeFileSync(path.join(tarTop, d, "marker.txt"), "tarball-" + d + "\n");
  }
  execFileSync("tar", ["-czf", tarball, "-C", tarSrc, "zombie-main"]);
  const tarUpdate = run(
    [INSTALL_SH, "--dir", tarTarget, "--yes", "--skip-caddy", "--no-start"],
    tarEnv);
  check("tarball update picks up the new tree",
    tarUpdate.status === 0 &&
    read(path.join(tarTarget, "version.txt")).trim() === "t2",
    tarUpdate.out.slice(-400));
  check("tarball update preserves .env + data/ + cache/ + locks/",
    read(path.join(tarTarget, ".env")).includes("OPERATOR_SECRET=keep-tar") &&
    read(path.join(tarTarget, "data", "marker.txt")).trim() === "keep-tar-data" &&
    read(path.join(tarTarget, "cache", "marker.txt")).trim() === "keep-cache" &&
    read(path.join(tarTarget, "locks", "marker.txt")).trim() === "keep-locks");
  check("tarball update leaves stale top-level entries in place (safe option)",
    fs.existsSync(path.join(tarTarget, "stale-top-level.txt")));

  // ── blocked directory + setup dry-run ────────────────────────
  const blocked = path.join(TMP, "blocked");
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, "someone-elses-file.txt"), "mine\n");
  const blockedRun = run([INSTALL_SH, "--dir", blocked, "--yes"],
    { ZC_REPO_URL: repoUrl });
  check("non-install directory is refused, not overwritten",
    blockedRun.status !== 0 &&
    read(path.join(blocked, "someone-elses-file.txt")).trim() === "mine",
    "status=" + blockedRun.status + " " + blockedRun.out.slice(-200));

  const caddyLocal = path.join(ROOT, "deploy", "Caddyfile.local");
  const caddyLocalBefore = fs.existsSync(caddyLocal);
  const setupDry = run([SETUP_SH, "--dry-run", "--yes", "--skip-caddy", "--no-start"]);
  check("setup --dry-run ok and changes nothing",
    setupDry.status === 0 &&
    setupDry.out.includes("SETUP_DRY_RUN_OK") &&
    fs.existsSync(caddyLocal) === caddyLocalBefore,
    setupDry.out.slice(-300));

  console.log("passed=" + passed + " failed=" + failed);
  if (failed > 0) process.exit(1);
}

try {
  main();
} catch (e) {
  console.error("FAIL: uncaught " + (e && e.stack ? e.stack : e));
  console.log("passed=" + passed + " failed=" + (failed + 1));
  process.exit(1);
}
