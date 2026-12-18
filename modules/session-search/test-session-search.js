// Unit tests for modules/session-search/session-search.js (Phase AK,
// gap #104). Pure matcher only: no server, no registry, no database.
// The route-level behaviour (scoping, stripping, alias masking, ?limit=
// bound, 401/400) is proven by tests/test-phase-ak.js.
//
// Run: node modules/session-search/test-session-search.js
"use strict";

const { matchSession, searchSessions, MAX_QUERY_LENGTH } = require("./session-search");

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

const S1 = {
  id: "ak-user-alpha", conversation_id: "ak-user-alpha", client_id: "u_aaa",
  editor: "ak-vscode", model: "code-arch", provider: "custom-1",
  messages: 3, status: "active",
};
const S2 = {
  id: "ak-user-beta", conversation_id: "ak-user-beta", client_id: "u_aaa",
  editor: "ak-cursor", model: "", provider: "",
  messages: 0, status: "active",
};
const S3 = {
  id: "ak-other-1", conversation_id: "ak-other-1", client_id: "u_other",
  editor: "ak-other-editor", model: "code-arch", provider: "custom-1",
  messages: 1, status: "expired",
};

check("query cap is 200", MAX_QUERY_LENGTH === 200);
check("empty query matches", matchSession(S1, "") === true);
check("missing query never matches", matchSession(S1, undefined) === false);
check("non-string query never matches", matchSession(S1, 42) === false);
check("null session never matches", matchSession(null, "ak") === false);
check("non-object session never matches", matchSession("ak-user-alpha", "ak") === false);
check("id substring matches", matchSession(S1, "alpha") === true);
check("id is case-insensitive", matchSession(S1, "AK-USER-ALPHA") === true);
check("editor matches", matchSession(S1, "vscode") === true);
check("editor match ignores case and trims", matchSession(S1, "  VSCode ") === true);
check("client_id matches", matchSession(S1, "u_aaa") === true);
check("status matches", matchSession(S3, "expired") === true);
check("provider matches", matchSession(S1, "custom-1") === true);
check("model alias matches", matchSession(S1, "code-arch") === true);
check("no field matches", matchSession(S1, "no-such-keyword") === false);
check("non-string field values are skipped", matchSession(S1, "3") === false);
check("metadata is not searchable", matchSession({ ...S1, metadata: { working_dir: "/secret/path" } }, "secret") === false);
check("ip is not searchable", matchSession({ ...S1, ip: "203.0.113.7" }, "203.0.113") === false);

const all = [S1, S2, S3];
check("search finds both own sessions by editor prefix", searchSessions(all, "ak-").length === 3);
check("search by editor finds one", searchSessions(all, "vscode").length === 1 && searchSessions(all, "vscode")[0].id === "ak-user-alpha");
check("search by client finds two", searchSessions(all, "u_aaa").length === 2);
check("search by status finds one", searchSessions(all, "expired").length === 1);
check("empty search returns all in registry order", JSON.stringify(searchSessions(all, "").map((s) => s.id)) === JSON.stringify(["ak-user-alpha", "ak-user-beta", "ak-other-1"]));
check("search with no match is empty", searchSessions(all, "zzz").length === 0);
check("search over non-array is empty", searchSessions(null, "ak").length === 0);
check("search over empty list is empty", searchSessions([], "ak").length === 0);
check("search does not mutate the input", searchSessions(all, "vscode").length === 1 && all.length === 3);

console.log("\npassed=" + passed + " failed=" + failed);
if (failed) process.exitCode = 1;
