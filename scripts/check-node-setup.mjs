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
 * source PATH, . PATH or ./PATH, or bash/sh with only `--noprofile` and
 * `--norc` before PATH (the pinned composite form, .github#440), optionally
 * prefixed with `exec ` so a cancel reaches that process. Other
 * options (bash -e PATH) are not followed. In a workflow step PATH is a literal path
 * into the .github-workflows-src checkout's scripts/ (also under
 * ${GITHUB_WORKSPACE} or ${RUNNER_TEMP}), such as
 * bash .github-workflows-src/scripts/npm-publish.sh. In a composite step
 * it goes through GITHUB_ACTION_PATH/../.., or a REPO_ROOT that the same
 * step sets to $(cd "${GITHUB_ACTION_PATH}/../.." && pwd), such as
 * bash "${REPO_ROOT}/scripts/npm-publish.sh". In a script it is a sibling
 * through $(dirname "$0"), ${BASH_SOURCE%/*} or a variable the script sets
 * from them. In a followed script, node, npm, npx, pnpm or corepack counts
 * only as the first word of a command. Comments, heredoc bodies, case
 * patterns, lines with [[ or ]] and function bodies are skipped, and a
 * line whose quotes or $( ) cannot be read with confidence is skipped,
 * not flagged. The script is read from this checkout, whatever
 * ref the caller pins.
 *
 * Remote refs to this repo's actions (singleton-sd/.github/actions/X@REF,
 * any ref, owner and repo in any letter case) are read as the local
 * actions/X, also at this checkout (.github#137).
 *
 * Severity: a Node command found directly (in a workflow run step, or in a
 * run step of a local composite it uses) fails the check. A finding that
 * comes only from following one of this repo's scripts or a remote action
 * ref is a ::warning:: with the followed path, never a failure: reading
 * shell is never certain, and a wrong failure would break callers' CI
 * (.github#137). Making those fail is a new ticket.
 *
 * What it cannot see: third-party actions that need Node on PATH; a
 * script run through an absolute-path interpreter (/bin/bash x.sh), with
 * shell options other than `--noprofile`/`--norc` (bash -e x.sh), after a wrapper command (timeout, sudo,
 * env, exec, if, !) or a VAR=value prefix, through a ../ path relative to
 * working-directory, a bare scripts/x.sh (read as the caller's), a copy in
 * another directory, or a path or command built from variables (a
 * REPO_ROOT in a workflow step, or not set from GITHUB_ACTION_PATH in the
 * same composite step; a variable with a caller default such as
 * ${1:-$(dirname "$0")}, set in a function, a branch, a loop, a block or
 * not first on its line, written more than once, or used before it is
 * set or after a source, . or eval anywhere in the text); Node inside a
 * function body, even when the function is called; anything on a line
 * with [[ or ]]; anything
 * inside case arms (only a command alone on its line in an arm is read),
 * $( ), backticks, ( ) arrays, bash -c or sh -c arguments, or heredoc
 * bodies (also a heredoc fed to a shell); a command inside ( ) on the
 * line of its closing ), or first in a ( ) or { } group on its opening
 * line; Node
 * after a wrapper or VAR=value prefix in a script; if: conditions that differ in
 * text but mean the same; a same-text if: whose value changes between the
 * setup and the later step (env or step outputs written in between); a
 * composite whose conditional setups do not cover every case; and Node
 * that a runner image or job container already puts on PATH.
 *
 * A path that may not be the file that runs is not followed (.github#189):
 * a sibling through $(dirname "$0"), ${BASH_SOURCE%/*} or a variable set
 * from them, in a script that runs cd or pushd anywhere (unless the
 * variable was made absolute with $(cd ... && pwd) before any); $0 forms in a
 * script entered with source or . from a workflow step (whose $0 is the
 * runner's script), or from a script that runs cd or pushd, or from one
 * entered so itself; BASH_SOURCE forms and source in a
 * script entered with sh (or run as ./PATH with a #!/bin/sh line); a
 * relative .github-workflows-src/scripts/X.sh in a workflow step that has
 * a working-directory other than the workspace (step, job or workflow
 * defaults.run) or that runs cd or pushd; and any script in a step whose
 * shell: is not bash or sh (or with no shell: on a Windows runner, where
 * pwsh is the default, or in a job container, which may have no bash),
 * even a bash PATH line, whose path that shell may
 * expand or resolve differently. A >| redirection is not read as a pipe. The cd
 * and pushd test is coarse: the word anywhere (a comment, a string, an
 * eval, a function or a subshell too) stops following, so it can miss a
 * script but not warn wrongly.
 *
 * What it can still get wrong, so only as a warning: a path changed in a
 * way none of the above covers (a cd inside a script it sources, a sourced
 * script's own BASH_SOURCE in a deeper nesting, a shell picked by a #!
 * line it does not read, such as #!/bin/dash), a runs-on it cannot resolve
 * (an input, a vars value, fromJSON, a runner group, a matrix built by an
 * expression: read as Linux, as every org runner is, so a Windows runner
 * picked that way is followed as bash), and shell its reader misparses. A
 * matrix with any Windows leg, or any matrix value naming windows, marks the
 * whole job as Windows: that only misses.
 *
 * Usage: node scripts/check-node-setup.mjs [--root DIR] [FILE...]
 * Exit 0 pass (warnings included), 1 a step runs Node before setup
 * (found directly), 2 usage or parse problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { loadYaml } from "./check-caller-contract.mjs";
import { endWith } from "./end-with.mjs";
import { runDirectly } from "./run-directly.mjs";
import { errorText, escapeData, escapeProperty, printable } from "./workflow-command.mjs";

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
 * ;, & and | outside quotes, but not the & or | of a redirection (>|, &>,
 * >&, <&), whose target is a file name or descriptor, not a command; an
 * echo with $( or a backtick is kept.
 */
export function dropEcho(line) {
  const parts = [];
  let quote = null;
  let start = 0;
  // The index of the last character escaped with a backslash.
  let escaped = -1;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const redirect = i > 0 && escaped !== i - 1 && (line[i - 1] === ">" || line[i - 1] === "<");
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "\\") {
      i += 1;
      escaped = i;
    } else if (c === "'" || c === '"') quote = c;
    else if ((c === "|" || c === "&") && redirect) continue;
    else if (c === "&" && line[i + 1] === ">") continue;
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
// Text that ends in a function's name () or function name (its body next).
const FUNCTION_HEAD = /(?:^|[\s;&|])(?:function[ \t]+[^\s(){}]+[ \t]*\([ \t]*\)|[^\s()<>;&|'"$`{}=\\]+[ \t]*\([ \t]*\))[ \t]*$/;
// A function definition: name () or function name.
const FUNCTION_DEF = /^(?:function[ \t]+[^\s(){}]+|[^\s()<>;&|'"$`{}=\\]+[ \t]*\([ \t]*\))/;
// Words that open or close a block at the start of a command (a { word
// opens one anywhere).
const BLOCK_OPEN = /^(?:(?:if|while|until|for|case|select)(?=[\s;(]|$)|\((?!\())/;
const BLOCK_CLOSE = /^(?:(?:fi|done|esac)(?=[\s;&<>]|$)|\}(?=[\s;|&<>]|$))/;
// Keywords after which a new command starts.
// Whether stack holds only subshells, whose lines are read as top level.
const plain = (stack) => stack.every((entry) => entry === "s(");
const KEYWORD = /^(?:then|do|else)(?=[ \t\n]|$)/;

/**
 * The commands this check reads in a shell text: for each command that
 * starts outside quotes, $( ), backticks and ( ) other than a subshell
 * (at the start of a line, or after ;, &&, ||, |, then, do or else; a
 * subshell's or { } group's own lines are read), its text from the first
 * word to the end of its line. Comments and heredoc bodies are skipped, a
 * backslash-newline joins two lines and CRLF is read as LF.
 *
 * Lines it cannot read with confidence give nothing: a line that starts
 * inside a string or $( ) from an earlier line, or leaves one open; a line
 * with [[ or ]] (a test or a regex); on a line with an unmatched ) (a case
 * pattern), what comes before it; and a function definition with its body
 * (name () { ... } up to the } that closes it, where every { word counts
 * as an opening and only a } that starts a command as a closing; or
 * name () ( ... ) up to its closing )), since the function may never be
 * called. After a
 * heredoc whose end tag cannot be read, nothing more is read.
 */
export function commandStarts(text) {
  return readCommands(text).map((command) => command.text);
}

/**
 * The commands commandStarts reads, as { text, pos, first, depth }: pos is
 * the index in text, first is true when the command is the first on its
 * line (not after a case pattern, and the line before does not end with
 * &&, || or |), and depth is how many if, while, until, for, case, select,
 * { } and ( ) blocks are open around it (-1 once that is not known: from
 * a case statement on, or after a closing word with no block open).
 */
function readCommands(text) {
  const src = String(text).replace(/\r\n/g, "\n");
  const out = [];
  const stack = [];
  const heredocs = [];
  let i = 0;
  // A function being skipped: "pending" (its { or ( is still to come),
  // "body" (fnDepth open { }) or "subshell" (until its ( closes).
  let fn = null;
  let fnDepth = 0;
  // Open blocks, and whether the last line ended with &&, || or |.
  let depth = 0;
  let joined = false;
  // Inside a [[ ]] test that spans lines.
  let inTest = false;
  // For each open subshell: its line and how many starts came before it.
  const subshells = [];
  let lineNo = 0;
  while (i < src.length) {
    // One logical line.
    lineNo += 1;
    const clean = plain(stack);
    const depthBefore = depth;
    let cur = "";
    const starts = [];
    const allStarts = [];
    let opens = 0;
    let closes = 0;
    let cleared = false;
    let notFirst = false;
    let unknown = false;
    // The ( body of a name () function is read as a ( ) group.
    const fnParen = fn === "pending";
    let atStart = true;
    let broken = false;
    let stop = false;
    while (i < src.length && src[i] !== "\n") {
      const c = src[i];
      const top = stack[stack.length - 1];
      const level = plain(stack);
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
      if (level && atStart) {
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
        // A block keyword after ! or time still opens a block.
        const head = src.slice(i, i + 20).replace(/^(?:(?:!|time(?:[ \t]+-p)?)[ \t]+)+/, "");
        if (depth >= 0 && BLOCK_CLOSE.test(head)) depth -= 1;
        starts.push({ at: cur.length, pos: i, depth });
        allStarts.push(cur.length);
        atStart = false;
        if (depth >= 0 && BLOCK_OPEN.test(head)) depth += 1;
        // A case pattern's ) can look like a closing ): blocks are not known
        // from here on.
        if (/^case(?=[\s;]|$)/.test(head)) unknown = true;
        if (c === "}" && /^(?:[\s;|&<>]|$)/.test(src[i + 1] ?? "")) closes += 1;
        if (c === "(" && src[i + 1] !== "(" && !fnParen) {
          // A subshell: its own lines are read, as in a { } group.
          stack.push("s(");
          subshells.push({ line: lineNo, starts: starts.length });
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
      if (c === "$" && (src[i + 1] === "'" || src[i + 1] === "(" || src[i + 1] === "{")) {
        stack.push(src.slice(i, i + 2));
        cur += src.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === "}" && top === "${") stack.pop();
      else if (c === "(" && (fnParen || (level && FUNCTION_HEAD.test(cur)))) {
        // A function's ( body: only a ) that starts a command closes it, not
        // a case pattern's.
        stack.push("f(");
      } else if (c === "'" || c === '"' || c === "(") stack.push(c);
      else if (c === ")" && top === "f(") {
        if (/(?:^|[;&|])\s*$/.test(cur)) stack.pop();
      } else if (c === ")" && top === "s(") {
        // The ) of a subshell, or of a case pattern inside one: no command
        // that started inside the ( on this line is read.
        stack.pop();
        const sub = subshells.pop();
        const keep = sub && sub.line === lineNo ? sub.starts : 0;
        if (starts.length > keep) {
          starts.length = keep;
          notFirst = true;
        }
        if (depth >= 0) depth -= 1;
      } else if (c === ")" && (top === "(" || top === "$(")) stack.pop();
      else if (c === ")" && stack.length === 0) {
        // An unmatched ) ends a case pattern: what came before is no command.
        starts.length = 0;
        cleared = true;
      } else if (c === "`") {
        if (top === "`") stack.pop();
        else stack.push("`");
      } else if (c === "\\") {
        cur += src.slice(i, i + 2);
        i += 2;
        continue;
      } else if (level) {
        const prev = cur[cur.length - 1] ?? " ";
        if (c === "{" && /[\s;&|()]/.test(prev) && /^(?:\s|$)/.test(src[i + 1] ?? "")) {
          // A { word opens a block wherever it is (after !, coproc, ...).
          opens += 1;
          if (depth >= 0) depth += 1;
        }
        // A block after a lone & (cmd & if ...) is not tracked: not known.
        if (c === "&" && prev !== "&" && prev !== ">" && /^&[ \t]*(?:if|while|until|for|case|select|\{|\()(?=[\s;(]|$)/.test(src.slice(i, i + 12))) {
          unknown = true;
        }
        // >| (noclobber) is a redirection: its target is a file, not a command.
        if (c === ";" || (c === "|" && src[i + 1] !== "|" && prev !== ">")) atStart = true;
        else if ((c === "&" || c === "|") && src[i + 1] === c) {
          cur += c + c;
          i += 2;
          atStart = true;
          continue;
        }
      }
      cur += c;
      i += 1;
    }
    if (stop) break;
    const readable = clean && !broken && plain(stack);
    const line = cur.trim();
    let skip = false;
    // Whether a skipped function line also opens or closes a block of its
    // own (f() { :; }; if ...; then, or } && if ...): then blocks are not known.
    const outerBlock = () =>
      allStarts.some((at) => {
        const word = cur.slice(at);
        return BLOCK_OPEN.test(word) || (BLOCK_CLOSE.test(word) && !word.startsWith("}"));
      });
    if (fn === "pending") {
      // name () alone: its { or ( comes on a later line.
      if (line === "") skip = true;
      else if (line.startsWith("{")) {
        fn = "body";
        fnDepth = opens - closes;
        if (fnDepth <= 0) fn = null;
        skip = true;
      } else if (line.startsWith("(")) {
        fn = stack.includes("f(") ? "subshell" : null;
        skip = true;
      } else fn = null;
    } else if (fn === "body") {
      skip = true;
      fnDepth += opens - closes;
      if (fnDepth <= 0) fn = null;
      if (fn === null && outerBlock()) unknown = true;
    } else if (fn === "subshell") {
      skip = true;
      if (!broken && !stack.includes("f(")) fn = null;
      if (fn === null && outerBlock()) unknown = true;
    }
    const defAt = !skip && clean ? allStarts.findIndex((s) => FUNCTION_DEF.test(cur.slice(s))) : -1;
    if (defAt >= 0) {
      // A function definition: skip it and its body. Blocks opened before
      // it on its line are not known.
      skip = true;
      if (defAt > 0 || outerBlock()) unknown = true;
      if (opens > 0) {
        fnDepth = opens - closes;
        if (fnDepth > 0) fn = "body";
      } else if (stack.includes("f(")) fn = "subshell";
      else if (/\)$/.test(line) || /^function[ \t]+\S+$/.test(line)) fn = "pending";
    }
    // A function's lines do not open or close blocks around later commands.
    // After a case pattern, blocks are not known (a pattern may look like
    // a closing word).
    if (unknown || cleared) depth = -1;
    else if (skip && depthBefore >= 0) depth = depthBefore;
    // A line with [[ or ]], or inside a test that spans lines, is not read.
    // POSIX [[:class:]] is not a test: app-config-read-keys.sh uses
    // ${var//[[:space:],]/} on the line before node (.github#133, #440).
    const testOpen = lastNonClass(cur, "[[");
    const testClose = lastNonClass(cur, "]]");
    const inTestLine = inTest || testOpen >= 0 || testClose >= 0;
    if (inTest) inTest = !(testClose >= 0 && testOpen < testClose);
    else inTest = testOpen > testClose;
    if (!skip && readable && !inTestLine) {
      starts.forEach((s, n) =>
        out.push({ text: cur.slice(s.at), pos: s.pos, first: n === 0 && !cleared && !notFirst && !joined, depth: s.depth }),
      );
    }
    if (line !== "") joined = /(?:&&|\|\||\|)$/.test(line);
    // Skip the newline, then any heredoc bodies that start after it.
    i += 1;
    while (heredocs.length > 0 && i < src.length) {
      const end = src.indexOf("\n", i);
      const lineEnd = end < 0 ? src.length : end;
      const body = src.slice(i, lineEnd);
      const { tag, tabs } = heredocs[0];
      if ((tabs ? body.replace(/^\t+/, "") : body) === tag) heredocs.shift();
      i = lineEnd + 1;
    }
  }
  return out;
}

// A command that is a Node tool, followed by a space, ; or the end (not a
// function definition such as npm () {).
const NODE_START = /^(node|npm|npx|pnpm|corepack)(?=[ \t;]|$)(?![ \t]*\()/;
/** Last `[[` / `]]` that is not a POSIX `[[:class:]]` (open `[[:` or close `:]]`). */
function lastNonClass(text, token) {
  let from = text.length;
  while (from > 0) {
    const i = text.lastIndexOf(token, from - 1);
    if (i < 0) return -1;
    if (token === "[[" && text[i + 2] === ":") {
      from = i;
      continue;
    }
    if (token === "]]" && i > 0 && text[i - 1] === ":") {
      from = i;
      continue;
    }
    return i;
  }
  return -1;
}

// bash, sh, source or . and a space, then the script path.
const RUNNER_START = /^(?:exec[ \t]+)?(?:bash|sh|source|\.)[ \t]+/;
// --noprofile/--norc do not change which file runs (.github#440).
const BASH_SKIP_FLAGS = /^(?:--(?:noprofile|norc)[ \t]+)+/;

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

// Paths below are read with their quotes removed.
// A workflow step's path into this repo's scripts/: the .github-workflows-src
// checkout in the workspace or ${RUNNER_TEMP}.
const WORKFLOW_SCRIPT =
  /^(?:(?:\.\/|\$\{?GITHUB_WORKSPACE\}?\/|\$\{\{\s*github\.workspace\s*\}\}\/)?\.github-workflows-src\/|\$\{?RUNNER_TEMP\}?\/github-workflows-src\/)scripts\/([A-Za-z0-9_.-]+\.sh)$/;
// A workflow step that runs a script by its path.
const WORKFLOW_DIRECT = /^\.\/\.github-workflows-src\/scripts\/([A-Za-z0-9_.-]+\.sh)$/;
// In a composite, this repo's root: GITHUB_ACTION_PATH/../.. (above actions/NAME).
const ACTION_ROOT = String.raw`(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/\.\.\/\.\.`;
const COMPOSITE_SCRIPT = new RegExp(
  String.raw`^(?:${ACTION_ROOT}|\$\(cd ${ACTION_ROOT} && pwd\))\/scripts\/([A-Za-z0-9_.-]+\.sh)$`,
);
// The end of an assigned value.
const VALUE_END = String.raw`(?=\s*(?:;|&&|\|\||$))`;
// NAME=$(cd GITHUB_ACTION_PATH/../.. && pwd), as the composites set REPO_ROOT.
const ACTION_ROOT_VALUE = new RegExp(String.raw`^\$\(cd ${ACTION_ROOT} && pwd\)${VALUE_END}`);
// A script's own directory: $(dirname "$0") or $(dirname "${BASH_SOURCE[0]}").
const DIRNAME = String.raw`\$\(dirname \$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?\)`;
const SELF_DIR = new RegExp(String.raw`^(?:${DIRNAME}|\$\{BASH_SOURCE(?:\[0\])?%\/\*\})\/$`);
// NAME=$(dirname "$0") or NAME=$(cd "$(dirname "$0")" && pwd) (a dir), or
// NAME=$(cd "$(dirname "$0")/.." && pwd) (the repo root).
const SELF_DIR_VALUE = new RegExp(String.raw`^(?:${DIRNAME}|\$\(cd ${DIRNAME}(\/\.\.)? && pwd\))${VALUE_END}`);
// source, . or eval as a word anywhere (in a function, string or comment too).
const SOURCES = /(^|[\s;&|({])(?:source|eval|\.)(?=\s)/;
// A command that sets a variable: NAME=VALUE (after export or readonly).
const SET_COMMAND = /^(?:(?:export|readonly)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
// cd or pushd as a word anywhere (in a function, loop, string, eval or
// comment too), but not the cd of a $(cd ... && pwd) value, which changes no
// directory (.github#189).
const CHANGES_DIR = /(?:^|(?<=[\s;&|{"'`])|(?<=(?<!\$)\())(?:cd|pushd)(?=[\s;&|)<>"'`]|$)/m;
// $0 in a path or value, as $0 or ${0}.
const ZERO = /\$\{?0\}?(?![\w}])|\$\{0\}/;

/**
 * How a script is entered: shell is "bash" or "sh" (dash: no BASH_SOURCE, no
 * source), or null in a workflow step whose shell is neither; zeroOk is true
 * when $0 still names a file beside the script. bash, sh and ./ set it; a
 * source or . from a script keeps the script's value unless that script
 * runs cd or pushd; a source or . from a step clears it, since a step's $0
 * is the runner's own script.
 */
const BASH = Object.freeze({ shell: "bash", zeroOk: true });

/**
 * "bash" or "sh" for a step's shell: (a path or /usr/bin/env form too; bash
 * when none is set, unless noBashDefault: a Windows runner, where pwsh is
 * the default, or a job container, which may have no bash), or
 * null for any other shell, whose scripts are not followed (.github#189).
 */
export function shellKind(shell, noBashDefault = false) {
  if (shell === undefined || shell === null || String(shell).trim() === "") return noBashDefault ? null : "bash";
  return /^(?:\/usr\/bin\/env[ \t]+)?(?:\/(?:usr\/)?bin\/)?(bash|sh)(?:\s|$)/.exec(String(shell).trim())?.[1] ?? null;
}

/**
 * Whether a sibling path (or the variable it goes through) can be followed:
 * not $0 where it no longer names a sibling, not BASH_SOURCE under sh, and not a relative
 * one (not made absolute with cd ... && pwd) in a script that changes
 * directory anywhere (a cd below the call can run first, in a loop or a
 * function called earlier) (.github#189).
 */
function siblingOk(kind, entry, changesDir) {
  if (!entry.zeroOk && kind.zero) return false;
  if (entry.shell === "sh" && kind.bashSource) return false;
  return !(kind.relative && changesDir);
}

const pathKind = (text, relative) => ({ zero: ZERO.test(text), bashSource: /BASH_SOURCE/.test(text), relative });

/**
 * Whether NAME is written exactly once in text (quotes removed, comments
 * and heredoc bodies included): NAME=, NAME+=, NAME[i]= and ${NAME:=}
 * all count, and read, mapfile, readarray, printf -v, getopts, for and
 * unset make it never.
 */
function writtenOnce(text, name) {
  const plain = String(text).replace(/["']/g, "");
  if (new RegExp(String.raw`(?:^|[\s;&|(])(?:for|read|getopts|mapfile|readarray|unset|printf\s+-v)\s[^;&|\n]*\b${name}\b`, "m").test(plain)) return false;
  const writes = plain.match(new RegExp(String.raw`(?:^|[^\w$])${name}(?:\[[^\]\n]*\])?\+?=|\$\{${name}:?=`, "gm")) ?? [];
  return writes.length === 1;
}
/**
 * The scripts/NAME.sh a script path (quotes removed) names, or null. at is
 * { changesDir, entry, workingDir }: whether the text runs cd or pushd
 * anywhere, how the text was entered, and whether a working-directory is
 * set for a workflow step (.github#189).
 */
function scriptName(path, mode, vars, at) {
  if (mode === "workflow") {
    const name = WORKFLOW_SCRIPT.exec(path)?.[1] ?? null;
    // A relative path is the checkout's only from the workspace.
    if (name && /^(?:\.\/)?\.github-workflows-src\//.test(path) && (at.workingDir || at.changesDir)) return null;
    return name;
  }
  if (mode === "composite") {
    const direct = COMPOSITE_SCRIPT.exec(path)?.[1];
    if (direct) return direct;
  }
  const m = /^(.*\/)([A-Za-z0-9_.-]+\.sh)$/.exec(path);
  if (!m) return null;
  if (mode === "script" && SELF_DIR.test(m[1])) {
    return siblingOk(pathKind(m[1], true), at.entry, at.changesDir) ? m[2] : null;
  }
  const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\/(scripts\/)?$/.exec(m[1]);
  if (!v) return null;
  // A composite's root variable is followed only to scripts/.
  if (mode === "composite") return v[2] && vars.dirs.has(v[1]) ? m[2] : null;
  if (!(v[2] ? vars.roots : vars.dirs).has(v[1])) return null;
  const kind = vars.kinds.get(v[1]);
  return !kind || siblingOk(kind, at.entry, at.changesDir) ? m[2] : null;
}

/**
 * The scripts/NAME.sh files a shell text runs: a command that is exactly
 * bash, sh, source or . and the script's path (no options, wrapper or
 * leading path), or ./ and the path. bash/sh may have `--noprofile` and
 * `--norc` before the path (.github#440), optionally prefixed with `exec `;
 * any other option is not followed. mode says where the text is:
 * - "workflow": a workflow step; the path must be a literal one into the
 *   .github-workflows-src checkout of this repo (./PATH too);
 * - "composite": a composite step; the path must go through
 *   GITHUB_ACTION_PATH/../.., or a variable set to
 *   $(cd "${GITHUB_ACTION_PATH}/../.." && pwd) (REPO_ROOT), then scripts/;
 * - "script": a script; the path must be a sibling, through
 *   $(dirname "$0"), ${BASH_SOURCE%/*} or a variable set from them
 *   (SCRIPTS=..., or repo_root=.../.. then ${repo_root}/scripts/).
 * Such a variable counts only after a command sets it unconditionally
 * (first on its line and not indented, outside any if, loop, case, { } or ( ) block and
 * any function), when the text writes it nowhere else, and only up to the
 * first source, . or eval anywhere in the text (which may set it again).
 * A variable with a caller default (${1:-...}) is not followed.
 */
export function scriptCalls(text, mode = "workflow", entry = BASH, workingDir = false) {
  return scriptRuns(text, mode, entry, workingDir).map((run) => run.name);
}

/**
 * scriptCalls with how each script is entered: [{ name, entry }]. entry is
 * how text itself runs. Since .github#189 these are not followed: a sibling
 * path in a text that runs cd or pushd anywhere, unless it was made
 * absolute ($(cd ... && pwd)) before any; $0 forms where entry.zeroOk is
 * false;
 * BASH_SOURCE forms and source under sh; and a workflow step's relative
 * .github-workflows-src/ path in a step that runs cd or pushd or has a
 * working-directory.
 */
function scriptRuns(text, mode = "workflow", entry = BASH, workingDir = false) {
  const runs = [];
  // Variables set to the repo root or a script directory so far, and for
  // each, whether it uses $0 or BASH_SOURCE and is relative.
  const vars = { dirs: new Set(), roots: new Set(), kinds: new Map() };
  const value = mode === "script" ? SELF_DIR_VALUE : ACTION_ROOT_VALUE;
  // Where text first sources or evals a file (which may set any variable),
  // in a function or not.
  const src = String(text).replace(/\r\n/g, "\n");
  const sourced = SOURCES.exec(src);
  const sourcedAt = sourced ? sourced.index + sourced[1].length : Infinity;
  const cd = CHANGES_DIR.exec(src);
  const cdAt = cd ? cd.index : Infinity;
  const changesDir = cd !== null;
  for (const { text: command, pos, first, depth } of readCommands(text)) {
    if (pos > sourcedAt) {
      vars.dirs.clear();
      vars.roots.clear();
    }
    const set = SET_COMMAND.exec(command.replace(/["']/g, ""));
    if (set && mode !== "workflow") {
      // Only an unconditional set: first on its line, not indented, in no block.
      const v = value.exec(set[2]);
      const unindented = pos === 0 || src[pos - 1] === "\n";
      if (v && first && unindented && depth === 0 && writtenOnce(text, set[1])) {
        (v[1] ? vars.roots : vars.dirs).add(set[1]);
        // $(cd ... && pwd) is absolute only when no cd ran before it.
        if (mode === "script") vars.kinds.set(set[1], pathKind(set[2], !set[2].startsWith("$(cd ") || pos > cdAt));
      }
      continue;
    }
    const runner = RUNNER_START.exec(command);
    const at = { changesDir, entry, workingDir };
    let name = null;
    let next = null;
    if (runner) {
      const how = runner[0].replace(/^exec[ \t]+/, "").trim();
      const starts = how === "bash" || how === "sh";
      // sh (dash) has no source.
      if (how === "source" && entry.shell === "sh") continue;
      let rest = command.slice(runner[0].length);
      if (starts) rest = rest.replace(BASH_SKIP_FLAGS, "");
      const word = firstWord(rest);
      if (word) name = scriptName(word.replace(/["']/g, ""), mode, vars, at);
      // A step's or composite's $0 is the runner's script; a script's $0
      // stays its own path until it changes directory.
      const zeroOk = mode === "script" && entry.zeroOk && !changesDir;
      next = starts ? { shell: how, zeroOk: true } : { shell: entry.shell, zeroOk };
    } else if (mode === "workflow") {
      const word = firstWord(command);
      if (word) name = WORKFLOW_DIRECT.exec(word)?.[1] ?? null;
      if (name && (workingDir || changesDir)) name = null;
      // ./PATH runs under its #! line.
      next = { shell: "shebang", zeroOk: true, fallback: entry.shell };
    }
    const same = (run) => run.name === name && run.entry.shell === next.shell && run.entry.zeroOk === next.zeroOk;
    if (name && !runs.some(same)) runs.push({ name, entry: next });
  }
  return runs;
}

/** Reads a followed file; an error names it, relative to root (.github#417). */
function readFollowed(path, root, parse = (text) => text) {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${relative(root, path) || path}: ${errorText(error)}`);
  }
}

/**
 * The Node command scripts/NAME.sh runs at the start of a command,
 * directly or through a script it calls, or null.
 */
export function scriptNodeCommand(name, root, seen = new Set(), entry = BASH) {
  const path = join(root, "scripts", basename(name));
  if (!existsSync(path)) return null;
  const source = readFollowed(path, root);
  if (entry.shell === "shebang") {
    // With no #! line, exec fails and the calling shell runs the file.
    const sh = /^#!/.test(source)
      ? /^#![ \t]*(?:\/usr\/bin\/env[ \t]+)?(?:\/(?:usr\/)?bin\/)?sh(?:\s|$)/.test(source)
      : entry.fallback === "sh";
    entry = { shell: sh ? "sh" : "bash", zeroOk: true };
  }
  const key = `${name} ${entry.shell} ${entry.zeroOk}`;
  if (seen.has(key)) return null;
  seen.add(key);
  for (const command of commandStarts(source)) {
    const m = NODE_START.exec(command);
    if (m) return `${m[1]} (in scripts/${name})`;
  }
  for (const run of scriptRuns(source, "script", entry)) {
    const found = scriptNodeCommand(run.name, root, seen, run.entry);
    if (found) return `${found} (in scripts/${name})`;
  }
  return null;
}

/**
 * The Node command a run step calls, itself or (with root) through one of
 * this repo's scripts, or null. composite is true for a composite's step.
 */
export function runNodeCommand(script, root = null, composite = false, step = {}) {
  const direct = nodeCommand(script);
  if (direct || !root) return direct;
  // A step whose shell is not bash or sh: its scripts are not followed
  // (.github#189). A step's $0 is the runner's own script.
  const shell = shellKind(step.shell, step.noBashDefault);
  if (shell === null) return null;
  const seen = new Set();
  for (const run of scriptRuns(script, composite ? "composite" : "workflow", { shell, zeroOk: false }, Boolean(step.workingDir))) {
    const found = scriptNodeCommand(run.name, root, seen, run.entry);
    if (found) return found;
  }
  return null;
}

/**
 * { shell, workingDir } for a run step: its shell: and working-directory:,
 * else the job's and then the workflow's defaults.run (.github#189).
 */
function runContext(step, defaults, runsOn) {
  const pick = (key) => [step, ...defaults].map((d) => d?.[key]).find((v) => v !== undefined && v !== null && v !== "");
  const dir = pick("working-directory");
  // ".", the workspace itself, is no change.
  const workspace = /^(?:\.|\$\{\{\s*github\.workspace\s*\}\}|\$\{?GITHUB_WORKSPACE\}?)\/?$/;
  // A Windows runner's default shell is pwsh. runs-on counts as Windows if
  // it names windows, or is an expression and the job's matrix names it.
  const named = (v) => /windows/i.test(JSON.stringify(v ?? ""));
  // A job container may have no bash: GitHub then runs a step with no
  // shell: under sh, so nothing is followed (the same null as Windows).
  const noBashDefault = named(runsOn?.value) || (/\$\{\{/.test(JSON.stringify(runsOn?.value ?? "")) && named(runsOn?.matrix)) || Boolean(runsOn?.container);
  return { shell: pick("shell"), workingDir: dir !== undefined && !workspace.test(String(dir).trim()), noBashDefault };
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
  // A followed hit (a warning) does not stop it counting, so it can never
  // turn a later step into a failure.
  if (!root || !compositeSetsUpNode(step.uses, root, new Set())) return false;
  const found = compositeFinding(step.uses, root, new Set());
  return found === null || found.followed;
}

function loadComposite(uses, root) {
  const text = String(uses ?? "").trim();
  // GitHub matches the owner and repo in any case, not the path.
  const remote = REMOTE_PREFIX.exec(text);
  const m = remote ? REMOTE_ACTION.exec(text.slice(remote[0].length)) : LOCAL_ACTION.exec(text);
  if (!m) return null;
  const name = m[1];
  const path = join(root, "actions", name, "action.yml");
  if (!existsSync(path)) return null;
  const action = readFollowed(path, root, loadYaml);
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

// ./actions/X or ./.github-workflows-src/actions/X; after
// singleton-sd/.github/ (any case), actions/X@REF.
const LOCAL_ACTION = /^\.\/(?:\.github-workflows-src\/)?actions\/([A-Za-z0-9_-]+)\/?$/;
const REMOTE_PREFIX = /^singleton-sd\/\.github\//i;
const REMOTE_ACTION = /^actions\/([A-Za-z0-9_-]+)\/?@\S+$/;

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
  return compositeFinding(uses, root, seen)?.command ?? null;
}

/**
 * { command, followed } for compositeNodeCommand, or null. followed is
 * true when the finding comes through one of this repo's scripts or a
 * remote ref (singleton-sd/.github/actions/X@REF), not only from a run
 * step of a local composite.
 */
function compositeFinding(uses, root, seen) {
  const composite = loadComposite(uses, root);
  if (!composite || seen.has(composite.name)) return null;
  seen.add(composite.name);
  const found = stepsBeforeSetup(composite.steps, root, seen, true);
  if (found.length === 0) return null;
  // A direct hit wins over a followed one, so it is never hidden.
  const hit = found.find((f) => !f.warning) ?? found[0];
  return {
    command: `${hit.command} (in actions/${composite.name})`,
    followed: Boolean(hit.warning) || REMOTE_PREFIX.test(String(uses).trim()),
  };
}

/**
 * [{ step, command }] for steps that run Node before a setup covers them,
 * with warning: true when the finding comes only from following a script
 * or a remote action ref.
 * In a composite any setup counts, whatever its if: (setup-pnpm-node picks
 * one of several setup-node steps by input).
 */
function stepsBeforeSetup(steps, root, seen, composite = false, defaults = [], runsOn = undefined) {
  const out = [];
  let ready = false;
  const covered = new Set();
  steps.forEach((step, index) => {
    if (ready) return;
    const cond = condition(step);
    if (isNodeSetup(step, root)) {
      // A composite that sets Node up may still warn about a followed hit.
      const found = root && typeof step.uses === "string" ? compositeFinding(step.uses, root, new Set(seen)) : null;
      if (found) out.push({ step: step.name || `#${index + 1}`, command: found.command, warning: true });
      if (cond === "" || composite) ready = true;
      else covered.add(cond);
      return;
    }
    if (cond !== "" && covered.has(cond)) return;
    let command = null;
    let followed = false;
    if (typeof step?.run === "string") {
      command = runNodeCommand(step.run, root, composite, runContext(step, defaults, runsOn));
      followed = command !== null && nodeCommand(step.run) === null;
    } else if (root && typeof step?.uses === "string") {
      const found = compositeFinding(step.uses, root, new Set(seen));
      if (found) ({ command, followed } = found);
    }
    if (command) out.push({ step: step.name || `#${index + 1}`, command, ...(followed ? { warning: true } : {}) });
  });
  return out;
}

/**
 * [{ job, step, command }] for each step that runs Node before a setup in
 * its job, with warning: true when it was found only by following a script
 * or a remote action ref. root, when given, resolves this repo's
 * composite actions.
 */
export function nodeBeforeSetup(workflow, root = null) {
  const out = [];
  const jobs = workflow && typeof workflow.jobs === "object" ? workflow.jobs : {};
  for (const [job, body] of Object.entries(jobs)) {
    if (!body || !Array.isArray(body.steps)) continue;
    const defaults = [body.defaults?.run, workflow.defaults?.run];
    const runsOn = { value: body["runs-on"], matrix: body.strategy?.matrix, container: body.container };
    for (const v of stepsBeforeSetup(body.steps, root, new Set(), false, defaults, runsOn)) out.push({ job, ...v });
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
      console.error(printable(`unknown option ${argv[i]}`));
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
  let warned = 0;
  let checked = 0;
  for (const file of files) {
    const rel = relative(root, file) || file;
    let workflow;
    try {
      workflow = loadYaml(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(printable(`check-node-setup: ${rel}: ${error.message}`));
      return 2;
    }
    if (!isShared(rel, workflow)) continue;
    checked += 1;
    for (const v of nodeBeforeSetup(workflow, root)) {
      const message = `${rel} job ${v.job}: step "${v.step}" runs ${v.command} before actions/setup-node in its job`;
      if (v.warning) {
        // Found by following a script or action ref: a warning, never a
        // failure, since the follower can be wrong (.github#137).
        warned += 1;
        console.log(`::warning file=${escapeProperty(rel)}::${escapeData(message)} (followed; .github#137)`);
      } else {
        bad += 1;
        console.log(`FAIL ${printable(message)} (.github#133)`);
      }
    }
  }
  if (bad > 0) return 1;
  const note = warned > 0 ? ` (${warned} warning(s) from followed scripts or action refs)` : "";
  console.log(`check-node-setup: ${checked} shared workflows set up Node before running it${note}`);
  return 0;
}

// .github#311: anything main does not catch (a missing workflows folder, a
// followed file that cannot be read) is one encoded ::error:: line, not
// Node's raw report; exit 2, as for an unreadable workflow.
if (runDirectly(import.meta.url)) {
  let code;
  try {
    code = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${escapeData(`check-node-setup: ${errorText(error)}`)}`);
    code = 2;
  }
  endWith(code);
}
