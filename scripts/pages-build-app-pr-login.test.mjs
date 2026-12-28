// .github#234: pages-build-app.yml's config job (the only job with
// id-token: write) runs only for a push or workflow_dispatch on the caller's
// default branch, whatever the caller passes as app_config, so no pull
// request run logs in (rules/ci.md): not pull_request or pull_request_target,
// nor the review, comment or workflow_run runs a pull request starts. The
// build job still runs when config is skipped on purpose, and its
// APP_CONFIG_ENABLED follows the config job's condition, so pages-env-apply
// expects no values instead of failing on a missing count.
//
// This evaluates the workflow's own expressions with a small evaluator for
// the GitHub expression syntax they use.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'pages-build-app.yml');
const text = readFileSync(file, 'utf8');

function jobBlock(name) {
  const jobs = text.split('\njobs:\n')[1];
  const m = jobs.match(new RegExp(`(?:^|\\n)  ${name}:\\n((?:(?:    .*)?\\n)*)`));
  assert.ok(m, `job ${name} not found`);
  return m[1];
}

function oneExpr(block, re, what) {
  const found = [...block.matchAll(re)];
  assert.equal(found.length, 1, `expected one ${what}, found ${found.length}`);
  return found[0][1];
}

const EXPR = /^\$\{\{\s*([\s\S]*?)\s*\}\}$/;
function unwrap(raw) {
  const m = raw.trim().match(EXPR);
  assert.ok(m, `not a single expression: ${raw}`);
  return m[1];
}

// --- A small evaluator: literals, context paths, cancelled(), format(),
// !, ==, !=, &&, ||, ( ).
function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const two = src.slice(i, i + 2);
    if (['&&', '||', '==', '!='].includes(two)) { out.push({ op: two }); i += 2; continue; }
    if ('()!,'.includes(c)) { out.push({ op: c }); i++; continue; }
    if (c === "'") {
      let s = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new Error('unterminated string');
        if (src[i] === "'" && src[i + 1] === "'") { s += "'"; i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        s += src[i++];
      }
      out.push({ lit: s });
      continue;
    }
    const id = src.slice(i).match(/^[A-Za-z_][\w.-]*/);
    if (id) { out.push({ id: id[0] }); i += id[0].length; continue; }
    throw new Error(`unexpected character ${c} in ${src}`);
  }
  return out;
}

// Objects (github.event.pull_request) are truthy, as in GitHub.
const truthy = (v) => !(v === false || v === null || v === undefined || v === '' || v === 0 || Number.isNaN(v));
function equal(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return Number(a) === Number(b);
}

function evaluate(src, ctx) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const take = (op) => {
    if (!peek() || peek().op !== op) throw new Error(`expected ${op} in ${src}`);
    p++;
  };
  function primary() {
    const t = toks[p++];
    if (!t) throw new Error(`unexpected end of ${src}`);
    if (t.op === '(') { const v = or(); take(')'); return v; }
    if (t.op === '!') return !truthy(primary());
    if ('lit' in t) return t.lit;
    if (t.id === 'true') return true;
    if (t.id === 'false') return false;
    if (t.id === 'null') return null;
    if (peek() && peek().op === '(') {
      take('(');
      const args = [];
      while (peek() && peek().op !== ')') {
        args.push(or());
        if (peek() && peek().op === ',') p++;
      }
      take(')');
      if (t.id === 'format') {
        const [fmt, ...rest] = args;
        return String(fmt).replace(/\{(\d+)\}/g, (_, n) => (rest[n] == null ? '' : String(rest[n])));
      }
      if (!(t.id in ctx.functions)) throw new Error(`unknown function ${t.id}`);
      return ctx.functions[t.id];
    }
    if (!(t.id in ctx.values)) throw new Error(`unknown context ${t.id} in ${src}`);
    return ctx.values[t.id];
  }
  function cmp() {
    let v = primary();
    while (peek() && (peek().op === '==' || peek().op === '!=')) {
      const op = toks[p++].op;
      const r = primary();
      v = op === '==' ? equal(v, r) : !equal(v, r);
    }
    return v;
  }
  function and() {
    let v = cmp();
    while (peek() && peek().op === '&&') { p++; const r = cmp(); v = truthy(v) ? r : v; }
    return v;
  }
  function or() {
    let v = and();
    while (peek() && peek().op === '||') { p++; const r = and(); v = truthy(v) ? v : r; }
    return v;
  }
  const v = or();
  if (p !== toks.length) throw new Error(`trailing tokens in ${src}`);
  return v;
}

const config = jobBlock('config');
const build = jobBlock('build');
const configIf = unwrap(oneExpr(config, /^    if: (.+)$/gm, 'config job if:'));
const buildIf = unwrap(oneExpr(build, /^    if: (.+)$/gm, 'build job if:'));
const enabledExpr = unwrap(oneExpr(build, /^ +APP_CONFIG_ENABLED: (.+)$/gm, 'APP_CONFIG_ENABLED'));
const readExpr = unwrap(oneExpr(build, /^ +APP_CONFIG_READ: (.+)$/gm, 'APP_CONFIG_READ'));

