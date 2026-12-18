"use strict";

// Safe arithmetic used by the calculate tool: numbers, + - * / ( ), unary
// minus. No eval, no identifiers, no calls. Division by zero is an error.
function safeCalculate(expression) {
  const text = String(expression || "");
  let pos = 0;
  function skipSpace() {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  }
  function peek() {
    skipSpace();
    return text[pos];
  }
  function parseNumber() {
    skipSpace();
    const start = pos;
    while (pos < text.length && /[0-9.]/.test(text[pos])) pos += 1;
    if (pos === start) return { ok: false, reason: "bad-expression" };
    const num = Number(text.slice(start, pos));
    if (!Number.isFinite(num)) return { ok: false, reason: "bad-expression" };
    return { ok: true, value: num };
  }
  function parsePrimary() {
    skipSpace();
    if (text[pos] === "(") {
      pos += 1;
      const inner = parseSum();
      if (!inner.ok) return inner;
      skipSpace();
      if (text[pos] !== ")") return { ok: false, reason: "bad-expression" };
      pos += 1;
      return inner;
    }
    if (text[pos] === "-") {
      pos += 1;
      const operand = parsePrimary();
      if (!operand.ok) return operand;
      return { ok: true, value: -operand.value };
    }
    return parseNumber();
  }
  function parseProduct() {
    let left = parsePrimary();
    if (!left.ok) return left;
    for (;;) {
      skipSpace();
      const op = text[pos];
      if (op !== "*" && op !== "/") return left;
      pos += 1;
      const right = parsePrimary();
      if (!right.ok) return right;
      if (op === "*") left = { ok: true, value: left.value * right.value };
      else {
        if (right.value === 0) return { ok: false, reason: "divide-by-zero" };
        left = { ok: true, value: left.value / right.value };
      }
      if (!Number.isFinite(left.value)) return { ok: false, reason: "bad-expression" };
    }
  }
  function parseSum() {
    let left = parseProduct();
    if (!left.ok) return left;
    for (;;) {
      skipSpace();
      const op = text[pos];
      if (op !== "+" && op !== "-") return left;
      pos += 1;
      const right = parseProduct();
      if (!right.ok) return right;
      left = { ok: true, value: op === "+" ? left.value + right.value : left.value - right.value };
      if (!Number.isFinite(left.value)) return { ok: false, reason: "bad-expression" };
    }
  }
  const result = parseSum();
  if (!result.ok) return result;
  skipSpace();
  if (pos !== text.length) return { ok: false, reason: "bad-expression" };
  return { ok: true, result: result.value };
}

module.exports = { safeCalculate };
