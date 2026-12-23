#!/usr/bin/env node
/**
 * Node must be set up before a step runs it (.github#133). On the
 * self-hosted singleton-home-1 runners Node is only in the tool cache, so it
 * is not on PATH until actions/setup-node (directly, or through
 * actions/setup-pnpm-node) has run in the same job. A `run:` step that calls
 * node, npm, npx, pnpm or corepack before that fails with exit 127.
 *
 * A step that uses one of this repo's composite actions (./actions/NAME, or
 * the ./.github-workflows-src checkout of it) counts as running Node when
 * the composite runs Node before setting it up itself (app-config-read).
 *
 * Composites nested inside a local composite are followed too, and a local
 * composite that sets Node up itself counts as a setup.
 *
 * A setup step with an if: makes Node ready only for later steps with the
 * same if: (as in autofix's fix job); any other later step still needs an
 * unconditional setup. In a composite any setup counts, whatever its if:.
 * The generated "Lock nested pin" steps (if: github.run_attempt == 0) never
 * run, and a setup with continue-on-error: true may not have run, so
 * neither counts.
 *
 * Checks every job of the shared (workflow_call) workflows. The self-*
 * workflows run on GitHub-hosted runners in this public repo and are
 * skipped.
 *
 * A run step that calls one of this repo's scripts with bash, sh, source
 * or . (through the .github-workflows-src checkout, or a composite's
 * REPO_ROOT or GITHUB_ACTION_PATH/../.., such as
 * bash .github-workflows-src/scripts/npm-publish.sh or
 * bash "${REPO_ROOT}/scripts/npm-publish.sh") counts as running Node when
 * that script, or a sibling script it calls, runs it (.github#137). In a
 * script, comments, heredoc bodies, echo and printf text, quoted text
 * outside $( ) (except a bash -c or sh -c argument) and lookups
 * (command -v npm, type, which, hash) are ignored. The script is read from
 * this checkout, whatever ref the caller pins.
 *
 * Remote refs to this repo's actions (singleton-sd/.github/actions/X@REF)
 * are read as the local actions/X, also at this checkout (.github#137).
 *
 * What it cannot see: third-party actions that need Node on PATH; a script
 * run directly (./scripts/x.sh, without bash), from a copy in another
 * directory or through a variable that holds its path; a bare
 * scripts/x.sh (read as the caller's); Node run from a heredoc fed to a
 * shell; if: conditions that differ in text but mean the same; a same-text
 * if: whose value changes between the setup and the later step (env or
 * step outputs written in between); a composite whose conditional setups
 * do not cover every case; and Node that a runner image or job container
 * already puts on PATH.
 *
 * Usage: node scripts/check-node-setup.mjs [--root DIR] [FILE...]
 * Exit 0 pass, 1 a step runs Node before setup, 2 usage or parse problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { loadYaml } from "./check-caller-contract.mjs";

// A command word, not part of a path or name (node_modules, .node, --node).
const NODE_COMMAND = /(?:^|[\s;&|(`"'])(node|npm|npx|pnpm|corepack)(?=[\s"']|$)/;
const SETUP_USES = /^(?:actions\/setup-node@|(?:\.\/(?:[^@]*\/)?|singleton-sd\/\.github\/)actions\/setup-pnpm-node\/?(?:@|$))/;
const NEVER_RUNS = /github\.run_attempt\s*==\s*0/;

/** A shell line without its comment: a # that starts a word outside quotes. */
export function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "\\") i += 1;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  // A quote left open (an apostrophe in prose, a string spanning lines):
  // fall back to dropping from the first word-starting #.
  return quote ? line.replace(/(^|\s)#.*$/, "$1") : line;
}

/**
 * A line without its echo and printf commands, so prose such as
 * echo "pnpm comes from package.json" is not read as a command. Splits on
 * ;, & and | outside quotes; an echo with $( or a backtick is kept.
 */
