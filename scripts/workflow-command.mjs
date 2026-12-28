/**
 * Text for GitHub Actions workflow-command lines (::error::, ::warning::,
 * ::notice::, ::group::) and plain log lines (.github#197, #246).
 *
 * The runner reads every stdout and stderr line that starts with `::` as a
 * command. A CR or LF in a quoted input, env value or file would end the
 * message and let the rest start another command such as ::stop-commands::.
 * Node's standard library only: lib-release.mjs runs in a job with a write
 * token and no npm install.
 */
import { randomBytes } from 'node:crypto';

/** A command message: % as %25, CR as %0D, LF as %0A (the runner decodes them). */
export const escapeData = (value) =>
  String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** A command property value such as file=: also : as %3A and , as %2C. */
export const escapeProperty = (value) => escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** An error's message, or the thrown value as text. */
export const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Text for a plain log line: control characters escaped, so a newline in a
 * path or message cannot start a line the runner reads as a command (#242).
 * The runner also reads the legacy form `##[name]data` anywhere in a line
 * (.github#299), so `##[` is written `#\u0023[`. A leading `::` is left
 * alone: callers start each plain line with fixed text (.github#247).
 * U+0085, U+2028 and U+2029 are escaped too: the runner does not split on
 * them, but other line readers do (.github#365).
 */
export const printable = (text) =>
  String(text)
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/##\[/g, '#\\u0023[');

/**
 * The workflow commands the runner would run for a log, for tests. A line
 * ends at LF, CR LF or a lone CR. The runner reads `::name ...::data` at the
 * start of a line after leading whitespace and, when that is not a command
 * it knows, the legacy `##[name ...]data` anywhere in a line. While
 * `::stop-commands::<token>` is in effect it runs nothing until a line
 * `::<token>::`. Returns the names, with "resume" for that line.
 *
 * It follows the runner's ActionCommand.cs and ActionCommandManager.cs
 * (actions/runner, .NET on Linux with ICU), not JavaScript (.github#389):
 * - U+2028 and U+2029 are ordinary characters inside a line ([^], not `.`);
 * - only leading whitespace is trimmed, by .NET's set: it holds U+0085 and
 *   not U+FEFF, where String.prototype.trim is the reverse;
 * - a name is the text up to the first space, matched with OrdinalIgnoreCase
 *   (which never maps a non-ASCII letter to ASCII); a name the runner has
 *   not registered makes it try the legacy form on that line;
 * - the token is the command's data, with properties allowed; an empty
 *   token, a command name or pause-logging stops nothing;
 * - StartsWith("::") and IndexOf("::", 2) are culture-aware, so ICU skips
 *   ignorable code points (controls, format characters, combining marks)
 *   between the two colons of a separator, while Substring(2) still counts
 *   from the literal start.
 * Where it would take more than this to match the runner exactly, it errs
 * towards more commands, so a test can fail falsely but not pass falsely:
 * - an unknown name that looks like a command is still reported;
 * - each line is also read with ignorable code points removed, and, when
 *   only that reading starts with `::`, as `::` plus the literal line from
 *   index 2 (the name Substring(2) gives). A line that starts with an
 *   ignorable is not parsed by the runner, so reading it is an over-count;
 * - names and tokens also match under JavaScript's lower and upper folds,
 *   a further over-count; a resume matches the token raw or unescaped;
 * - a stop starts only on a literal `stop-commands`, on a line with no
 *   ignorable code points, and a token that no fold makes a command name,
 *   because a stop hides what follows.
 */
const NET_LEADING_SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
/**
 * What ICU's IndexOf may skip: C0/C1 controls other than whitespace,
 * format characters, combining marks and a few others. Checked code point
 * by code point against the runner's parser on libicu 74. Tab, VT and FF
 * stay out: the runner does not skip them.
 */
const IGNORABLE_CLASS = '[\\0-\\x08\\x0e-\\x1f\\x7f-\\x84\\x86-\\x9f\\p{Cf}\\p{M}\\u0640\\u07fa\\u180a\\u1cd3\\ufe73]';
const IGNORABLE = new RegExp(IGNORABLE_CLASS, 'gu');
/** A separator as ICU's IndexOf("::") finds it: two colons with only ignorables between. */
const SEPARATOR = new RegExp(`:${IGNORABLE_CLASS}*:`, 'gu');
/** A legacy prefix as ICU's IndexOf("##[") may find it. */
const LEGACY_PREFIX = new RegExp(`#${IGNORABLE_CLASS}*#${IGNORABLE_CLASS}*\\[`, 'gu');
/** Registered in every step. internal-set-repo-path is only for runner plugins. */
const REGISTERED = [
  'add-mask', 'add-matcher', 'add-path', 'debug', 'echo', 'endgroup', 'error', 'group',
  'notice', 'remove-matcher', 'save-state', 'set-env', 'set-output', 'stop-commands', 'warning',
];
const KNOWN_COMMANDS = [...REGISTERED, 'internal-set-repo-path'];
const folds = (text) => [text, text.toLowerCase(), text.toUpperCase()];
const FOLDED_KNOWN = new Set(KNOWN_COMMANDS.flatMap((name) => folds(name)));
/** A command name under some fold, or a plugin-only one: for refusing a token (stops less). */
const maybeKnown = (name) => folds(name).some((f) => FOLDED_KNOWN.has(f));
/**
 * Registered in a user step, under ASCII case folding only (as
 * OrdinalIgnoreCase): only then is the legacy form skipped (reports more).
 */
const surelyKnown = (name) => REGISTERED.includes(name.replace(/[A-Z]/g, (c) => c.toLowerCase()));
const unescapeV2 = (s) => s.replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%');
const unescapeLegacy = (s) => unescapeV2(s.replace(/%3B/g, ';').replace(/%5D/g, ']'));
function v2Command(line) {
  const m = /^::((?:(?!::)[^])*)::([^]*)$/.exec(line);
  return m && { name: m[1].split(' ')[0], data: m[2], unescape: unescapeV2 };
}
/**
 * The legacy commands a line may hold. TryParse takes the first `##[` that
 * ICU's IndexOf finds, and the name from 3 past its start up to the first
 * `]`. ICU may match a prefix with ignorables inside, or pass over one that
 * ends in a combining sequence, so every prefix counts, read both from 3
 * past its start and from its end (an over-count). A name read from 3 past
 * a longer prefix is `shifted`: it holds part of the prefix, so it can only
 * match a stop token. Only the first, literal `##[` is marked `first`: the
 * one TryParse surely takes. Linear time: the first `]` at or after a
 * prefix is shared until a prefix passes it, and only the first prefix's
 * name may run past the next prefix.
 */
function legacyCommands(line) {
  const prefixes = [];
  LEGACY_PREFIX.lastIndex = 0;
  for (let m = LEGACY_PREFIX.exec(line); m !== null; m = LEGACY_PREFIX.exec(line)) prefixes.push(m);
  const found = [];
  let rb = -1;
  for (const [i, m] of prefixes.entries()) {
    if (rb < m.index) rb = line.indexOf(']', m.index);
    if (rb < 0) break;
    // The first prefix's name runs to the `]`; a later one's stops at the next prefix, so the slices do not overlap.
    const end = i === 0 ? rb : Math.min(rb, prefixes[i + 1]?.index ?? rb);
    const data = line.slice(rb + 1);
    const literal = m[0] === '##[';
    const starts = literal ? [m.index + 3] : [m.index + 3, m.index + m[0].length];
    for (const start of starts) {
      if (start > end) continue;
      const shifted = !literal && start === m.index + 3;
      found.push({ name: line.slice(start, end).split(' ')[0], data, unescape: unescapeLegacy, shifted, first: found.length === 0 && literal });
    }
  }
  return found;
}
const looksLikeCommand = (name) => /^[^\s:]+$/.test(name);
/** The commands a line may hold: the V2 form, or the legacy ones when V2 is not surely known. */
function lineCommands(line) {
  const v2 = v2Command(line);
  const found = [];
  if (v2 !== null && looksLikeCommand(v2.name)) found.push({ ...v2, first: true });
  if (v2 === null || !surelyKnown(v2.name)) {
    const names = new Set(found.map((c) => c.name));
    for (const c of legacyCommands(line)) {
      if (c.shifted || !looksLikeCommand(c.name) || names.has(c.name)) continue;
      names.add(c.name);
      found.push({ ...c, first: c.first && found.length === 0 });
    }
  }
  return found;
}
/**
 * The readings of one line: literal; without ignorables; and, when only the
 * second starts with `::`, the runner's: the name from literal index 2 up to
 * the first separator ICU finds from there, then the data after it.
 */
function lineReadings(raw) {
  const literal = raw.replace(NET_LEADING_SPACE, '');
  const stripped = raw.replace(IGNORABLE, '').replace(NET_LEADING_SPACE, '');
  const readings = [literal];
  if (stripped !== literal) readings.push(stripped);
  if (stripped.startsWith('::') && !literal.startsWith('::')) {
    SEPARATOR.lastIndex = 2;
    const sep = SEPARATOR.exec(literal);
    if (sep !== null) readings.push(`::${literal.slice(2, sep.index)}::${literal.slice(sep.index + sep[0].length)}`);
  }
  return readings;
}

export function runnerCommands(log) {
  const names = [];
  let tokens = null;
  for (const raw of String(log).split(/\r\n|\r|\n/)) {
    const readings = lineReadings(raw);
    if (tokens !== null) {
      const isToken = (c) => c !== null && folds(c.name).some((f) => tokens.has(f));
      // A V2 command the runner surely knows is that command; any other V2 name falls back to the legacy form.
      const resumes = readings.some((line) => {
        const v2 = v2Command(line);
        return isToken(v2) || ((v2 === null || !surelyKnown(v2.name)) && legacyCommands(line).some(isToken));
      });
      if (resumes) {
        names.push('resume');
        tokens = null;
      }
      continue;
    }
    const seen = new Set();
    for (const [i, line] of readings.entries()) {
      for (const c of lineCommands(line)) {
        if (i > 0 && seen.has(c.name)) continue;
        seen.add(c.name);
        names.push(c.name);
        if (readings.length > 1 || !c.first || c.name !== 'stop-commands' || tokens !== null) continue;
        const token = c.unescape(c.data);
        if (token === '' || maybeKnown(token) || folds(token).some((f) => f === 'pause-logging' || f === 'PAUSE-LOGGING')) continue;
        tokens = new Set([...folds(token), ...folds(c.data)]);
      }
    }
  }
  return names;
}

/**
 * Run fn with workflow commands stopped: `::stop-commands::<token>` before,
 * `::<token>::` after, even when fn throws or rejects. For output that holds
 * text nobody checked, such as commit messages (.github#247). The token is
 * fresh random hex, so that text cannot end the stop early. Nothing inside
 * fn may print a command the workflow relies on (it would be ignored).
 * write(line) must go to the same stream as fn's output, so the runner sees
 * the lines in order.
 */
export function withCommandsStopped(write, fn) {
  const token = randomBytes(16).toString('hex');
  const resume = () => write(`::${token}::\n`);
  write(`::stop-commands::${token}\n`);
  let result;
  try {
    result = fn();
  } catch (error) {
    resume();
    throw error;
  }
  if (typeof result?.then === 'function') return Promise.resolve(result).finally(resume);
  resume();
  return result;
}
