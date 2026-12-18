"use strict";

// Emoji Strip Utility — Phase AB (P2 gap #48).
//
// The old gateway (zombiebd api.js:4002) stripped emoji from progress and
// status text before it reached a client: agent-done snippets, the
// "Verifying ..."/"Checking evidence: ..." messages, and the SSE
// pushLog/pushOutput chunks. It never touched the model answer, the user
// input, or stored data, and this port keeps that boundary: stripEmoji
// runs only on diagnostic strings — the agent-call skipped snippets and
// the mission verifyCodeClaims issue strings. Answers, inputs, file
// contents, memory/SSOT/syllabus and search results are never stripped.
//
// The old regex had one real bug, fixed here: the range
// U+24C2-U+1F251 spans U+24C2..U+1F251, which includes CJK Unified
// Ideographs (U+4E00..U+9FFF) and Hangul syllables (U+AC00..U+D7A3) — it
// deleted Chinese/Japanese/Korean text from progress messages (verified:
// the old regex turns a CJK string and a Hangul string into ""). The
// ranges below are the same set the old code intended, with that range
// replaced by its precise member U+24C2 alone (the enclosed-ideograph
// block is already inside U+1F000-U+1FAFF), plus two things the old
// regex missed: U+20E3 (keycap combiner — the old code left a dangling
// combiner after the digit) and the tag range U+E0020-U+E007F
// (subdivision flags like England), and the text-presentation emoji the
// old list missed (U+00A9, U+00AE, U+2122, U+2139, U+203C, U+2049,
// U+2194-U+21AA). The broad U+2300-U+23FF range from the old regex is
// deliberately NOT copied: it holds technical symbols (U+2300, U+2303,
// U+2304) that are not emoji.

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B05}-\u{2B07}\u{2B1B}\u{2B1C}\u{2B50}\u{2B55}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{00A9}\u{00AE}\u{203C}\u{2049}\u{2122}\u{2139}\u{2194}-\u{21AA}\u{231A}\u{231B}\u{2328}\u{23CF}\u{23E9}-\u{23F3}\u{23F8}-\u{23FA}\u{24C2}\u{25AA}\u{25AB}\u{25B6}\u{25C0}\u{25FB}-\u{25FE}\u{2934}\u{2935}\u{3030}\u{303D}\u{3297}\u{3299}\u{E0020}-\u{E007F}]/gu;

// Remove emoji from a display/diagnostic string. Pure, never throws:
// non-string input returns "" (callers chain .slice()/.trim() on the
// result), and if the replace itself ever fails the input is returned
// unchanged. A lone surrogate passes through untouched — the `u`-flag
// regex does not throw on it, and the catch is belt-and-braces.
// Digits survive keycap stripping ("1" + VS16 + keycap -> "1"): only
// the keycap presentation is removed, never the digit.
function stripEmoji(str) {
  if (typeof str !== "string") return "";
  if (!str) return "";
  try {
    return str.replace(EMOJI_RE, "").trim();
  } catch {
    return str;
  }
}

module.exports = { stripEmoji };