export function dropEcho(line) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "\\") i += 1;
    else if (c === "'" || c === '"') quote = c;
    else if (c === ";" || c === "&" || c === "|") {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  // A quote left open (an apostrophe in prose): keep the line as it is.
  if (quote) return line;
  parts.push(line.slice(start));
  return parts
    .filter((part) => !/^\s*(?:echo|printf)(?:\s|$)/.test(part) || /\$\(|`/.test(part))
    .join(" ; ");
}

/**
 * The Node command a run script calls, or null. Comments and echo/printf
 * text are ignored.
 */
export function nodeCommand(script) {
  for (const raw of String(script).split("\n")) {
    const line = dropEcho(stripComment(raw));
    const m = NODE_COMMAND.exec(line);
    if (m) return m[1];
  }
  return null;
}

// bash, sh, source or . in command position (after env assignments), so
// shellcheck -s bash x.sh or git add . x.sh is not a script run.
const SCRIPT_RUNNER =
  /(?:^|[;&|({`"']|(?:^|\s)(?:then|do|else|if|while|until|exec|time|!|env|sudo|nohup|command))\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:bash|sh|source|\.)\s+/g;
const SHELL_OPTIONS =
  /^(?:(?:--(?:rcfile|init-file)\s+\S+|--[a-z-]*|[-+][A-Za-z]*[oO]\s+\w+|[-+][A-Za-z]+)\s+)*/;
// A step's path into this repo: the .github-workflows-src checkout (or its
// ${RUNNER_TEMP}/github-workflows-src copy), or a
// composite's REPO_ROOT or GITHUB_ACTION_PATH/../.. (never the caller's).
const STEP_SCRIPT_DIR =
  /(?:\.?github-workflows-src\/|\$\{?REPO_ROOT\}?\/|(?:GITHUB_ACTION_PATH\}?|github\.action_path\s*\}\})\/\.\.\/\.\.\/|GITHUB_ACTION_PATH\}?\/\.\.\/\.\.\s*&&\s*pwd\)\/)scripts\/$/;
// A script's own directory: $(dirname "$0")/ or $(dirname "${BASH_SOURCE[0]}")/
// or ${BASH_SOURCE%/*}/.
const SELF_DIR = /^(?:\$\(dirname \$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?\)\/|\$\{BASH_SOURCE(?:\[0\])?%\/\*\}\/)$/;
// NAME="$(cd "$(dirname "${BASH_SOURCE[0]}")[/..]" && pwd)" or
// NAME="$(dirname "$0")" (also with "$0", or inside ${1:-...}).
const SELF_DIR_VAR =
  /(?:^|[\s;])(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\$\(cd\s+(?:\$\{1:-)?)?\$\(dirname \$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?\)(\/\.\.)?(?=\/?\s*(?:&&|;|\)|\}|$))/;

/**
 * The variables a script sets to its own directory (dirs) or to the repo
 * root above it (roots).
 */
