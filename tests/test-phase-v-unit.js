// Unit tests for Phase V (POST /api/connect, gap #132) — the pure
// handler helpers: the credential deny-list and the boot-time
// CONNECT_REQUIRE_API_KEY parse (fail-closed). The auth matrix itself
// runs over HTTP in tests/test-phase-v.js (the handler's real surface);
// these units pin the two decisions a wrong value must never flip.
//
// Run: node tests/test-phase-v-unit.js
"use strict";

const { connectFileRefused, parseConnectRequireApiKey } = require("../api");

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

// ── Credential deny-list ──
check("refuses .env", connectFileRefused(".env") === "credential-file");
check("refuses .env.local", connectFileRefused(".env.local") === "credential-file");
check("refuses nested .env", connectFileRefused("config/.env") === "credential-file");
check("refuses .key", connectFileRefused("tls/server.key") === "credential-file");
check("refuses .pem", connectFileRefused("tls/server.pem") === "credential-file");
check("refuses credential file", connectFileRefused("credentials.json") === "credential-file");
check("refuses uppercase .ENV", connectFileRefused(".ENV") === "credential-file");
check("refuses empty path", connectFileRefused("") === "empty-path");
check("allows notes.txt", connectFileRefused("notes.txt") === null);
check("allows src/app.js", connectFileRefused("src/app.js") === null);
check("allows keyless.txt (not a .key)", connectFileRefused("keyless.txt") === null);
check("allows .env.example is refused (starts with .env.)", connectFileRefused(".env.example") === "credential-file");

// ── CONNECT_REQUIRE_API_KEY parse (fail-closed) ──
check("false opens keyless", parseConnectRequireApiKey("false") === false);
check("0 opens keyless", parseConnectRequireApiKey("0") === false);
check("no opens keyless", parseConnectRequireApiKey("no") === false);
check("off opens keyless", parseConnectRequireApiKey("off") === false);
check("whitespace false opens keyless", parseConnectRequireApiKey("  FALSE ") === false);
check("true requires key", parseConnectRequireApiKey("true") === true);
check("1 requires key", parseConnectRequireApiKey("1") === true);
check("empty requires key", parseConnectRequireApiKey("") === true);
check("undefined requires key", parseConnectRequireApiKey(undefined) === true);
check("unknown value requires key (fail-closed)", parseConnectRequireApiKey("maybe") === true);
check("null requires key", parseConnectRequireApiKey(null) === true);

console.log("\npassed=" + passed + " failed=" + failed);
if (failed > 0) {
  console.log("TEST_PHASE_V_UNIT_FAILED");
  process.exitCode = 1;
} else {
  console.log("TEST_PHASE_V_UNIT_OK");
}
