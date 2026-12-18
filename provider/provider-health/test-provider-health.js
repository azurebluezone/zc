// Tests for provider/provider-health/provider-health.js — fallback, health ledger,
// rate-limit state. A fake clock drives cooldowns and limits.
"use strict";

const { resolveAllProviders, createProviderHealth } = require("./provider-health");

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

function main() {
  // resolveAllProviders: priority order, apiModel normalization, bad rows out.
  const rows = [
    { provider: "groq", name: "m", api_model: "m-groq", priority: 2 },
    { provider: "custom_1", name: "m", api_model: "m-c1", priority: 1 },
    { provider: "gemini", name: "m", apiModel: "m-gem", priority: 3 },
    { provider: "", name: "m", api_model: "m-bad", priority: 0 },
    null,
    { provider: "ollama", name: "m" },
  ];
  const all = resolveAllProviders(rows);
  check("resolve order", all.map((c) => c.provider).join(",") === "custom_1,groq,gemini,ollama");
  check("resolve apiModel", all[0].apiModel === "m-c1" && all[3].apiModel === "m");
  check("resolve default priority", all[3].priority === 99);
  check("resolve empty", resolveAllProviders(null).length === 0 && resolveAllProviders([]).length === 0);

  let clock = 1000000;
  const health = createProviderHealth({ now: () => clock, cooldownMs: 5000 });

  // Unknown providers are healthy (tried), findNextProvider skips tried ones.
  const candidates = resolveAllProviders([
    { provider: "a", name: "m", priority: 1 },
    { provider: "b", name: "m", priority: 2 },
    { provider: "c", name: "m", priority: 3 },
  ]);
  check("unknown is healthy", health.isHealthy("a"));
  check("find first", health.findNextProvider(candidates, new Set()).provider === "a");
  check("find skips tried", health.findNextProvider(candidates, new Set(["a"])).provider === "b");
  check("find none left", health.findNextProvider(candidates, new Set(["a", "b", "c"])) === null);

  // Failure cools down, then the provider is tried again after the cooldown.
  health.markFailure("a", "timeout");
  check("failed is unhealthy", !health.isHealthy("a"));
  check("find skips down", health.findNextProvider(candidates, new Set()).provider === "b");
  const h = health.getHealth("a");
  check("health record", h.state === "down" && h.failures === 1 && h.lastError === "timeout" && h.cooldownUntil === clock + 5000);
  clock += 4999;
  check("still down before cooldown ends", !health.isHealthy("a"));
  clock += 1;
  check("healthy after cooldown", health.isHealthy("a"));
  health.markFailure("a", "again");
  check("failures count", health.getHealth("a").failures === 2);

  // Success clears the failure state.
  health.markSuccess("a");
  const ok = health.getHealth("a");
  check("success clears", ok.state === "up" && ok.failures === 0 && ok.lastError === null);
  check("up is healthy", health.isHealthy("a"));
  check("unknown health record", health.getHealth("zzz").state === "unknown");

  // Rate-limit: set, check, skip in findNext, expire, reset.
  health.setRateLimited("b", 3000);
  check("rate-limited", health.isRateLimited("b"));
  const st = health.getRateLimitState("b");
  check("rate-limit state", st.limited && st.retryAfterMs === 3000);
  check("checkRateLimit alias", health.checkRateLimit("b").limited === true);
  check("find skips rate-limited", health.findNextProvider(candidates, new Set(["a"])).provider === "c");
  clock += 3000;
  check("rate-limit expired", !health.isRateLimited("b") && health.getRateLimitState("b").retryAfterMs === 0);
  health.setRateLimited("b", 60000);
  health.setRateLimited("c", 60000);
  health.resetRateLimits();
  check("reset clears limits", !health.isRateLimited("b") && !health.isRateLimited("c"));
  health.setRateLimited("b", 1000);
  health.clearRateLimit("b");
  check("clear one limit", !health.isRateLimited("b"));

  // Reports.
  const report = health.healthReport();
  check("health report", report.at === clock && report.providers.a.state === "up");
  // publicHealthReport (Step 3, H3): the same shape, but no lastError —
  // the error text is provider-controlled and never leaves the server.
  health.markFailure("a", "Invalid API key sk-secret-123");
  const pub = health.publicHealthReport();
  check("public report drops lastError", pub.providers.a && !("lastError" in pub.providers.a));
  check("public report keeps state", pub.providers.a.state === "down" && pub.providers.a.failures >= 1);
  check("full report keeps lastError", health.healthReport().providers.a.lastError === "Invalid API key sk-secret-123");
  health.setRateLimited("c", 5000);
  const rl = health.rateLimitReport();
  check("rate-limit report", rl.c.limited && rl.c.retryAfterMs === 5000);

  console.log("PROVIDER-HEALTH TESTS: " + passed + " passed, " + failed + " failed");
  process.exitCode = failed ? 1 : 0;
}

main();