function selfDirVars(lines) {
  const dirs = new Set();
  const roots = new Set();
  for (const line of lines) {
    const m = SELF_DIR_VAR.exec(line.replace(/["']/g, ""));
    if (m) (m[2] ? roots : dirs).add(m[1]);
  }
  return { dirs, roots };
}

/** True when before (quotes removed) is a script's path to a sibling. */
function isSiblingDir(before, vars) {
  if (SELF_DIR.test(before)) return true;
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\/(scripts\/)?$/.exec(before);
  return Boolean(m && (m[2] ? vars.roots : vars.dirs).has(m[1]));
}
// Text ending in bash -c or sh -c (options allowed) before its argument.
const SHELL_C = /(?:^|[\s;&|(`"'])(?:bash|sh)\s+(?:-[A-Za-z-]+\s+)*-[A-Za-z]*c\s+$/;
const LOOKUP = /(?:^|[\s;&|(`])(?:command\s+-[vV]|type(?:\s+-[a-zA-Z]+)?|which|hash)\s+\S+/g;
// The right side of a test comparison ([ "$x" != npm ]).
const COMPARED = /\s(?:==?|!=)\s+(?![^\s]*(?:\$\(|`))\S+/g;
const SCRIPT_FILE = /([A-Za-z0-9_.-]+\.sh)(?![A-Za-z0-9_.-])/;

/**
 * A script without comments and heredoc bodies. Quotes and $( ) are
 * followed across lines and nested, so a # or << inside a string is left
 * alone. Line continuations outside quotes are joined, CRLF is read as LF
 * and << in (( )) is a shift. With
 * blankQuotes true, the text of a quoted string is dropped and only the
 * $( ) and backtick parts of a double-quoted one are kept, so
 * fail "npm rejects it" or a python3 -c '...' body is not read as a command;
 * with blankQuotes "prose", only quoted text with a space is dropped, so a
 * quoted path stays. The argument of bash -c or sh -c is always kept.
 */
export function stripScript(text, { blankQuotes = false } = {}) {
  const src = String(text).replace(/\r\n/g, "\n");
  const heredocs = [];
  let i = 0;

  // Skip each pending heredoc body after a newline, up to its tag line.
  // An unquoted tag's body still runs its $( ) and backtick parts: keep
  // those, one line each.
  function skipHeredocs() {
    let kept = "";
    while (heredocs.length > 0 && i < src.length) {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      const line = src.slice(i, stop);
      const { tag, tabs, quoted } = heredocs[0];
      if ((tabs ? line.replace(/^\t+/, "") : line) === tag) heredocs.shift();
      else if (!quoted) for (const sub of line.match(/\$\([^()]*\)|`[^`]*`/g) ?? []) kept += `${sub}\n`;
      i = stop + 1;
    }
    return kept;
  }

  // Shell text until close (")" for $(, "`" for a backtick, "" for the end).
  function shell(close) {
    let out = "";
    let depth = 0;
    let cases = 0;
    while (i < src.length) {
      const c = src[i];
      // A case pattern's ) does not close $( ).
      const word = /^(?:(case)\s+[^\s;]+\s+in(?=[\s;]|$)|(esac)(?=[\s;)]|$))/.exec(src.slice(i, i + 200));
      if (word && (i === 0 || /[\s;&|(]/.test(src[i - 1]))) {
        cases = Math.max(0, cases + (word[1] ? 1 : -1));
        out += word[1] ? "case" : "esac";
        i += 4;
        continue;
      }
      if (close && c === close && depth === 0 && (close !== ")" || cases === 0)) return out;
      if (c === "$" && src[i + 1] === "'") {
        // ANSI-C $'...': a backslash escapes the next character.
        let j = i + 2;
        while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
        out += blankQuotes ? "''" : src.slice(i, j + 1);
        i = j + 1;
      } else if (c === "'" && src.indexOf("'", i + 1) >= 0) {
        const stop = src.indexOf("'", i + 1) + 1;
        const quoted = src.slice(i, stop);
        out += keep(quoted.slice(1, -1), out) ? quoted : "''";
        i = stop;
      } else if (c === '"') {
        i += 1;
        out += `"${doubleQuoted(SHELL_C.test(out))}"`;
        i += 1;
      } else if (src.startsWith("((", i) || src.startsWith("$((", i)) {
        out += arithmetic();
      } else if (c === "$" && src[i + 1] === "(") {
        i += 2;
        out += `$(${shell(")")})`;
        i += 1;
      } else if (c === "`" && close !== "`") {
        i += 1;
        out += `\`${shell("`")}\``;
        i += 1;
      } else if (c === "\\") {
        // A line continuation joins the next line.
        out += src[i + 1] === "\n" ? " " : src.slice(i, i + 2);
        i += 2;
      } else if (c === "#" && (i === 0 || /[\s;&|(]/.test(src[i - 1]))) {
        const end = src.indexOf("\n", i);
        i = end < 0 ? src.length : end;
      } else if (src.startsWith("<<<", i)) {
        // A here-string, not a heredoc.
        out += "<<<";
        i += 3;
      } else if (c === "<" && src.startsWith("<<", i)) {
        const m = /^<<(-?)\s*(\\?)(['"]?)([A-Za-z_][^\s;&|<>()'"]*)\3/.exec(src.slice(i));
        const opener = m ? m[0] : "<<";
        if (m) heredocs.push({ tag: m[4], tabs: m[1] === "-", quoted: Boolean(m[2] || m[3]) });
        out += opener;
        i += opener.length;
      } else {
        if (c === "(") depth += 1;
        else if (c === ")" && depth > 0) depth -= 1;
        out += c;
        i += 1;
        if (c === "\n") out += skipHeredocs();
      }
    }
    return out;
  }

  // (( )) or $(( )) as it is: a << in it is a shift, not a heredoc.
  function arithmetic() {
    const start = i;
    let j = src.indexOf("((", i) + 2;
    for (let level = 2; j < src.length && level > 0; j += 1) {
      if (src[j] === "(") level += 1;
      else if (src[j] === ")") level -= 1;
    }
    i = j;
    return src.slice(start, j);
  }

  // Whether quoted literal text stays: always without blankQuotes and for
  // a bash -c or sh -c argument; in "prose" mode when it has no space
  // outside a ${{ }} expression.
  // before is the text so far, or true for a -c argument.
  function keep(literal, before) {
    if (!blankQuotes || before === true || SHELL_C.test(before)) return true;
    return blankQuotes === "prose" && !/\s/.test(literal.replace(/\$\{\{[^}]*\}\}/g, ""));
  }

  // The inside of a double-quoted string, up to its closing quote.
  function doubleQuoted(command) {
    const r = parts('"');
    return keep(r.literal, command) ? r.out : r.subs;
  }

  // Double-quoted text up to stop ('"', or the first "}", which ends a
  // ${...}): all of it (out), its literal text and its $( ), backtick and
  // $(( )) parts (subs). In ${x:-"..."} the inner quotes do not end the
  // string, and a ' is a plain character. A ${{ }} expression is kept as
  // it is, quotes and all.
  function parts(stop) {
    let out = "";
    let literal = "";
    let subs = "";
    const add = (text, sub = false) => {
      out += text;
      if (sub) subs += text;
      else literal += text;
    };
    while (i < src.length) {
      const c = src[i];
      if (c === stop) break;
      if (src.startsWith("${{", i)) {
        const end = src.indexOf("}}", i);
        const stopAt = end < 0 ? src.length : end + 2;
        add(src.slice(i, stopAt));
        i = stopAt;
      } else if (src.startsWith("$((", i)) {
        add(arithmetic(), true);
      } else if (src.startsWith("${", i)) {
        i += 2;
        const r = parts("}");
        i += 1;
        out += `\${${r.out}}`;
        literal += `\${${r.literal}}`;
        subs += r.subs;
      } else if (stop === "}" && c === '"') {
        i += 1;
        const r = parts('"');
        i += 1;
        out += `"${r.out}"`;
        literal += `"${r.literal}"`;
        subs += r.subs;
      } else if (c === "$" && src[i + 1] === "(") {
        i += 2;
        const sub = `$(${shell(")")})`;
        i += 1;
        add(sub, true);
      } else if (c === "`") {
        i += 1;
        const sub = `\`${shell("`")}\``;
        i += 1;
        add(sub, true);
      } else {
        const piece = c === "\\" ? src.slice(i, i + 2) : c;
        add(piece);
        i += piece.length;
      }
    }
    return { out, literal, subs };
  }

  return shell("");
}

/**
 * The scripts/NAME.sh files a shell text runs with bash, sh, source or .
 * In a step (inScript false) the path must point into this repo
 * (.github-workflows-src/scripts/, or a composite's REPO_ROOT or
 * GITHUB_ACTION_PATH); in a script (inScript true) it must be a sibling:
 * through $(dirname "$0"), ${BASH_SOURCE%/*} or a variable the script sets
 * from them (SCRIPTS=..., or repo_root=.../.. then ${repo_root}/scripts/).
 */
export function scriptCalls(text, inScript = false) {
  const names = [];
  const lines = stripScript(text, { blankQuotes: "prose" }).split("\n");
  const vars = inScript ? selfDirVars(stripScript(text).split("\n")) : null;
  for (const raw of lines) {
    const line = dropEcho(raw);
    for (const m of line.matchAll(SCRIPT_RUNNER)) {
      const rest = line.slice(m.index + m[0].length);
      const file = SCRIPT_FILE.exec(rest);
      if (!file) continue;
      // Shell options first (bash -e, bash -euo pipefail), then the path.
      // bash -n only checks the syntax.
      const head = rest.slice(0, file.index);
      const options = SHELL_OPTIONS.exec(head)[0];
      if (/(?:^|\s)-[A-Za-z]*n/.test(options)) continue;
      const before = head.slice(options.length);
      const bare = before.replace(/\$\([^()]*\)|\$\{[^}]*\}/g, "").replace(/"[^"]*"|'[^']*'/g, "");
      if (/[\s;&|]/.test(bare)) continue;
      // Quotes around a part of the path ("${REPO_ROOT}"/scripts/) do not matter.
      const path = before.replace(/["']/g, "");
      if (inScript ? !isSiblingDir(path, vars) : !STEP_SCRIPT_DIR.test(path)) continue;
      if (!names.includes(file[1])) names.push(file[1]);
    }
  }
  return names;
}

/**
 * The Node command scripts/NAME.sh runs, directly or through a script it
 * calls, or null.
 */
export function scriptNodeCommand(name, root, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const path = join(root, "scripts", basename(name));
  if (!existsSync(path)) return null;
  const source = readFileSync(path, "utf8");
  for (const raw of stripScript(source, { blankQuotes: true }).split("\n")) {
    // command -v npm, type node, which pnpm and hash npm only look Node up,
    // and [ "$x" = npm ] only compares a word.
    const m = NODE_COMMAND.exec(dropEcho(raw).replace(LOOKUP, " ").replace(COMPARED, " "));
    if (m) return `${m[1]} (in scripts/${name})`;
  }
  for (const next of scriptCalls(source, true)) {
    const found = scriptNodeCommand(next, root, seen);
    if (found) return `${found} (in scripts/${name})`;
  }
  return null;
}

/**
 * The Node command a run step calls, itself or (with root) through one of
 * this repo's scripts, or null.
 */
export function runNodeCommand(script, root = null) {
  const direct = nodeCommand(script);
  if (direct || !root) return direct;
  const seen = new Set();
  for (const name of scriptCalls(script)) {
    const found = scriptNodeCommand(name, root, seen);
    if (found) return found;
  }
  return null;
}

/**
 * True when the step sets Node up: setup-node or setup-pnpm-node, or (with
 * root) one of this repo's local composites that does so itself.
 */
export function isNodeSetup(step, root = null) {
  if (!step || typeof step.uses !== "string") return false;
  if (step["continue-on-error"] === true) return false;
  if (NEVER_RUNS.test(String(step.if ?? ""))) return false;
  if (SETUP_USES.test(step.uses.trim())) return true;
  // A composite counts only when nothing in it runs Node before its setup.
  if (!root || !compositeSetsUpNode(step.uses, root, new Set())) return false;
  return compositeNodeCommand(step.uses, root) === null;
}

function loadComposite(uses, root) {
  const m = LOCAL_ACTION.exec(String(uses ?? "").trim());
  if (!m) return null;
  const name = m[1] ?? m[2];
  const path = join(root, "actions", name, "action.yml");
  if (!existsSync(path)) return null;
  const action = loadYaml(readFileSync(path, "utf8"));
  return { name, steps: Array.isArray(action?.runs?.steps) ? action.runs.steps : [] };
}

function compositeSetsUpNode(uses, root, seen) {
  const composite = loadComposite(uses, root);
  if (!composite || seen.has(composite.name)) return false;
  seen.add(composite.name);
  return composite.steps.some(
    (step) =>
      typeof step?.uses === "string" &&
      step["continue-on-error"] !== true &&
      !NEVER_RUNS.test(String(step.if ?? "")) &&
      (SETUP_USES.test(step.uses.trim()) || compositeSetsUpNode(step.uses, root, new Set(seen))),
  );
}

// ./actions/X, ./.github-workflows-src/actions/X or singleton-sd/.github/actions/X@REF.
const LOCAL_ACTION =
  /^(?:\.\/(?:\.github-workflows-src\/)?actions\/([A-Za-z0-9_-]+)\/?|singleton-sd\/\.github\/actions\/([A-Za-z0-9_-]+)\/?@\S+)$/i;

/** The if: of a step as text ("" when none, or always true). */
function condition(step) {
  const raw = String(step?.if ?? "").trim();
  const bare = raw.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1").trim();
  return bare === "" || bare === "success()" ? "" : bare;
}

/**
 * The Node command a local composite action runs before it sets Node up
 * itself, or null. Follows nested local composites. root is this
 * repository's checkout.
 */
export function compositeNodeCommand(uses, root, seen = new Set()) {
  const composite = loadComposite(uses, root);
  if (!composite || seen.has(composite.name)) return null;
  seen.add(composite.name);
  const found = stepsBeforeSetup(composite.steps, root, seen, true);
  return found.length > 0 ? `${found[0].command} (in actions/${composite.name})` : null;
}

/**
 * [{ step, command }] for steps that run Node before a setup covers them.
 * In a composite any setup counts, whatever its if: (setup-pnpm-node picks
 * one of several setup-node steps by input).
 */
function stepsBeforeSetup(steps, root, seen, composite = false) {
  const out = [];
  let ready = false;
  const covered = new Set();
  steps.forEach((step, index) => {
    if (ready) return;
    const cond = condition(step);
    if (isNodeSetup(step, root)) {
      if (cond === "" || composite) ready = true;
      else covered.add(cond);
      return;
    }
    if (cond !== "" && covered.has(cond)) return;
    let command = null;
    if (typeof step?.run === "string") command = runNodeCommand(step.run, root);
    else if (root && typeof step?.uses === "string") command = compositeNodeCommand(step.uses, root, new Set(seen));
    if (command) out.push({ step: step.name || `#${index + 1}`, command });
  });
  return out;
}

/**
 * [{ job, step, command }] for each step that runs Node before a setup in
 * its job. root, when given, resolves this repo's composite actions.
 */
export function nodeBeforeSetup(workflow, root = null) {
  const out = [];
  const jobs = workflow && typeof workflow.jobs === "object" ? workflow.jobs : {};
  for (const [job, body] of Object.entries(jobs)) {
    if (!body || !Array.isArray(body.steps)) continue;
    for (const v of stepsBeforeSetup(body.steps, root, new Set())) out.push({ job, ...v });
  }
  return out;
}

export function isShared(path, workflow) {
  if (/(^|\/)self-[a-z-]+\.yml$/.test(path)) return false;
  const on = workflow?.on ?? workflow?.[true];
  return Boolean(on && typeof on === "object" && "workflow_call" in on);
}

export function main(argv) {
  let root = process.cwd();
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") root = argv[++i];
    else if (argv[i].startsWith("-")) {
      console.error(`unknown option ${argv[i]}`);
      return 2;
    } else files.push(argv[i]);
  }
  if (files.length === 0) {
    const dir = join(root, ".github", "workflows");
    for (const name of readdirSync(dir).sort()) {
      if (/\.ya?ml$/.test(name)) files.push(join(dir, name));
    }
  }
  let bad = 0;
  let checked = 0;
  for (const file of files) {
    const rel = relative(root, file) || file;
    let workflow;
    try {
      workflow = loadYaml(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(`${rel}: ${error.message}`);
      return 2;
    }
    if (!isShared(rel, workflow)) continue;
    checked += 1;
    for (const v of nodeBeforeSetup(workflow, root)) {
      bad += 1;
      console.log(
        `FAIL ${rel} job ${v.job}: step "${v.step}" runs ${v.command} before actions/setup-node in its job (.github#133)`,
      );
    }
  }
  if (bad > 0) return 1;
  console.log(`check-node-setup: ${checked} shared workflows set up Node before running it`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2)));
}
