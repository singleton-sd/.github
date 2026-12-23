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
 * A run step that runs one of this repo's scripts counts as running Node
 * when that script, or a sibling script it runs, runs it (.github#137).
 * Only the start of a command is read: the start of a line, or after ;,
 * &&, ||, |, then, do or else, outside quotes, $( ), backticks and ( )
 * (other than a subshell, whose own lines are read).
 * There a script is followed only for exactly bash PATH, sh PATH,
 * source PATH, . PATH or ./PATH, where PATH in a step is a literal path
 * into this repo's scripts/ (.github-workflows-src/scripts/, also under
 * ${GITHUB_WORKSPACE} or ${RUNNER_TEMP}, or a composite's REPO_ROOT or
 * GITHUB_ACTION_PATH/../..), such as
 * bash .github-workflows-src/scripts/npm-publish.sh or
 * bash "${REPO_ROOT}/scripts/npm-publish.sh", and in a script a sibling
 * through $(dirname "$0"), ${BASH_SOURCE%/*} or a variable the script sets
 * from them. In a followed script, node, npm, npx, pnpm or corepack counts
 * only as the first word of a command. Comments and heredoc bodies are
 * skipped, and a line whose quotes or $( ) cannot be read with confidence
 * is skipped, not flagged. The script is read from this checkout,
 * whatever ref the caller pins.
 *
 * Remote refs to this repo's actions (singleton-sd/.github/actions/X@REF,
 * any ref, any letter case) are read as the local actions/X, also at this
 * checkout (.github#137).
 *
 * What it cannot see: third-party actions that need Node on PATH; a
 * script run through an absolute-path interpreter (/bin/bash x.sh), with
 * shell options (bash -e x.sh), after a wrapper command (timeout, sudo,
 * env, exec, if, !) or a VAR=value prefix, through a ../ path relative to
 * working-directory, a bare scripts/x.sh (read as the caller's), a copy in
 * another directory, or a path or command built from variables; anything
 * inside case arms (only a command alone on its line in an arm is read),
 * $( ), backticks, ( ) arrays, bash -c or sh -c arguments, or heredoc
 * bodies (also a heredoc fed to a shell); the first command of a ( ) or
 * { } group when it is on the opening line; Node
 * after a wrapper or VAR=value prefix in a script; if: conditions that differ in
 * text but mean the same; a same-text if: whose value changes between the
 * setup and the later step (env or step outputs written in between); a
 * composite whose conditional setups do not cover every case; and Node
 * that a runner image or job container already puts on PATH.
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

// .github#137: which of this repo's scripts a step runs, and whether such a
// script runs Node. Only the start of a command is read, so prose,
// arguments, lookups and comparisons never count: a wrong failure breaks
// callers' CI, a miss is listed in the header instead.

// A heredoc opener: <<TAG, <<-TAG, <<\TAG, <<'TAG' or <<"TAG".
const HEREDOC = /^<<(-?)[ \t]*(?:\\?([A-Za-z_][^\s;&|<>()'"\\$`]*)|'([^'\n]+)'|"([^"\n$`\\]+)")/;
// Keywords after which a new command starts.
const KEYWORD = /^(?:then|do|else)(?=[ \t\n]|$)/;

/**
 * The commands this check reads in a shell text: for each command that
 * starts outside quotes, $( ), backticks and ( ) other than a subshell
 * (at the start of a line, or after ;, &&, ||, |, then, do or else; a
 * subshell's or { } group's own lines are read), its text from the first word to
 * the end of its line. Comments and heredoc bodies are skipped, a
 * backslash-newline joins two lines and CRLF is read as LF. A line that
 * starts inside a string or $( ) from an earlier line, or leaves one open,
 * gives nothing; after a heredoc whose end tag cannot be read, nothing more
 * is read.
 */
export function commandStarts(text) {
  const src = String(text).replace(/\r\n/g, "\n");
  const out = [];
  const stack = [];
  const heredocs = [];
  let i = 0;
  while (i < src.length) {
    // One logical line.
    const clean = stack.length === 0;
    let cur = "";
    const starts = [];
    let atStart = true;
    let test = false;
    let broken = false;
    let stop = false;
    while (i < src.length && src[i] !== "\n") {
      const c = src[i];
      const top = stack[stack.length - 1];
      if (c === "\\" && src[i + 1] === "\n" && top !== "'") {
        // A line continuation.
        cur += " ";
        i += 2;
        continue;
      }
      if (top === "'") {
        if (c === "'") stack.pop();
        cur += c;
        i += 1;
        continue;
      }
      if (top === "$'") {
        if (c === "\\") {
          cur += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === "'") stack.pop();
        cur += c;
        i += 1;
        continue;
      }
      if (top === '"') {
        if (c === "\\") {
          cur += src.slice(i, i + 2);
          i += 2;
        } else if (c === '"') {
          stack.pop();
          cur += c;
          i += 1;
        } else if (c === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
          stack.push("$(");
          cur += "$(";
          i += 2;
        } else if (c === "`") {
          stack.push("`");
          cur += c;
          i += 1;
        } else {
          cur += c;
          i += 1;
        }
        continue;
      }
      // Outside quotes: at the top level, or inside $( ), ( ) or backticks.
      if (stack.length === 0 && atStart) {
        if (c === " " || c === "\t") {
          cur += c;
          i += 1;
          continue;
        }
        const kw = KEYWORD.exec(src.slice(i, i + 5));
        if (kw) {
          cur += kw[0];
          i += kw[0].length;
          continue;
        }
        starts.push(cur.length);
        atStart = false;
        test = src.startsWith("[[", i);
        if (c === "(" && src[i + 1] !== "(") {
          // A subshell: its own lines are read, as in a { } group.
          cur += c;
          i += 1;
          continue;
        }
      }
      if (c === "#" && (cur === "" || /[\s;&|(]/.test(cur[cur.length - 1]))) {
        // A comment, to the end of the line.
        while (i < src.length && src[i] !== "\n") i += 1;
        break;
      }
      if (src.startsWith("$((", i) || src.startsWith("((", i)) {
        // Arithmetic, as it is: a << in it is a shift.
        const from = i;
        let j = src.indexOf("((", i) + 2;
        for (let level = 2; j < src.length && level > 0 && src[j] !== "\n"; j += 1) {
          if (src[j] === "(") level += 1;
          else if (src[j] === ")") level -= 1;
        }
        if (!/\)\)$/.test(src.slice(from, j))) broken = true;
        cur += src.slice(from, j);
        i = j;
        continue;
      }
      if (src.startsWith("<<<", i)) {
        cur += "<<<";
        i += 3;
        continue;
      }
      if (src.startsWith("<<", i)) {
        const m = HEREDOC.exec(src.slice(i));
        if (!m) {
          stop = true;
          break;
        }
        heredocs.push({ tag: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-" });
        cur += m[0];
        i += m[0].length;
        continue;
      }
      if (c === "$" && (src[i + 1] === "'" || src[i + 1] === "(")) {
        stack.push(src.slice(i, i + 2));
        cur += src.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === "(") stack.push(c);
      else if (c === ")" && (top === "(" || top === "$(")) stack.pop();
      else if (c === "`") {
        if (top === "`") stack.pop();
        else stack.push("`");
      } else if (c === "\\") {
        cur += src.slice(i, i + 2);
        i += 2;
        continue;
      } else if (stack.length === 0) {
        // Inside [[ ]], && and || join tests, not commands.
        if (test && c === "]" && src[i + 1] === "]") test = false;
        else if (c === ";" || (c === "|" && src[i + 1] !== "|")) atStart = true;
        else if ((c === "&" || c === "|") && src[i + 1] === c) {
          cur += c + c;
          i += 2;
          atStart = !test;
          continue;
        }
      }
      cur += c;
      i += 1;
    }
    if (stop) break;
    if (clean && !broken && stack.length === 0) for (const s of starts) out.push(cur.slice(s));
    // Skip the newline, then any heredoc bodies that start after it.
    i += 1;
    while (heredocs.length > 0 && i < src.length) {
      const end = src.indexOf("\n", i);
      const lineEnd = end < 0 ? src.length : end;
      const line = src.slice(i, lineEnd);
      const { tag, tabs } = heredocs[0];
      if ((tabs ? line.replace(/^\t+/, "") : line) === tag) heredocs.shift();
      i = lineEnd + 1;
    }
  }
  return out;
}

// A command that is a Node tool, followed by a space, ; or the end (not a
// function definition such as npm () {).
const NODE_START = /^(node|npm|npx|pnpm|corepack)(?=[ \t;]|$)(?![ \t]*\()/;
// bash, sh, source or . and a space, then the script path.
const RUNNER_START = /^(?:bash|sh|source|\.)[ \t]+/;

/**
 * The shell word at the start of text (quotes, $( ) and ${ } in it kept),
 * or null when it is not followed by a space, ;, &, |, ) or the end.
 */
function firstWord(text) {
  let i = 0;
  const stack = [];
  while (i < text.length) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (top === "'") {
      if (c === "'") stack.pop();
    } else if (top === '"') {
      if (c === "\\") i += 1;
      else if (c === '"') stack.pop();
      else if (c === "$" && text[i + 1] === "(") {
        stack.push("$(");
        i += 1;
      } else if (c === "$" && text[i + 1] === "{") {
        stack.push("${");
        i += 1;
      }
    } else if (c === "'" || c === '"') stack.push(c);
    else if (c === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) {
      stack.push(`$${text[i + 1]}`);
      i += 1;
    } else if (top === "$(" && c === ")") stack.pop();
    else if (top === "${" && c === "}") stack.pop();
    else if (!top && /[\s;&|<>()`\\]/.test(c)) break;
    i += 1;
  }
  if (stack.length > 0) return null;
  const word = text.slice(0, i);
  return word && /^(?:[\s;&|)]|$)/.test(text.slice(i)) ? word : null;
}

// A step's literal path into this repo's scripts/ (quotes removed): the
// .github-workflows-src checkout in the workspace or ${RUNNER_TEMP}, or a
// composite's REPO_ROOT or GITHUB_ACTION_PATH/../.. (never the caller's).
const STEP_SCRIPT =
  /^(?:(?:\.\/|\$\{?GITHUB_WORKSPACE\}?\/|\$\{\{\s*github\.workspace\s*\}\}\/)?\.github-workflows-src\/|\$\{?RUNNER_TEMP\}?\/github-workflows-src\/|\$\{?REPO_ROOT\}?\/|(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/\.\.\/\.\.\/|\$\(cd \$\{?GITHUB_ACTION_PATH\}?\/\.\.\/\.\. && pwd\)\/)scripts\/([A-Za-z0-9_.-]+\.sh)$/;
// A step that runs a script by its path: ./.github-workflows-src/scripts/X.sh.
const STEP_DIRECT = /^\.\/\.github-workflows-src\/scripts\/([A-Za-z0-9_.-]+\.sh)$/;
// A script's own directory: $(dirname "$0")/ or $(dirname "${BASH_SOURCE[0]}")/
// or ${BASH_SOURCE%/*}/ (quotes removed).
const SELF_DIR = /^(?:\$\(dirname \$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?\)\/|\$\{BASH_SOURCE(?:\[0\])?%\/\*\}\/)$/;
// NAME="$(cd "$(dirname "${BASH_SOURCE[0]}")[/..]" && pwd)" or
// NAME="$(dirname "$0")" (also with "$0", or inside ${1:-...}).
const SELF_DIR_VAR =
  /(?:^|[\s;])(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\$\(cd\s+(?:\$\{1:-)?)?\$\(dirname \$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?\)(\/\.\.)?(?=\/?\s*(?:&&|;|\)|\}|$))/;

/**
 * The variables a script sets to its own directory (dirs) or to the repo
 * root above it (roots).
 */
function selfDirVars(text) {
  const dirs = new Set();
  const roots = new Set();
  for (const line of String(text).split("\n")) {
    const m = SELF_DIR_VAR.exec(stripComment(line).replace(/["']/g, ""));
    if (m) (m[2] ? roots : dirs).add(m[1]);
  }
  return { dirs, roots };
}

/** The scripts/NAME.sh a script path (quotes removed) names, or null. */
function scriptName(path, vars) {
  if (!vars) return STEP_SCRIPT.exec(path)?.[1] ?? null;
  const m = /^(.*\/)([A-Za-z0-9_.-]+\.sh)$/.exec(path);
  if (!m) return null;
  if (SELF_DIR.test(m[1])) return m[2];
  const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\/(scripts\/)?$/.exec(m[1]);
  return v && (v[2] ? vars.roots : vars.dirs).has(v[1]) ? m[2] : null;
}

/**
 * The scripts/NAME.sh files a shell text runs: a command that is exactly
 * bash, sh, source or . and the script's path (no options, wrapper or
 * leading path), or ./ and the path. In a step (inScript false) the path
 * must be a literal one into this repo (.github-workflows-src/scripts/, or
 * a composite's REPO_ROOT or GITHUB_ACTION_PATH/../..); in a script
 * (inScript true) it must be a sibling: through $(dirname "$0"),
 * ${BASH_SOURCE%/*} or a variable the script sets from them (SCRIPTS=...,
 * or repo_root=.../.. then ${repo_root}/scripts/).
 */
export function scriptCalls(text, inScript = false) {
  const names = [];
  const vars = inScript ? selfDirVars(text) : null;
  for (const command of commandStarts(text)) {
    const runner = RUNNER_START.exec(command);
    let name = null;
    if (runner) {
      const word = firstWord(command.slice(runner[0].length));
      if (word) name = scriptName(word.replace(/["']/g, ""), vars);
    } else if (!inScript) {
      const word = firstWord(command);
      if (word) name = STEP_DIRECT.exec(word)?.[1] ?? null;
    }
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * The Node command scripts/NAME.sh runs at the start of a command,
 * directly or through a script it calls, or null.
 */
export function scriptNodeCommand(name, root, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const path = join(root, "scripts", basename(name));
  if (!existsSync(path)) return null;
  const source = readFileSync(path, "utf8");
  for (const command of commandStarts(source)) {
    const m = NODE_START.exec(command);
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
