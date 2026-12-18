// Unit tests for modules/cors/cors.js (Phase AD, gap #62).
//
// The allowlist matcher: exact origin, subdomain handling, empty list =
// deny all, malformed origin, wildcard "*" in config refused. The
// loopback self-origin rule is tested both ways — a matching Host passes,
// a rebinding Host is refused.
//
// Run: node modules/cors/test-cors.js
"use strict";

const assert = require("node:assert/strict");
const { createCors, parseAllowedOrigins } = require("./cors");

let passed = 0;
let failed = 0;
function check(name, actual, want) {
  try {
    assert.deepEqual(actual, want);
    passed += 1;
  } catch {
    failed += 1;
    console.error("FAIL " + name + ": got " + JSON.stringify(actual) + ", want " + JSON.stringify(want));
  }
}
function ok(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL " + name);
  }
}

function fakeReq(origin, host) {
  return {
    headers: { origin: origin, host: host },
    socket: { remoteAddress: "127.0.0.1" },
  };
}

// --- parseAllowedOrigins ---

check("parse empty string", parseAllowedOrigins(""), { allowed: [], refused: [] });
check("parse undefined", parseAllowedOrigins(undefined), { allowed: [], refused: [] });
check(
  "parse two origins",
  parseAllowedOrigins("https://app.example.com, http://localhost:3000"),
  { allowed: ["https://app.example.com", "http://localhost:3000"], refused: [] },
);
check(
  "parse drops empty entries",
  parseAllowedOrigins("https://a.com,, ,https://b.com"),
  { allowed: ["https://a.com", "https://b.com"], refused: [] },
);
check(
  "parse dedups",
  parseAllowedOrigins("https://a.com,https://a.com"),
  { allowed: ["https://a.com"], refused: [] },
);
check(
  "parse strips trailing slash via origin",
  parseAllowedOrigins("https://a.com/"),
  { allowed: ["https://a.com"], refused: [] },
);
check(
  "parse refuses wildcard star",
  parseAllowedOrigins("*"),
  { allowed: [], refused: ["*"] },
);
check(
  "parse refuses star but keeps the rest",
  parseAllowedOrigins("*,https://a.com"),
  { allowed: ["https://a.com"], refused: ["*"] },
);
check(
  "parse refuses non-http(s)",
  parseAllowedOrigins("ftp://x.com,file:///etc/passwd"),
  { allowed: [], refused: ["ftp://x.com", "file:///etc/passwd"] },
);
check(
  "parse refuses malformed entry",
  parseAllowedOrigins("not-a-url,https://a.com"),
  { allowed: ["https://a.com"], refused: ["not-a-url"] },
);
check(
  "parse accepts array input",
  parseAllowedOrigins(["https://a.com", "*"]),
  { allowed: ["https://a.com"], refused: ["*"] },
);

// --- isOriginAllowed: allowlist + app url ---

const cors = createCors({
  allowedOrigins: "https://app.example.com,http://localhost:3000",
  appUrl: "https://shop.example.com",
});
check("cors allowed list", cors.allowed, ["https://app.example.com", "http://localhost:3000"]);
check("cors app origin", cors.appOrigin, "https://shop.example.com");
check("cors refused empty", cors.refused, []);

ok("no origin passes (native client)", cors.isOriginAllowed("", null));
ok("undefined origin passes", cors.isOriginAllowed(undefined, null));
ok("exact allowlist origin passes", cors.isOriginAllowed("https://app.example.com", fakeReq("", "x")));
ok("allowlist origin with port passes", cors.isOriginAllowed("http://localhost:3000", fakeReq("", "x")));
ok("app url origin passes", cors.isOriginAllowed("https://shop.example.com", fakeReq("", "x")));
ok("subdomain does not match", !cors.isOriginAllowed("https://sub.app.example.com", fakeReq("", "x")));
ok("different port does not match", !cors.isOriginAllowed("https://app.example.com:8443", fakeReq("", "x")));
ok("http vs https does not match", !cors.isOriginAllowed("http://app.example.com", fakeReq("", "x")));
ok("unknown origin refused", !cors.isOriginAllowed("https://evil.example.com", fakeReq("", "x")));
ok("malformed origin refused", !cors.isOriginAllowed("not a url", fakeReq("", "x")));
ok("ftp origin refused", !cors.isOriginAllowed("ftp://app.example.com", fakeReq("", "x")));
ok("star origin refused", !cors.isOriginAllowed("*", fakeReq("", "x")));

// --- isOriginAllowed: empty list denies all cross-origin ---

const empty = createCors({ allowedOrigins: "", appUrl: "" });
ok("empty list refuses cross-origin", !empty.isOriginAllowed("https://app.example.com", fakeReq("", "x")));
ok("empty list still passes no-origin", empty.isOriginAllowed("", null));

// --- isOriginAllowed: loopback self-origin (DNS-rebinding defense) ---

