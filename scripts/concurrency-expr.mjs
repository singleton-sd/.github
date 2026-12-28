// Evaluates a documented caller's concurrency group expression the way
// GitHub does: && and || return an operand, startsWith ignores case. For
// tests of the caller snippets in docs/ (.github#219, .github#303).
import assert from "node:assert/strict";

/** The folded `group: >-` expression under `indent` spaces in a YAML block. */
export function foldedGroup(block, indent) {
  const pad = " ".repeat(indent);
  const m = new RegExp(`^${pad}group: >-\\n((?:${pad}  .*\\n)+)`, "m").exec(
    block,
  );
  assert.ok(m, `no folded group: at indent ${indent}`);
  const expr = m[1]
    .split("\n")
    .map((l) => l.trim())
    .join(" ")
    .trim();
  assert.match(expr, /^\$\{\{ .* \}\}$/);
  return expr;
}

export function evalGroup(expr, github) {
  const js = expr
    .slice(3, -2)
    .replace(/\bgithub(\.[a-z_]+)+/g, (ref) => `ctx(${JSON.stringify(ref)})`);
  assert.doesNotMatch(
    js.replace(/'[^']*'/g, ""),
    /[;`{}]|=>|\bnew\b/,
    "only an expression",
  );
  const ctx = (ref) =>
    ref
      .split(".")
      .slice(1)
      .reduce((o, k) => (o == null ? undefined : o[k]), github);
  const startsWith = (a, b) =>
    String(a ?? "")
      .toLowerCase()
      .startsWith(String(b).toLowerCase());
  const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[i]));
  return new Function("ctx", "startsWith", "format", `return (${js});`)(
    ctx,
    startsWith,
    format,
  );
}