const EVENTS = [
  'push',
  'workflow_dispatch',
  'pull_request',
  'pull_request_target',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'workflow_run',
  'merge_group',
  'schedule',
  'repository_dispatch',
];
const REFS = ['refs/heads/main', 'refs/heads/feature', 'refs/pull/7/merge', 'refs/tags/v1.0.0'];

function ctx({ appConfig, event, ref = 'refs/heads/main', defaultBranch = 'main', configResult = '', cancelled = false }) {
  return {
    values: {
      'inputs.app_config': appConfig,
      'github.event_name': event,
      'github.ref': ref,
      // schedule runs have no repository in the event; null then.
      'github.event.repository.default_branch': defaultBranch,
      'needs.config.result': configResult,
    },
    functions: { cancelled },
  };
}

test('the evaluator follows GitHub semantics for the operators used', () => {
  const c = ctx({ appConfig: true, event: 'Push' });
  assert.equal(evaluate("github.event_name == 'push'", c), true); // case-insensitive
  assert.equal(evaluate("inputs.app_config && github.event_name != 'push'", c), false);
  assert.equal(evaluate("false && 'x'", c), false);
  assert.equal(evaluate("'' || 'x'", c), 'x');
  assert.equal(evaluate('!(inputs.app_config)', c), false);
  assert.equal(evaluate("format('refs/heads/{0}', github.event.repository.default_branch)", c), 'refs/heads/main');
  assert.equal(evaluate("format('refs/heads/{0}', github.event.repository.default_branch)", ctx({ appConfig: true, event: 'schedule', defaultBranch: null })), 'refs/heads/');
  assert.throws(() => evaluate('github.sha', c), /unknown context/);
});

function check(c, expected) {
  assert.equal(truthy(evaluate(configIf, c)), expected, 'config job if:');
  // Rendered into the env, so it must be the boolean itself.
  assert.equal(String(evaluate(enabledExpr, c)), String(expected), 'APP_CONFIG_ENABLED');
  const at = (over) => truthy(evaluate(buildIf, { ...c, values: { ...c.values, ...over.values }, functions: { ...c.functions, ...over.functions } }));
  const result = expected ? 'success' : 'skipped';
  assert.equal(at({ values: { 'needs.config.result': result } }), true, `build after config ${result}`);
  assert.equal(at({ values: { 'needs.config.result': 'failure' } }), false, 'build after config failure');
  assert.equal(at({ values: { 'needs.config.result': 'cancelled' } }), false, 'build after config cancelled');
  assert.equal(at({ values: { 'needs.config.result': result }, functions: { cancelled: true } }), false, 'build in a cancelled run');
  if (expected) {
    // A config job that should have run but was skipped must not become a
    // build with no values.
    assert.equal(at({ values: { 'needs.config.result': 'skipped' } }), false, 'build after an unexpected skip');
  }
  // The summary's APP_CONFIG_READ (.github#241) renders the same boolean
  // as APP_CONFIG_ENABLED for the config result this scenario implies, so
  // a second way for config to succeed without reading fails here.
  const read = evaluate(readExpr, { ...c, values: { ...c.values, 'needs.config.result': result } });
  assert.equal(String(read), String(expected), 'APP_CONFIG_READ');
}

for (const event of EVENTS) {
  for (const ref of REFS) {
    for (const appConfig of [true, false]) {
      const expected = appConfig && ['push', 'workflow_dispatch'].includes(event) && ref === 'refs/heads/main';
      test(`${event} on ${ref}, app_config ${appConfig}: config ${expected ? 'runs' : 'is skipped'} and the build follows`, () => {
        check(ctx({ appConfig, event, ref }), expected);
      });
    }
  }
}

test('the default branch is read from the event, not assumed to be main', () => {
  check(ctx({ appConfig: true, event: 'push', ref: 'refs/heads/trunk', defaultBranch: 'trunk' }), true);
  check(ctx({ appConfig: true, event: 'push', ref: 'refs/heads/main', defaultBranch: 'trunk' }), false);
  // No default branch in the event: never a login.
  check(ctx({ appConfig: true, event: 'push', ref: 'refs/heads/main', defaultBranch: null }), false);
});

test('config is still the only job with id-token: write', () => {
  assert.match(config, /^      id-token: write$/m);
  assert.doesNotMatch(build, /id-token/);
});

// .github#238: the job summary's APP_CONFIG_READ reports the config job's
// result, not a fourth copy of the condition that could drift.
// check() asserts it against APP_CONFIG_ENABLED in every scenario.
test('the job summary reports whether the config job read the store', () => {
  assert.equal(readExpr, "needs.config.result == 'success'");
});

test('the read condition is written in exactly three places, all equal', () => {
  // The config job's if:, inside the build job's if:, and APP_CONFIG_ENABLED
  // (the workflow header says three; keep them equal).
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.equal(code.split(configIf).length - 1, 3, 'copies of the config condition');
  assert.equal(enabledExpr, configIf, 'APP_CONFIG_ENABLED');
  assert.ok(buildIf.includes(`!(${configIf})`), 'build job if: negates the same condition');
  assert.match(text, /keep the three\n# copies equal/, 'workflow header count');
});