ok(
  "loopback self-origin passes",
  cors.isOriginAllowed("http://127.0.0.1:5050", fakeReq("http://127.0.0.1:5050", "127.0.0.1:5050")),
);
ok(
  "localhost self-origin passes",
  cors.isOriginAllowed("http://localhost:5050", fakeReq("http://localhost:5050", "localhost:5050")),
);
ok(
  "loopback origin with foreign Host refused (rebinding)",
  !cors.isOriginAllowed("http://127.0.0.1:5050", fakeReq("http://127.0.0.1:5050", "evil.example.com")),
);
ok(
  "loopback origin with different port Host refused",
  !cors.isOriginAllowed("http://127.0.0.1:5050", fakeReq("http://127.0.0.1:5050", "127.0.0.1:9999")),
);
ok(
  "loopback origin with localhost vs 127 Host refused (host strings differ)",
  !cors.isOriginAllowed("http://localhost:5050", fakeReq("http://localhost:5050", "127.0.0.1:5050")),
);
ok(
  "loopback origin with no Host refused",
  !cors.isOriginAllowed("http://127.0.0.1:5050", { headers: { origin: "http://127.0.0.1:5050" }, socket: {} }),
);
ok(
  "loopback origin with malformed Host refused",
  !cors.isOriginAllowed("http://127.0.0.1:5050", fakeReq("http://127.0.0.1:5050", ":::bad")),
);
ok(
  "127/8 block self-origin passes",
  cors.isOriginAllowed("http://127.0.0.2:5050", fakeReq("http://127.0.0.2:5050", "127.0.0.2:5050")),
);

// --- getCorsOrigin ---

check(
  "getCorsOrigin echoes allowed origin",
  cors.getCorsOrigin("https://app.example.com", fakeReq("", "x")),
  "https://app.example.com",
);
check(
  "getCorsOrigin returns empty for refused",
  cors.getCorsOrigin("https://evil.example.com", fakeReq("", "x")),
  "",
);
check("getCorsOrigin returns empty for no origin", cors.getCorsOrigin("", null), "");

// --- mcpOriginGate ---

function fakeRes() {
  const r = { status: 0, headers: null, body: "" };
  r.writeHead = (status, headers) => { r.status = status; r.headers = headers; };
  r.end = (body) => { r.body = body; };
  return r;
}

const resOk = fakeRes();
check(
  "gate allows and does not write",
  cors.mcpOriginGate(fakeReq("https://app.example.com", "x"), resOk, "test"),
  true,
);
check("gate allowed leaves status 0", resOk.status, 0);

const resBad = fakeRes();
const warnings = [];
const origWarn = console.warn;
console.warn = (...args) => { warnings.push(args.join(" ")); };
check(
  "gate refuses unknown origin",
  cors.mcpOriginGate(fakeReq("https://evil.example.com", "x"), resBad, "test"),
  false,
);
console.warn = origWarn;
check("gate refused status is 403", resBad.status, 403);
check("gate refused body is forbidden", JSON.parse(resBad.body), { error: "Forbidden: cross-origin request" });
ok("gate refused logs ORIGIN_GATE_DENIED", warnings.some((w) => w.includes("ORIGIN_GATE_DENIED")));
ok("gate refused log carries the origin", warnings.some((w) => w.includes("evil.example.com")));

// --- createCors edge cases ---

const badApp = createCors({ allowedOrigins: "", appUrl: "not a url" });
check("invalid appUrl gives empty appOrigin", badApp.appOrigin, "");
const starOnly = createCors({ allowedOrigins: "*" });
check("star-only config allows nothing", starOnly.allowed, []);
check("star-only config records the refusal", starOnly.refused, ["*"]);
ok("star-only config refuses everything cross-origin", !starOnly.isOriginAllowed("https://a.com", fakeReq("", "x")));

// --- describe() (Phase AL, gap #111) ---

const emptyDesc = createCors({ allowedOrigins: "", appUrl: "" }).describe();
check("describe empty config", emptyDesc, {
  allowed: [],
  app_origin: null,
  refused: [],
  rules: {
    wildcard_never_allowed: true,
    subdomain_match: false,
    loopback_self_origin: true,
    credentials: false,
  },
});
const fullCors = createCors({
  allowedOrigins: "https://shop.example.com, http://localhost:3000, *, not-a-url, https://shop.example.com",
  appUrl: "https://gateway.example.com",
});
const fullDesc = fullCors.describe();
check("describe allowed keeps parsed origins only", fullDesc.allowed, ["https://shop.example.com", "http://localhost:3000"]);
check("describe app_origin is the APP_URL origin", fullDesc.app_origin, "https://gateway.example.com");
check("describe refused lists star and bad entry", fullDesc.refused, ["*", "not-a-url"]);
check("describe allowed matches the gate's own list", fullDesc.allowed, fullCors.allowed);
check("describe refused matches the gate's own list", fullDesc.refused, fullCors.refused);
check(
  "describe rules are the module's fixed rules",
  fullDesc.rules,
  { wildcard_never_allowed: true, subdomain_match: false, loopback_self_origin: true, credentials: false },
);
ok("describe allowed is what the gate honors", fullCors.isOriginAllowed("https://shop.example.com", fakeReq("", "x")));
ok("describe refused is never honored", !fullCors.isOriginAllowed("https://evil.example.com", fakeReq("", "x")));
// The projection is a copy: mutating it must not touch the gate.
fullDesc.allowed.push("https://evil.example.com");
fullDesc.refused.push("https://x.example.com");
check("mutating describe() output leaves the gate alone", fullCors.describe().allowed, ["https://shop.example.com", "http://localhost:3000"]);
check("mutating describe() refused leaves the gate alone", fullCors.describe().refused, ["*", "not-a-url"]);

console.log("\npassed=" + passed + " failed=" + failed);
if (failed) process.exitCode = 1;
