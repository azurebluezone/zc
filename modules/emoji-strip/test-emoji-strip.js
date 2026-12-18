"use strict";

// Unit tests for modules/emoji-strip/emoji-strip.js (Phase AB, gap #48).
// Every emoji / CJK / Bengali literal below is a \u{...} escape on
// purpose: a literal ZWJ (U+200D) or variation selector (U+FE00-FE0F) in
// a source file would trip the hidden-char guard, and literal
// Bengali would trip the no-Bengali-in-code check. The escapes keep the
// file ASCII while testing the real code points.
const assert = require("node:assert/strict");
const { stripEmoji } = require("./emoji-strip");

let passed = 0;
let failed = 0;
function check(name, actual, want) {
  try {
    assert.equal(actual, want);
    passed += 1;
  } catch {
    failed += 1;
    console.error("FAIL " + name + ": got " + JSON.stringify(actual) + ", want " + JSON.stringify(want));
  }
}

// Plain text and empty input.
check("plain text unchanged", stripEmoji("hello world"), "hello world");
check("empty string", stripEmoji(""), "");
check("only spaces", stripEmoji("   "), "");

// Single emoji, ZWJ sequence, skin tone, flag, keycap.
check("single emoji removed", stripEmoji("hi \u{1F600} there"), "hi  there");
check("ZWJ family removed", stripEmoji("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}"), "");
check("skin tone removed", stripEmoji("\u{1F44D}\u{1F3FD} ok"), "ok");
check("flag removed", stripEmoji("\u{1F1E7}\u{1F1E9} Dhaka"), "Dhaka");
check("keycap leaves digit", stripEmoji("press 1\u{FE0F}\u{20E3} now"), "press 1 now");
check("sun with VS16 removed", stripEmoji("\u{2600}\u{FE0F}"), "");
check("subdivision flag removed", stripEmoji("\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"), "");
check("only emoji", stripEmoji("\u{1F600}\u{1F600}"), "");
check("whitespace after strip", stripEmoji(" \u{1F600} "), "");
check("text symbols removed", stripEmoji("\u{00A9} 2026 \u{00AE} \u{2122}"), "2026");
check(
  "mixed text keeps words and paths",
  stripEmoji("Bug \u{1F600} fixed \u{2705} in lib/foo.js:12"),
  "Bug  fixed  in lib/foo.js:12",
);

// Fail-closed: lone surrogates pass through, never throw.
check("lone high surrogate kept", stripEmoji("a\uD800b"), "a\uD800b");
check("lone low surrogate kept", stripEmoji("x\uDC00y"), "x\uDC00y");

// Non-string input returns "" (callers chain .slice()/.trim() on it).
check("null input", stripEmoji(null), "");
check("undefined input", stripEmoji(undefined), "");
check("number input", stripEmoji(42), "");
check("object input", stripEmoji({}), "");
check("array input", stripEmoji([]), "");

// The old regex deleted these; the new one must not.
check("CJK kept", stripEmoji("\u{4F60}\u{597D}\u{4E16}\u{754C}"), "\u{4F60}\u{597D}\u{4E16}\u{754C}");
check("Hangul kept", stripEmoji("\u{C548}\u{B155}\u{D558}\u{C138}\u{C694}"), "\u{C548}\u{B155}\u{D558}\u{C138}\u{C694}");
check(
  "CJK kept, emoji gone",
  stripEmoji("\u{4F60}\u{597D} \u{1F600}"),
  "\u{4F60}\u{597D}",
);
check(
  "Bengali kept, emoji gone",
  stripEmoji("\u{0986}\u{09AE}\u{09BF} \u{09AC}\u{09BE}\u{0982}\u{09B2}\u{09BE} \u{1F600}"),
  "\u{0986}\u{09AE}\u{09BF} \u{09AC}\u{09BE}\u{0982}\u{09B2}\u{09BE}",
);

// Deliberate narrowing: plain arrows and technical symbols are not emoji.
check("plain arrow kept", stripEmoji("A \u{2192} B"), "A \u{2192} B");
check("technical symbol kept", stripEmoji("\u{2300} 10mm"), "\u{2300} 10mm");
check("digit alone kept", stripEmoji("7"), "7");

console.log("\npassed=" + passed + " failed=" + failed);
if (failed) process.exitCode = 1;
